import {hexToBytes} from '@noble/hashes/utils.js'
import {decodeBolt11PaymentHash, verifyMeltPreimage} from './bolt11'
import {parseReadableUrl} from './parseUrl'
import {isAllowedServiceUrl, requireNoteK1, serverOf, withNewK1} from './urls'
import {
  MINT_PUBKEY_PATTERN,
  hashK1,
  parseMintKey,
  requireMutationSignature,
  ck1Pubkey,
  cp1FromCk1
} from './signature'
import {
  AmbiguousMintError,
  AmbiguousMutationError,
  NoteEmptyError,
  NoteSpentError,
  NoteUnknownError,
  PendingNoteError,
  ServiceError,
  classifyNoteError
} from './errors'
import {
  generateSecret,
  generatePubkeySecret,
  generateChangePubkeySecret
} from './secrets'
import {lnurlFetch} from './net'
import {isFeeFree, readFees, type MintFee} from './fees'
import {
  isCk1,
  isCw1,
  isPubkeyCommitment,
  isCs1WithAmount,
  encodeCp1,
  outputKeyOfCw1
} from './recoverableNotes'
import {bearerNoteIdOfPreimage, noteRef, shortNoteRef} from './spend'

// How a bearer note's h goes on the wire: its cp1 by default, or with the
// `…Short` variants of the functions below, the 64-hex short form.
const refOf = (value: string, short: boolean): string =>
  short ? shortNoteRef(value) : noteRef(value)

export type WithdrawRequestInfo = {
  tag: 'withdrawRequest'
  callback: string
  k1: string
  minWithdrawable: number
  maxWithdrawable: number
  defaultDescription?: string
  // lnurlcash.mintPubkey: a withdrawRequest that carries the `lnurlcash`
  // object is a LUD-25 note (luds 67fbf61); one without it is a plain LUD-03
  // voucher, which this kit refuses to treat as a note.
  mintPubkey: string
  // LUD-19's link to the mint payRequest, which LUD-25 requires on every
  // note.
  payLink: string
  // lnurlcash.fees: what a mint at this SERVICE costs right now, and the
  // ppm a melt's routing may spend (luds 67fbf61). Absent when fee-free, or
  // if SERVICE sent none this kit can read.
  mintFee?: MintFee
  // lnurlcash.c, the note's cs1 certificate: on every outstanding note,
  // none on a pending or burned one. Preserved exactly as disclosed, and
  // simply absent (not a malformed placeholder) if SERVICE didn't send a
  // recognizable one.
  c?: string
}

export type HashWithdrawRequestInfo = Omit<WithdrawRequestInfo, 'k1'>

// A note the informational GET answers worth 0 (luds fd80cdd): it is
// burned, or a melt is in flight on it, and the GET does not say which.
// Nothing to withdraw now; a LUD-26 recovery scan counts it as used. A melt
// this holder made says which through its verify (fetchMeltState).
export const isEmptyNote = (info: {maxWithdrawable: number}): boolean =>
  info.maxWithdrawable === 0

const parseOptionalCertificate = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  return isCs1WithAmount(value) ? value.trim() : undefined
}

// The `lnurlcash` object LUD-25 and LUD-26 put every field they add to
// another LUD's response into (luds 67fbf61), or null.
export const lnurlcashOf = (body: any): Record<string, unknown> | null =>
  body?.lnurlcash && typeof body.lnurlcash === 'object' ? body.lnurlcash : null

const parseNoteLookupBody = (body: any): HashWithdrawRequestInfo => {
  if (
    body?.tag !== 'withdrawRequest' ||
    typeof body.callback !== 'string' ||
    typeof body.maxWithdrawable !== 'number' ||
    !Number.isFinite(body.maxWithdrawable) ||
    body.maxWithdrawable < 0 ||
    (body.minWithdrawable !== undefined &&
      (typeof body.minWithdrawable !== 'number' ||
        !Number.isFinite(body.minWithdrawable) ||
        body.minWithdrawable < 0 ||
        body.minWithdrawable > body.maxWithdrawable))
  ) {
    throw new Error('Not a withdrawRequest (unexpected response).')
  }
  const cash = lnurlcashOf(body)
  if (!cash) {
    throw new Error(
      'This withdrawRequest carries no lnurlcash object, so it is a plain LNURL-withdraw voucher, not an LNURLcash note.'
    )
  }
  if (typeof body.payLink !== 'string' || !isAllowedServiceUrl(body.payLink)) {
    throw new Error(
      'This withdrawRequest carries no payLink, so it is not an LNURLcash note (LUD-25 requires one).'
    )
  }
  // the raw lnurlcash object is deliberately left out of the spread below:
  // its certificate is only ever reintroduced via parseOptionalCertificate -
  // a malformed one must never leak through unnormalized
  const {lnurlcash: _raw, c: _legacyCert, ...rest} = body
  const c = parseOptionalCertificate(cash.c)
  const mintFee = readFees(cash.fees)
  return {
    ...rest,
    ...parseMintKey(cash),
    ...(mintFee && !isFeeFree(mintFee) ? {mintFee} : {}),
    ...(c !== undefined ? {c} : {})
  } as HashWithdrawRequestInfo
}

// the informational GET's note reference, `p`: a cp1, or a bearer note's
// 64-hex `h` (its short form)
const requestNoteInfoByRef = async (
  url: string,
  value: string
): Promise<HashWithdrawRequestInfo> => {
  const lookupUrl = parseReadableUrl(url)
  lookupUrl.searchParams.delete('k1')
  lookupUrl.searchParams.delete('amount')
  lookupUrl.searchParams.delete('c')
  lookupUrl.searchParams.set('p', value)
  const body = await lnurlFetch(lookupUrl)
  if (body.k1 !== undefined) {
    throw new Error('SERVICE returned k1 in a hash-only lookup response.')
  }
  return parseNoteLookupBody(body)
}

const requestNoteInfoByHash = async (
  url: string,
  h: string,
  short = false
): Promise<HashWithdrawRequestInfo> => {
  if (!/^[0-9a-f]{64}$/i.test(h)) {
    throw new Error('A note hash must be 32 bytes of hex.')
  }
  return requestNoteInfoByRef(url, refOf(h, short))
}

const requestNoteInfoByPubkey = async (
  url: string,
  pubkeyValue: string
): Promise<HashWithdrawRequestInfo> => {
  // cp1 (any taproot output key) - see
  // isPubkeyCommitment's own doc comment. Both are looked up identically;
  // they only diverge at redemption.
  if (!isPubkeyCommitment(pubkeyValue)) {
    throw new Error('A note pubkey must be a valid cp1 value.')
  }
  return requestNoteInfoByRef(url, pubkeyValue)
}

// For device-held notes the companion already has h in public recovery
// metadata and never needs to export k1 merely to inspect value or signing
// keys.  No raw-k1 compatibility fallback is possible or attempted here.
export const fetchNoteInfoByHash = async (
  url: string,
  h: string,
  short = false
): Promise<HashWithdrawRequestInfo> => {
  try {
    return await requestNoteInfoByHash(url, h, short)
  } catch (err) {
    throw classifyNoteError(err as Error)
  }
}

// fetchNoteInfoByHash, sending `h` as its 64-hex short form instead of its cp1
export const fetchNoteInfoByHashShort = (
  url: string,
  h: string
): Promise<HashWithdrawRequestInfo> => fetchNoteInfoByHash(url, h, true)

// LUD-25 counterpart to fetchNoteInfoByHash - looks a note
// up by its public commitment, never a secret (its ck1 or cw1). One of
// the two things a recovery scan (deriving pk_0, pk_1, ... off a registered
// cx1 branch) needs, and also how fetchNoteInfo resolves a bare cw1 (whose
// commitment is derived locally, see recoverableNotes.ts's
// deriveScriptPathCommitment) - never anything that could redeem the note
// it finds.
export const fetchNoteInfoByPubkey = async (
  url: string,
  pubkeyValue: string
): Promise<HashWithdrawRequestInfo> => {
  try {
    return await requestNoteInfoByPubkey(url, pubkeyValue)
  } catch (err) {
    throw classifyNoteError(err as Error)
  }
}

// The informational GET (LUD-03 step 1) never burns, rotates or alters the
// note. Every note is looked up by its public Q (`?p=cp1<Q>`, 25.md's
// Checking a note without exposing it), derived locally from its spend, so
// merely checking value and signing keys never sends the spend itself.
export const fetchNoteInfo = async (
  url: string
): Promise<WithdrawRequestInfo> => {
  // A device-backed bearer deliberately keeps only a secret-free mirror URL
  // in browser storage. Never send that mirror to /w: SERVICE quite rightly
  // rejects a withdraw lookup without k1, but its validation error hides the
  // useful recovery action (reconnect the vault and export there). Every
  // legitimate caller already reconstructs a secret-bearing URL first.
  const queried = requireNoteK1(url)
  const rawUrl = parseReadableUrl(url)
  rawUrl.searchParams.delete('c')

  // a ck1 carries its note's Q
  if (isCk1(queried)) {
    const pubkey = ck1Pubkey(queried)
    if (!pubkey) {
      throw new Error("This note's ck1 secret is malformed.")
    }
    const info = await fetchNoteInfoByPubkey(
      rawUrl.toString(),
      encodeCp1(pubkey)
    )
    return {...info, k1: queried}
  }

  // A script-path note's own cw1 spend - same "looked up by its PUBLIC
  // commitment, never the secret itself" shape as ck1 above, except the
  // commitment (Q) is derived locally from the cw1's own script + control
  // block (deriveScriptPathCommitment - pure BIP341 math, no mint round
  // trip needed to know which note this is) rather than recovered from a
  // signature. Whether the mint will actually HONOUR this cw1 (script
  // conditions satisfied, its own clock past any timelock) is for the
  // mutating callback to decide - this is only "which note is this",
  // exactly like every other branch here.
  if (isCw1(queried)) {
    const outputKeyHex = outputKeyOfCw1(queried)
    if (!outputKeyHex) {
      throw new Error(
        "This note's cw1 secret does not commit to a valid output key."
      )
    }
    const info = await fetchNoteInfoByPubkey(
      rawUrl.toString(),
      encodeCp1(hexToBytes(outputKeyHex))
    )
    return {...info, k1: queried}
  }

  // a bearer note's hex preimage (k1 short form) determines its Q
  let bearerCp1: string
  try {
    bearerCp1 = encodeCp1(hexToBytes(bearerNoteIdOfPreimage(queried)))
  } catch {
    throw new Error("This note's k1 is not a valid spend.")
  }
  const info = await fetchNoteInfoByPubkey(rawUrl.toString(), bearerCp1)
  return {...info, k1: queried}
}

// after an AmbiguousMutationError: did the burn the request asked for
// actually happen? Probes one of the input k1s with an informational GET:
// 'live' (still outstanding - the request never landed, so the fresh
// secrets the error carries minted nothing and can be dropped safely),
// 'gone' (the service answers it worth 0 or unknown - the burn landed and
// the carried secrets are the only money left), or 'unknown' (the probe
// itself failed - no information either way, keep everything)
export const probeBurnedNote = async (
  url: string
): Promise<'live' | 'gone' | 'unknown'> => {
  try {
    return isEmptyNote(await fetchNoteInfo(url)) ? 'gone' : 'live'
  } catch (err) {
    if (err instanceof NoteSpentError || err instanceof NoteUnknownError) {
      return 'gone'
    }
    return 'unknown'
  }
}

// LUD-25 mint address (theoretical/experimental - see lnurl-mint's README):
// the withdraw-side discovery response a mint MAY publish there - this
// mint's own node identity (alias/uri/color/capacity), the amount bounds a
// freshly minted note can actually fall into, and payLink back to the real
// payRequest. Unlike WithdrawRequestInfo there's no real k1 behind this -
// it's purely informational (this mint only ever custodies bearer notes,
// never per-user accounts, so there's no balance behind a username to
// withdraw), so it's typed and parsed separately rather than reusing that
// type with an optional k1: nothing here is ever safe to treat as
// spendable.
export type MintAddressInfo = {
  tag: 'withdrawRequest'
  callback: string
  minWithdrawable: number
  maxWithdrawable: number
  defaultDescription?: string
  // SERVICE signing identity.  It is deliberately separate from nodePubkey:
  // backends without a compatible node signer use a persistent dedicated key.
  mintPubkey: string
  // Best-effort Lightning node identity parsed from nodeUri, for display only.
  nodePubkey?: string
  payLink: string
  nodeAlias?: string
  nodeUri?: string
  nodeColor?: string
  // the wire field is `nodeCapacity` (msat, see lnurl-mint's
  // LnurlMintAddressResponse) - suffixed here so a caller doesn't read a
  // bare capacity as sats, and mapped below, since a rename that isn't
  // mapped just reads undefined
  nodeCapacityMsat?: number
  nodeNumChannels?: number
  nodeNumPeers?: number
  // advance warning of a planned shutdown (lnurl-mint's config.py
  // SUNSET_DATE), ISO-8601 (e.g. "2026-12-31") - absent for a mint with no
  // planned sunset (most of them), or one that predates this field.
  // Independent of the mint actually having stopped minting: this is
  // purely a heads-up to melt/rotate/transfer notes away before that day,
  // not a live status check
  sunsetDate?: string
  // this mint's total outstanding liability, msat (lnurl-mint's
  // NoteStore.outstanding_msat via LnurlMintAddressResponse) - the combined
  // value of every bearer note it has issued and never burned, straight
  // from its own database rather than anything a funding source reports.
  // Server-side this is always present (defaults to 0), but optional here
  // like every other field on this response: a mint that predates it just
  // omits it
  outstandingNotesMsat?: number
}

// Best-effort discovery only: this endpoint is experimental (not part of
// any numbered LUD), so most mints - including ones a client otherwise
// works fine with - simply won't have it. Callers should treat a rejection
// here as "no extra info available" and fall back to the payRequest lookup
// (fetchPayRequest, see mintRequest.ts), which remains the only functional
// path to actually mint a note.
export const fetchMintAddress = async (
  url: string
): Promise<MintAddressInfo> => {
  const body = await lnurlFetch(url)
  if (
    body?.tag !== 'withdrawRequest' ||
    typeof body.callback !== 'string' ||
    typeof body.payLink !== 'string' ||
    typeof body.maxWithdrawable !== 'number'
  ) {
    throw new Error('Not a mint address response (unexpected shape).')
  }
  const {mintPubkey, nodeCapacity, outstandingNotesMsat, lnurlcash, ...rest} =
    body
  const signingKey = parseMintKey({
    mintPubkey: lnurlcashOf(body)?.mintPubkey ?? mintPubkey
  })
  const explicitNodePubkey =
    typeof body.nodePubkey === 'string' &&
    MINT_PUBKEY_PATTERN.test(body.nodePubkey)
      ? body.nodePubkey.toLowerCase()
      : undefined
  const nodePubkey =
    explicitNodePubkey ??
    (typeof body.nodeUri === 'string' &&
    MINT_PUBKEY_PATTERN.test(body.nodeUri.split('@')[0] ?? '')
      ? body.nodeUri.split('@')[0]!.toLowerCase()
      : undefined)
  return {
    ...rest,
    ...signingKey,
    nodePubkey,
    nodeCapacityMsat:
      typeof nodeCapacity === 'number' ? nodeCapacity : undefined,
    outstandingNotesMsat:
      typeof outstandingNotesMsat === 'number'
        ? outstandingNotesMsat
        : undefined
  } as MintAddressInfo
}

export type WithdrawSuccessResponse = {
  status: 'OK'
  // a swap's certificates, the i-th for the i-th p (luds 67fbf61)
  c?: string[]
  // a melt's LUD-21 verify, and the invoice it pays
  pr?: string
  verify?: string
}

// Every callback request below is a bearer operation and therefore needs at
// least one non-empty k1. Fail locally with the same actionable message as
// a secret-free informational GET instead of leaking an empty request to
// the mint and surfacing its generic request-validation response.
const requireSpends = (k1s: string[]): void => {
  if (k1s.length === 0 || k1s.some(k1 => k1.trim() === '')) {
    throw new Error(
      'This note has no secret in the browser. If it is marked "on device", reconnect the vault before refreshing or spending it.'
    )
  }
}

const callbackUrl = (callback: string): URL => {
  try {
    return parseReadableUrl(callback)
  } catch {
    throw new Error('The service provided an invalid callback URL.')
  }
}

// A melt is LUD-03's GET, its k1 and pr in the query; a swap is a
// form-encoded POST to the callback as given, its spends in the body, so
// they stay out of the URL (luds 67fbf61). SERVICE refuses either sent the
// other way.
const callbackRequest = async (
  callback: string,
  params: [string, string][],
  method: 'GET' | 'POST'
): Promise<WithdrawSuccessResponse> => {
  requireSpends(params.filter(([key]) => key === 'k1').map(([, v]) => v))
  const cbUrl = callbackUrl(callback)
  let body: any
  try {
    if (method === 'GET') {
      for (const [key, value] of params) cbUrl.searchParams.append(key, value)
      body = await lnurlFetch(cbUrl)
    } else {
      body = await lnurlFetch(cbUrl, 'POST', params)
    }
  } catch (err) {
    // a k1 already mid-melt (see meltNote) rejects any other callback
    // naming it with this exact reason string, verbatim per spec
    if (err instanceof ServiceError && err.reason === 'pending') {
      throw new PendingNoteError()
    }
    // a transport-level failure leaves the mutation's outcome unknown -
    // it must reach callers typed, not reclassified from its message text
    if (err instanceof AmbiguousMintError) throw err
    throw classifyNoteError(err as Error)
  }
  if (body?.status !== 'OK') {
    throw new AmbiguousMintError('Operation was not confirmed by the service.')
  }
  return body as WithdrawSuccessResponse
}

export type MeltResult = {
  // LUD-21 verify URL for this melt, which LUD-25 requires on a melt's OK
  // (luds fd80cdd): unguessable, unique to the melt, the same on a retry.
  // Follow it with fetchMeltState to learn whether the payment settled or
  // failed - the informational GET answers 0 either way while it is in
  // flight. Absent only from a non-conformant SERVICE; the melt still
  // happened.
  verify?: string
  // the invoice being paid, echoed back alongside the proof - lets the
  // caller bind a later settled report to THIS melt, not some other
  // payment's (see sameInvoice)
  pr?: string
}

// melt: burn a single note, the service pays `pr` - for any amount from the
// note's minWithdrawable (its value rounded down to whole sats) to its
// value, or amountless, which it pays the value (luds b071263); SERVICE
// keeps what the pr leaves. Merge first to melt several notes in one
// payment. `{"status":"OK"}` here only means the payment is now in
// flight, NOT that the note is confirmed spent: SERVICE pays pr
// asynchronously and only finalizes the burn once it settles, restoring
// the note to outstanding if the payment fails instead. Callers should
// treat this as "melt requested," not "melt done," and follow `verify`.
// A retry with the same note and invoice is accepted again, with the same
// verify, even while the payment is pending.
export const meltNote = async (
  callback: string,
  k1: string,
  pr: string
): Promise<MeltResult> => {
  const body = await callbackRequest(
    callback,
    [
      ['k1', k1],
      ['pr', pr.trim()]
    ],
    'GET'
  )
  return {
    verify:
      typeof body.verify === 'string' && isAllowedServiceUrl(body.verify)
        ? body.verify
        : undefined,
    pr: typeof body.pr === 'string' ? body.pr : undefined
  }
}

// Where a melt stands, read off the LUD-21 verify its OK carried:
// 'inFlight' (the note is pending; poll again), 'settled' (the note is
// burned; the preimage, when given, is the receipt), or 'failed' (the
// payment failed and the note is outstanding again, worth what it was:
// LUD-21's "Not found", which a melt's verify answers once the note is
// restored).
export type MeltState =
  | {state: 'inFlight'}
  | {state: 'settled'; preimage: string | null}
  | {state: 'failed'}

// Reads a melt's verify answer, a parsed body or a ServiceError.
export const parseMeltVerify = (body: any): MeltState => {
  if (body?.status === 'ERROR') {
    const reason = typeof body.reason === 'string' ? body.reason : ''
    if (/^not found\.?$/i.test(reason.trim())) return {state: 'failed'}
    throw new ServiceError(reason)
  }
  if (typeof body?.settled !== 'boolean') {
    throw new Error('Service returned an unexpected verify response.')
  }
  if (!body.settled) return {state: 'inFlight'}
  return {
    state: 'settled',
    preimage:
      typeof body.preimage === 'string' && /^[0-9a-f]{64}$/i.test(body.preimage)
        ? body.preimage.toLowerCase()
        : null
  }
}

// Follows a melt's verify once, without putting the spend on the wire
// again. When `pr` is given, a settled answer's preimage must hash to its
// payment hash, so a SERVICE cannot report somebody else's payment as this
// one's receipt.
export const fetchMeltState = async (
  verifyUrl: string,
  pr?: string
): Promise<MeltState> => {
  let body: any
  try {
    body = await lnurlFetch(verifyUrl)
  } catch (err) {
    if (err instanceof ServiceError) {
      return parseMeltVerify({status: 'ERROR', reason: err.reason})
    }
    throw err
  }
  const state = parseMeltVerify(body)
  if (state.state === 'settled' && state.preimage !== null && pr) {
    if (
      decodeBolt11PaymentHash(pr) !== null &&
      !verifyMeltPreimage(pr, state.preimage)
    ) {
      throw new Error(
        "The melt's verify reported a preimage for a different payment."
      )
    }
  }
  return state
}

// ---- hash-parameterized primitives ----
//
// The actual swap behind rotate/split/merge, taking the outputs the caller
// already has instead of generating them itself. This is what a device/
// hardware-vault integration would drive directly - its own new_secret/
// new_secret_pair produces `h`/`h2` there, not this module's own
// generateSecret(). rotateNote/splitNote/mergeNotes below are just the
// caller-generates-its-own-secret case of these.

export type HashedMutationResult = {signature?: string}

// Key-path outputs must be certified. A plain hash output is
// deliberately unsigned: there is no public note identifier to certify
// without disclosing its bearer secret. If SERVICE supplies a well-formed
// certificate for a hash, preserve it; otherwise absence or a malformed
// optional proof does not make the landed note unusable.
const mutationSignature = (
  body: any,
  index: number,
  output: string
): string | undefined => {
  if (isPubkeyCommitment(output)) return requireMutationSignature(body, index)
  try {
    return requireMutationSignature(body, index)
  } catch {
    return undefined
  }
}

export type SwapResult = {
  // one per output, in order: its cs1, or undefined for a hash output
  // SERVICE sent none for
  signatures: (string | undefined)[]
}

// A swap (luds 67fbf61): burns every note in k1s and mints a note at every
// output - each but the last worth its `amountsMsat` entry, in order, the
// last the rest. As many outputs as k1s is a rotate, fewer a merge, more a
// split. Free: the outputs hold exactly the burned value. Amounts are
// positive whole msat, one fewer than outputs, refused locally before any
// spend goes on the wire. `short` sends a bearer output's h as its 64-hex
// short form instead of its cp1.
export const swapNotesWithHash = async (
  callback: string,
  k1s: string[],
  outputs: string[],
  amountsMsat: number[] = [],
  short = false
): Promise<SwapResult> => {
  if (outputs.length === 0) {
    throw new Error('A swap needs at least one resulting note.')
  }
  if (amountsMsat.length !== outputs.length - 1) {
    throw new Error('A swap carries exactly one fewer amount than outputs.')
  }
  if (amountsMsat.some(a => !Number.isSafeInteger(a) || a <= 0)) {
    throw new Error('A swap amount must be a positive whole number of msat.')
  }
  const params: [string, string][] = [
    ...k1s.map((k1): [string, string] => ['k1', k1])
  ]
  outputs.forEach((output, i) => {
    params.push(['p', refOf(output, short)])
    if (i < amountsMsat.length) params.push(['amount', String(amountsMsat[i])])
  })
  const body = await callbackRequest(callback, params, 'POST')
  return {
    signatures: outputs.map((output, i) => mutationSignature(body, i, output))
  }
}

export const rotateNoteWithHash = async (
  callback: string,
  k1: string,
  h: string,
  short = false
): Promise<HashedMutationResult> => {
  const [signature] = (await swapNotesWithHash(callback, [k1], [h], [], short))
    .signatures
  return signature === undefined ? {} : {signature}
}

export type HashedSplitResult = {
  signature?: string
  changeSignature?: string
}

// A two-way split: `h` worth amountMsat, the change `h2` the rest. The
// change is the last `p`, so a seed-derived one comes off the change chain.
export const splitNoteWithHash = async (
  callback: string,
  k1s: string[],
  amountMsat: number,
  h: string,
  h2: string,
  short = false
): Promise<HashedSplitResult> => {
  const [signature, changeSignature] = (
    await swapNotesWithHash(callback, k1s, [h, h2], [amountMsat], short)
  ).signatures
  return {
    ...(signature === undefined ? {} : {signature}),
    ...(changeSignature === undefined ? {} : {changeSignature})
  }
}

export const mergeNotesWithHash = async (
  callback: string,
  k1s: string[],
  h: string,
  short = false
): Promise<HashedMutationResult> => {
  const [signature] = (await swapNotesWithHash(callback, k1s, [h], [], short))
    .signatures
  return signature === undefined ? {} : {signature}
}

// The *WithHash mutations above, sending each bearer output's h as its
// 64-hex short form instead of its cp1.
export const rotateNoteWithHashShort = (
  callback: string,
  k1: string,
  h: string
): Promise<HashedMutationResult> => rotateNoteWithHash(callback, k1, h, true)

export const splitNoteWithHashShort = (
  callback: string,
  k1s: string[],
  amountMsat: number,
  h: string,
  h2: string
): Promise<HashedSplitResult> =>
  splitNoteWithHash(callback, k1s, amountMsat, h, h2, true)

export const mergeNotesWithHashShort = (
  callback: string,
  k1s: string[],
  h: string
): Promise<HashedMutationResult> => mergeNotesWithHash(callback, k1s, h, true)

export type RotateResult = {k1: string; signature?: string}

// An output whose OWN k1 already proves key ownership - ck1 directly, or a
// script-path note's cw1 (its leaf's own signature, or for a keyless leaf
// the mere ability to satisfy it, already establishes the redeemer controls
// the note) - reissuing it as a bearer preimage on every rotate/split/merge
// would silently turn a seed-recoverable key-path note back into a bearer
// note (one that never survives its first refresh).
// `isUpgradedSecret` names which input shapes count. `preferPubkey` names
// whether the note(s) feeding this mutation were themselves one of those
// shapes; generatePubkeySecret returning null (no pubkey provider
// configured, or the seed-derived key isn't available right now) always
// falls back to the ordinary legacy provider, same as an application that
// never wired a pubkey provider up at all - this never throws on its own. Exported:
// reused by internalTransfer.ts for a split's own change output, the one
// output of an internal transfer this wallet actually keeps for itself
// (the other output names the recipient's pk_i directly - see
// payInternalTransfer).
export const isUpgradedSecret = (k1: string): boolean => isCk1(k1) || isCw1(k1)

// `role` picks which of 25.md's two WALLET-owned purposes a pubkey-bound
// secret draws from: 'output' (purpose 0 - an ordinary rotate/merge result,
// or a split's own resulting note) or 'change' (purpose 1 - a split's
// change note only). The two are independent counters on the same branch
// specifically so they never collide with each other - see
// recoverableNotes.ts's NOTE_PURPOSE_* constants.
export type OutputSecretRole = 'output' | 'change'

export const generateOutputSecret = (
  domain: string,
  preferPubkey: boolean,
  role: OutputSecretRole = 'output'
): string => {
  if (preferPubkey) {
    const pubkeySecret =
      role === 'change'
        ? generateChangePubkeySecret(domain)
        : generatePubkeySecret(domain)
    if (pubkeySecret) return pubkeySecret
  }
  return generateSecret(domain)
}

// the value actually disclosed to SERVICE for a freshly generated output,
// sent as a swap's p
export const disclosedValue = (secret: string): string => {
  if (isCk1(secret)) {
    const cp1 = cp1FromCk1(secret)
    // generateOutputSecret only ever returns a pubkey secret from a
    // configured provider that is itself trusted to hand back a real ck1
    // (see PubkeySecretProvider's own contract) - unreachable in practice,
    // but a malformed one must fail loudly rather than silently disclose
    // nothing (which would tell SERVICE to key the note by no value at all)
    if (!cp1) throw new Error('Generated an invalid pubkey secret.')
    return cp1
  }
  return hashK1(secret)
}

// rotate: burn k1, get a fresh secret of the same value - closes the window
// in which any previous holder (or logged URL) could redeem the note. Also
// how a wallet obtains a compact, offline-verifiable copy of a note that
// doesn't have one yet (e.g. straight after minting). Per LUD-25, the
// wallet - not the service - generates that fresh secret and discloses
// only its hash (h): the service never sees, generates, or persists the
// replacement note's raw secret, closing the prior-holder exposure a
// server-generated one would otherwise reopen every time.
export const rotateNote = async (
  callback: string,
  k1: string
): Promise<RotateResult> => {
  const newK1 = generateOutputSecret(serverOf(callback), isUpgradedSecret(k1))
  try {
    const result = await rotateNoteWithHash(callback, k1, disclosedValue(newK1))
    return {k1: newK1, signature: result.signature}
  } catch (err) {
    // the request may have landed - the fresh secret is then the only copy
    // of the rotated note, so it rides the error rather than vanishing
    if (err instanceof AmbiguousMintError) {
      throw new AmbiguousMutationError((err as Error).message, [newK1])
    }
    throw err
  }
}

// The holder-initiated counterpart to rotateNote's own passive "never
// downgrade" policy (isUpgradedSecret above): rotateNote only ever
// PRESERVES a note that's already ck1/cw1-shaped, it never turns a bearer
// note's preimage into one on its own (a silent, surprising upgrade is not
// what an ordinary refresh/rotate should do). This is for the explicit
// "Upgrade" action a holder picks for exactly that (see BearerCard.tsx) -
// unlike generateOutputSecret's own soft preference, a caller here has
// asked for the upgrade specifically, so a missing pubkey provider (no
// seed loaded, or none configured at all) throws rather than silently
// completing an ordinary same-kind rotate that isn't the upgrade it was
// asked to do.
export const upgradeNote = async (
  callback: string,
  k1: string
): Promise<RotateResult> => {
  const newK1 = generatePubkeySecret(serverOf(callback))
  if (!newK1) {
    throw new Error(
      'No seed-derived key is loaded for this wallet - restore or re-enter your seed first.'
    )
  }
  try {
    const result = await rotateNoteWithHash(callback, k1, disclosedValue(newK1))
    return {k1: newK1, signature: result.signature}
  } catch (err) {
    // the request may have landed - the fresh secret is then the only copy
    // of the upgraded note, so it rides the error rather than vanishing
    if (err instanceof AmbiguousMintError) {
      throw new AmbiguousMutationError((err as Error).message, [newK1])
    }
    throw err
  }
}

// `plain`: skip any pubkey-bound (seed-derived) output and mint a plain
// bearer preimage from the ordinary provider instead, disclosing its h in
// the 64-hex short form rather than as a cp1 - a caller's explicit opt-out
// of the key-path preference splitNote/mergeNotes otherwise apply.
export type MutationOptions = {plain?: boolean}

export type SplitResult = {
  k1: string
  signature?: string
  change: string
  changeSignature?: string
}

// split: burn one or many k1s (LUD-25: "one or many | no | yes"), mint one
// note worth `amountMsat` and one carrying the remainder of their combined
// value - both secrets wallet-generated per LUD-25 (see rotateNote),
// disclosed as h/h2. Splitting several notes at once needs no prior merge:
// this burns all of them in a single request, same as mergeNotes does.
// Both outputs prefer a pubkey-bound secret only when EVERY input already
// is one (ck1 or cw1 - see isUpgradedSecret) - a mixed batch (at least one
// legacy input) keeps the existing, safe default rather than guessing
// which side of the split "owns" the upgrade.
export const splitNote = async (
  callback: string,
  k1s: string[],
  amountMsat: number,
  options: MutationOptions = {}
): Promise<SplitResult> => {
  const domain = serverOf(callback)
  const preferPubkey = !options.plain && k1s.every(isUpgradedSecret)
  const newK1 = generateOutputSecret(domain, preferPubkey)
  const changeK1 = generateOutputSecret(domain, preferPubkey, 'change')
  try {
    const result = await splitNoteWithHash(
      callback,
      k1s,
      amountMsat,
      disclosedValue(newK1),
      disclosedValue(changeK1),
      !!options.plain
    )
    return {
      k1: newK1,
      signature: result.signature,
      change: changeK1,
      changeSignature: result.changeSignature
    }
  } catch (err) {
    // the request may have landed - the fresh secrets are then the only
    // copies of both outputs, so they ride the error rather than vanishing
    if (err instanceof AmbiguousMintError) {
      throw new AmbiguousMutationError((err as Error).message, [
        newK1,
        changeK1
      ])
    }
    throw err
  }
}

// merge: burn all given notes, mint one worth their sum - wallet-generated
// secret per LUD-25 (see rotateNote), disclosed as h. Same all-or-nothing
// pubkey preference as splitNote above (isUpgradedSecret).
export const mergeNotes = async (
  callback: string,
  k1s: string[],
  options: MutationOptions = {}
): Promise<RotateResult> => {
  const newK1 = generateOutputSecret(
    serverOf(callback),
    !options.plain && k1s.every(isUpgradedSecret)
  )
  try {
    const result = await mergeNotesWithHash(
      callback,
      k1s,
      disclosedValue(newK1),
      !!options.plain
    )
    return {k1: newK1, signature: result.signature}
  } catch (err) {
    // the request may have landed - the fresh secret is then the only copy
    // of the merged note, so it rides the error rather than vanishing
    if (err instanceof AmbiguousMintError) {
      throw new AmbiguousMutationError((err as Error).message, [newK1])
    }
    throw err
  }
}

export type SettledNote = {
  k1: string
  amountMsat: number
  signature?: string
  callback: string
}

// Resolves what a split's change note or a merge's result note is actually
// worth without mutating it again. Neither response
// carries its own amount (WithdrawSuccessResponse has none - the spec's
// only source of truth for a note's value is an informational GET), and a
// mint that charges fees (LUD-25) may have deducted some from a split's
// change, or refunded some into a merge's result - using the naively
// computed pre-fee amount instead pairs a wrong `amount` with a signature
// the mint actually issued for the true one, so the note looks unsigned
// even though it isn't. The lookup uses h=sha256(k1), so the existing note and
// its signature can be retained without another mutation.
export const settleNote = async (
  baseUrl: string,
  k1: string,
  expectedAmountMsat: number,
  signature: string | undefined
): Promise<SettledNote> => {
  const info = await fetchNoteInfo(
    withNewK1(baseUrl, k1, expectedAmountMsat, signature)
  )
  if (isEmptyNote(info)) throw new NoteEmptyError()
  return {
    k1,
    amountMsat: info.maxWithdrawable,
    signature,
    callback: info.callback
  }
}
