import {lnurlFetch} from './net'
import {parseReadableUrl} from './parseUrl'
import type {MintFee} from './fees'
import {applyMintFee, canUseMintComment, isFeeFree, readFees} from './fees'
import {lnurlcashOf} from './request'
import {parseMintKey, verifyNoteSignatureForKey} from './signature'
import {serviceDomainOf} from './branchDerivation'
import {
  decodeBolt11AmountMsat,
  invoiceMatchesMetadata,
  isPreimage,
  sameInvoice
} from './bolt11'
import {
  isPubkeyCommitment,
  decodeCp1,
  isCs1WithAmount
} from './recoverableNotes'
import {noteRef, shortNoteRef} from './spend'
import {bytesToHex} from '@noble/hashes/utils.js'

// ---- minting via LUD-06 payRequest ----

export type PayRequestInfo = {
  tag: 'payRequest'
  callback: string
  minSendable: number
  maxSendable: number
  metadata: string
  // The fields of the payRequest's `lnurlcash` object (luds 67fbf61), read
  // flat. withdrawLink: present when this payRequest belongs to a LUD-25
  // mint - its own mint payRequest, or a LUD-26 Lightning Address there.
  withdrawLink?: string
  // The SERVICE signing key, which may deliberately differ from the
  // invoice/node key. Required with withdrawLink, so a wallet knows the key
  // before it pays and can check what it mints; fetchPayRequest refuses a
  // lnurlcash object without a valid one.
  mintPubkey?: string
  // lnurlcash.fees, what a mint here credits; absent when it is fee-free or
  // SERVICE sent none this kit can read. The invoice's quoted credit is
  // authoritative.
  mintFee?: MintFee
  // a mint payRequest: lnurlcash and commentAllowed >= 64. Only one of these
  // takes a cp1 comment; a LUD-26 Lightning Address never does.
  isMint?: boolean
  // LUD-12 capacity. It is optional for a generic payRequest, but a current
  // LUD-25 mint payRequest must advertise at least 64 characters so the
  // wallet can send the hex sha256 commitment naming the new note.
  commentAllowed?: number
  // Additive ForgeSworn/Moneyer extension. Literal true means the mint also
  // accepts the matching `h` field and may offer an authenticated receipt;
  // it never substitutes for commentAllowed above.
  mintToHash?: boolean
}

export const fetchPayRequest = async (url: string): Promise<PayRequestInfo> => {
  const body = await lnurlFetch(url)
  if (body?.tag !== 'payRequest' || typeof body.callback !== 'string') {
    throw new Error('Not a payRequest (unexpected response).')
  }
  const cash = lnurlcashOf(body)
  const {lnurlcash: _raw, withdrawLink: _w, mintPubkey: _m, ...rest} = body
  const withdrawLink =
    cash && typeof cash.withdrawLink === 'string' ? cash.withdrawLink : null
  const mintFee = cash ? readFees(cash.fees) : null
  const commentAllowed =
    typeof body.commentAllowed === 'number' ? body.commentAllowed : undefined
  return {
    ...rest,
    ...(withdrawLink !== null ? {withdrawLink, ...parseMintKey(cash)} : {}),
    // a fee of 0,0 withholds nothing: read like a fee-free mint
    mintFee: isFeeFree(mintFee) ? undefined : mintFee!,
    isMint: withdrawLink !== null && canUseMintComment({commentAllowed}),
    mintToHash: body.mintToHash === true,
    commentAllowed
  } as PayRequestInfo
}

export type BoundMintCommitment = {
  // hex(Q) of the note the receipt credits
  h: string
  amountMsat: number
  // the mint's cs1 certificate for that note
  signature?: string
}

// This bound-mint-receipt extension's own `h`/`sig` fields name the same
// kind of thing p1/p2/sig do elsewhere - a note reference (a cp1, or a
// bearer note's hex h short form) and a cs1. The reference is normalized to
// the note's hex(Q) here, at the boundary, so equality checks and
// certificate verification work on the note itself whichever form was sent.
const normalizeNoteId = (value: string): string | null => {
  const decoded = decodeCp1(noteRef(value.trim().toLowerCase()))
  return decoded ? bytesToHex(decoded) : null
}

const normalizeSignature = (value: string): string | null =>
  isCs1WithAmount(value) ? value.trim() : null

const parseBoundMintCommitment = (
  value: unknown
): BoundMintCommitment | undefined => {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.h !== 'string') return undefined
  const h = normalizeNoteId(raw.h)
  if (
    h === null ||
    typeof raw.amount !== 'number' ||
    !Number.isSafeInteger(raw.amount) ||
    raw.amount <= 0 ||
    (raw.sig !== undefined && typeof raw.sig !== 'string')
  ) {
    return undefined
  }
  let signature: string | undefined
  if (typeof raw.sig === 'string') {
    const normalized = normalizeSignature(raw.sig)
    if (normalized === null) return undefined
    signature = normalized
  }
  return {
    h,
    amountMsat: raw.amount,
    ...(signature !== undefined ? {signature} : {})
  }
}

export type InvoiceResult = {
  pr: string
  // lnurlcash.credit (luds 67fbf61): what the note will be worth once this
  // invoice is paid, in msat - SERVICE credits exactly this. Show it before
  // paying. Absent from a payRequest that mints nothing.
  creditMsat?: number
  // LUD-21 (optional): a URL to poll for this invoice's settlement status
  verify?: string
  // LUD-11: false means SERVICE wants the payRequest LNURL/Lightning
  // Address itself (not this one invoice, which is always spent once
  // paid regardless) kept around and reused - per spec, disposable being
  // null/absent MUST be read as true, so only an explicit `false` counts
  disposable: boolean
  // Per-quote acknowledgement and optional pre-settlement commitment for
  // the additive bound-receipt extension.
  mintToHash: boolean
  mint?: BoundMintCommitment
}

// `outputHash` names a current LUD-25 mint output - a `cp1<Q>`, or a bearer
// note's hex `h` - sent as the mandatory LUD-12 `comment`: a bearer note as
// its hashlock note's `cp1<Q>` (see noteRef), or with requestInvoiceShort
// as its 64-hex short form. Only ever to a mint payRequest (isMint): it is
// omitted for an ordinary Lightning payment and for a LUD-26 Lightning
// Address, where SERVICE picks the note itself. A mint answers a `Q` that is
// already used `already in use` (or `pending`, named by another open mint
// invoice): retry with a fresh key. A repeated request for the same `Q` and
// amount gets the same open invoice back.
//
// Pass the payRequest itself rather than its callback to have the invoice
// checked against its metadata (LUD-06; see invoiceMatchesMetadata).
export const requestInvoice = async (
  payRequest: string | {callback: string; metadata?: string; mintFee?: MintFee},
  amountMsat: number,
  outputHash?: string,
  short = false
): Promise<InvoiceResult> => {
  const {callback, metadata} =
    typeof payRequest === 'string' ? {callback: payRequest} : payRequest
  const cbUrl = parseReadableUrl(callback)
  cbUrl.searchParams.set('amount', String(amountMsat))
  if (outputHash !== undefined) {
    const value = outputHash.trim().toLowerCase()
    if (isPubkeyCommitment(value) || isPreimage(value)) {
      cbUrl.searchParams.set(
        'comment',
        short ? shortNoteRef(value) : noteRef(value)
      )
    } else {
      throw new Error(
        'An output hash must be 32 bytes of hex, or a cp1 output key - no invoice was requested.'
      )
    }
  }
  const body = await lnurlFetch(cbUrl)
  if (typeof body?.pr !== 'string') {
    throw new Error('Service did not return an invoice.')
  }
  // a service that answers an amount request with an invoice for a
  // DIFFERENT amount is broken or hostile - the invoice's amount is
  // checked wherever it decodes (an amountless one is passed through:
  // nothing to check it against here, the mint judges it later)
  const invoiceMsat = decodeBolt11AmountMsat(body.pr)
  if (invoiceMsat !== null && invoiceMsat !== amountMsat) {
    throw new Error(
      `Service returned an invoice for ${invoiceMsat} msat, not the ${amountMsat} requested.`
    )
  }
  if (
    typeof metadata === 'string' &&
    !invoiceMatchesMetadata(body.pr, metadata)
  ) {
    throw new Error(
      "Service returned an invoice that does not commit to its payRequest's metadata."
    )
  }
  const credit = lnurlcashOf(body)?.credit
  const creditMsat =
    typeof credit === 'number' && Number.isSafeInteger(credit) && credit >= 0
      ? credit
      : undefined
  // SERVICE MAY quote more than its advertised fees give, never less
  if (
    creditMsat !== undefined &&
    typeof payRequest !== 'string' &&
    'mintFee' in payRequest &&
    payRequest.mintFee &&
    creditMsat < applyMintFee(amountMsat, payRequest.mintFee)
  ) {
    throw new Error(
      `Service quoted a credit of ${creditMsat} msat, less than its advertised fees give.`
    )
  }
  if (creditMsat !== undefined && creditMsat > amountMsat) {
    throw new Error(
      `Service quoted a credit of ${creditMsat} msat for a ${amountMsat} msat invoice.`
    )
  }
  return {
    pr: body.pr,
    ...(creditMsat !== undefined ? {creditMsat} : {}),
    verify: typeof body.verify === 'string' ? body.verify : undefined,
    disposable: body.disposable !== false,
    mintToHash: body.mintToHash === true,
    mint: parseBoundMintCommitment(body.mint)
  }
}

// requestInvoice, sending a bearer note's h as its 64-hex short form
// instead of its cp1
export const requestInvoiceShort = (
  payRequest: string | {callback: string; metadata?: string; mintFee?: MintFee},
  amountMsat: number,
  outputHash: string
): Promise<InvoiceResult> =>
  requestInvoice(payRequest, amountMsat, outputHash, true)

export type VerifyResult = {
  settled: boolean
  preimage: string | null
  pr: string
  mint?: BoundMintCommitment
}

// LUD-21: polls whether an invoice from requestInvoice has settled, via the
// URL it optionally returned as `verify`. `preimage` is only populated by a
// service that chooses to return it. For current comment-bound minting it is
// safe settlement proof and is not the note secret; callers must still bind
// the response to the exact requested invoice with sameInvoice.
export const fetchInvoiceVerification = async (
  verifyUrl: string
): Promise<VerifyResult> => {
  const body = await lnurlFetch(verifyUrl)
  if (typeof body?.settled !== 'boolean' || typeof body?.pr !== 'string') {
    throw new Error('Service returned an unexpected verify response.')
  }
  return {
    settled: body.settled,
    preimage: typeof body.preimage === 'string' ? body.preimage : null,
    pr: body.pr,
    mint: parseBoundMintCommitment(body.mint)
  }
}

// Refuse before an invoice is displayed unless the mint committed this exact
// quote to the staged device hash and a fee-compatible net amount. A
// pre-settlement signature would falsely claim value already exists.
export const requireBoundMintQuote = (
  invoice: InvoiceResult,
  expectedH: string,
  grossMsat: number,
  fee?: MintFee
): BoundMintCommitment => {
  const h = normalizeNoteId(expectedH)
  if (h === null) throw new Error('The expected mint output is malformed.')
  const commitment = invoice.mint
  if (!invoice.mintToHash || !invoice.verify || !commitment) {
    throw new Error(
      'The mint did not offer an authenticated device-bound receipt for this quote.'
    )
  }
  if (commitment.h !== h) {
    throw new Error('The mint committed the quote to a different output.')
  }
  // the note must be worth what the invoice quotes, which is at least what
  // the fees give (luds 67fbf61)
  if (
    (invoice.creditMsat !== undefined &&
      commitment.amountMsat !== invoice.creditMsat) ||
    commitment.amountMsat < applyMintFee(grossMsat, fee ?? null)
  ) {
    throw new Error(
      'The mint committed the quote to an unexpected note amount.'
    )
  }
  if (commitment.signature !== undefined) {
    throw new Error('The mint signed an output before its invoice settled.')
  }
  return commitment
}

// Authenticate the settled receipt without k1: the signature is over the
// already-known output hash. Invoice, hash and amount must all repeat the
// pre-payment commitment before the device can move PENDING -> CONFIRMED.
export const validateBoundMintReceipt = (
  invoice: InvoiceResult,
  verification: VerifyResult,
  expectedH: string,
  expectedAmountMsat: number,
  mintPubkey: string,
  // the mint's domain (any of its URLs), which LUD-26 certificates bind
  domain: string
): Required<BoundMintCommitment> => {
  if (!verification.settled) throw new Error('The invoice has not settled.')
  if (!sameInvoice(invoice.pr, verification.pr)) {
    throw new Error('The settlement receipt names a different invoice.')
  }
  const expectedNormalized = normalizeNoteId(expectedH)
  const receipt = verification.mint
  if (
    !receipt ||
    expectedNormalized === null ||
    receipt.h !== expectedNormalized ||
    receipt.amountMsat !== expectedAmountMsat
  ) {
    throw new Error('The settlement receipt does not match the mint quote.')
  }
  if (
    !receipt.signature ||
    !verifyNoteSignatureForKey(
      receipt.h,
      serviceDomainOf(domain),
      receipt.amountMsat,
      receipt.signature,
      mintPubkey
    )
  ) {
    throw new Error('The settled mint receipt has an invalid signature.')
  }
  return {...receipt, signature: receipt.signature}
}
