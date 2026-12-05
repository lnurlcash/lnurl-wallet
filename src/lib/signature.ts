import {sha256} from '@noble/hashes/sha2.js'
import {secp256k1, schnorr} from '@noble/curves/secp256k1.js'
import {bytesToHex, hexToBytes, utf8ToBytes} from '@noble/hashes/utils.js'
import {AmbiguousMintError} from './errors'
import {serviceDomainOf} from './branchDerivation'
import {
  decodeCs1WithAmount,
  isCs1WithAmount,
  isCk1,
  isCw1,
  decodeCk1,
  encodeCp1,
  outputKeyOfCw1
} from './recoverableNotes'
import type {DecodedCk1} from './recoverableNotes'
import {
  bearerNoteIdOfHash,
  bearerNoteIdOfPreimage,
  keyPathSighash,
  spendDomainOf
} from './spend'

// ---- offline verification ----

export const MINT_PUBKEY_PATTERN = /^0[23][0-9a-f]{64}$/i

export const parseMintKey = (body: any): {mintPubkey: string} => {
  if (
    typeof body?.mintPubkey !== 'string' ||
    !MINT_PUBKEY_PATTERN.test(body.mintPubkey)
  ) {
    throw new Error(
      'SERVICE did not publish a valid persistent signing key (mintPubkey).'
    )
  }
  return {mintPubkey: body.mintPubkey.toLowerCase()}
}

// exported so callers can hash the mint secret behind a LUD-12 `comment`
// the same way a rotate/split/merge hash names a fresh output - it's the
// same hex-in/hex-out sha256 either way, just applied to a not-yet-disclosed
// secret instead of an existing k1
export const hashK1 = (k1: string): string => bytesToHex(sha256(hexToBytes(k1)))

// A note's cs1 certificate, signed the same way LUD-13 signs its auth seed
// phrase - the standard Lightning node `signmessage` wrapping:
//   message = "LNURLcash:" || domain || ":" || amount_msat || ":" || hex(Q) || ":" || t
//   digest  = sha256(sha256("Lightning Signed Message:" || message))
// Q is the note's taproot output key (25.md's Offline verification). For a
// bearer note that is the Q its hash h names (spend.ts's bearerNote).
// `domain` is the mint's host as spendDomainOf canonicalises it, so a
// certificate never vouches for a note at another mint, and t (decimal
// Unix seconds) is when SERVICE signed it, carried in the cs1 itself
// (luds fd80cdd). A certificate proves the note was outstanding at t, not
// that it still is: weigh its age.
const LIGHTNING_SIGNED_MESSAGE_PREFIX = utf8ToBytes('Lightning Signed Message:')

// The message a SERVICE certifies for the note Q (64 hex) at `domain` (a
// note URL, a mint URL or a bare host), signed at Unix time `t`.
export const noteSignatureMessageForKey = (
  outputKeyHex: string,
  domain: string,
  amountMsat: number,
  t: number
): string => {
  if (!/^[0-9a-fA-F]{64}$/.test(outputKeyHex.trim())) {
    throw new Error('A note id must be 32 bytes of hex.')
  }
  const id = outputKeyHex.trim().toLowerCase()
  return `LNURLcash:${spendDomainOf(domain)}:${amountMsat}:${id}:${t}`
}

export const noteSignatureDigestForKey = (
  outputKeyHex: string,
  domain: string,
  amountMsat: number,
  t: number
): Uint8Array => {
  const message = utf8ToBytes(
    noteSignatureMessageForKey(outputKeyHex, domain, amountMsat, t)
  )
  return sha256(
    sha256(new Uint8Array([...LIGHTNING_SIGNED_MESSAGE_PREFIX, ...message]))
  )
}

// Does r || s || recovery-id recover to `mintPubkeyHex` over `digest`?
const recoversTo = (
  digest: Uint8Array,
  signature: Uint8Array,
  mintPubkeyHex: string
): boolean => {
  try {
    // `digest` is already the final double-sha256 per the spec/LUD-13 -
    // @noble/curves' recoverPublicKey otherwise defaults to `prehash:
    // true` and hashes it again internally, which would make this
    // recover against a value nothing ever actually signed and never
    // match a real signer's key
    const recidLeading = new Uint8Array([
      signature[64]!,
      ...signature.subarray(0, 64)
    ])
    const recovered = secp256k1.recoverPublicKey(recidLeading, digest, {
      prehash: false
    })
    return bytesToHex(recovered) === mintPubkeyHex.trim().toLowerCase()
  } catch {
    return false
  }
}

// A note's certificate, by its Q (hex) directly: the time it was signed at,
// t, or null when it does not verify. The cs1 must state `amountMsat` in
// its human-readable part as well as sign it - a payload moved under
// another amount's prefix would otherwise verify while displaying an
// amount nobody certified. Never throws.
export const verifyNoteSignatureForKey = (
  outputKeyHex: string,
  domain: string,
  amountMsat: number,
  signature: string,
  mintPubkeyHex: string
): number | null => {
  const cs1 = decodeCs1WithAmount(signature)
  if (!cs1 || cs1.amountMsat !== amountMsat) return null
  let digest: Uint8Array
  try {
    digest = noteSignatureDigestForKey(outputKeyHex, domain, amountMsat, cs1.t)
  } catch {
    return null
  }
  return recoversTo(digest, cs1.signature, mintPubkeyHex) ? cs1.t : null
}

// The note id a certificate for the note spent by `k1` is signed over: its
// Q, read or derived locally from k1's own shape with no network - a ck1
// carries it, a cw1's control block commits to it, a hex preimage's bearer
// note is built from it. Only the certificate is checked here, not whether
// k1 itself opens Q; for a ck1 that needs the note's domain, see
// recoverNoteOwnershipPubkey.
const noteIdOfK1 = (k1: string): string | null => {
  if (isCk1(k1)) {
    const pubkey = ck1Pubkey(k1)
    return pubkey ? bytesToHex(pubkey) : null
  }
  if (isCw1(k1)) return outputKeyOfCw1(k1)
  try {
    return bearerNoteIdOfPreimage(k1)
  } catch {
    return null // a malformed stored k1 is unverifiable, never a crash
  }
}

// When the certificate of the note `k1` spends was signed, or null when it
// does not verify. `domain` is the note's mint - its URL, host or bare
// hostname.
export const noteCertificateSignedAt = (
  k1: string,
  domain: string,
  amountMsat: number,
  signature: string,
  mintPubkeyHex: string
): number | null => {
  const id = noteIdOfK1(k1)
  return id === null
    ? null
    : verifyNoteSignatureForKey(
        id,
        domain,
        amountMsat,
        signature,
        mintPubkeyHex
      )
}

export const verifyNoteSignature = (
  k1: string,
  domain: string,
  amountMsat: number,
  signature: string,
  mintPubkeyHex: string
): boolean =>
  noteCertificateSignedAt(k1, domain, amountMsat, signature, mintPubkeyHex) !==
  null

// A sealed vault discloses h=sha256(k1), not k1. A bound-mint receipt
// certifies the bearer note h names, so the companion can authenticate it
// without asking the device to export the bearer secret. Returns t, or
// null.
export const verifyNoteSignatureHash = (
  h: string,
  domain: string,
  amountMsat: number,
  signature: string,
  mintPubkeyHex: string
): number | null => {
  let id: string
  try {
    id = bearerNoteIdOfHash(h)
  } catch {
    return null
  }
  return verifyNoteSignatureForKey(
    id,
    domain,
    amountMsat,
    signature,
    mintPubkeyHex
  )
}

// ---- LUD-25 key-path spends (ck1) ----
//
// A ck1 is Q || sig: a plain BIP-340 Schnorr signature by the note's own key
// over the canonical spend transaction's key-path sighash for the note's
// mint (spend.ts's keyPathSighash) - never a free-form message, so the
// mint can hand it to an off-the-shelf taproot verifier (Bitcoin Core's own,
// via lnurlcashkernel), and a signature one mint has seen can never be
// replayed at another. Q travels alongside the signature, since a Schnorr
// signature does not reveal its key.

// BIP-340's own aux_rand exists to harden a HARDWARE signer against fault/
// side-channel attacks across repeated signings - it is not what makes a
// single signature secure. 25.md asks for the opposite here: a key has one
// signature per mint, and a note recovered again later (address-branch
// rescan, this wallet's own addressRecovery.ts) must re-derive the
// identical ck1 byte-for-byte, or a plain string-equality "already held"
// check would treat the same note as a brand new one every scan. A fixed,
// all-zero aux_rand makes the signature a pure function of (secretKey,
// sighash) - and the sighash of (Q, domain).
const ZERO_AUX_RAND = new Uint8Array(32)

// The one note-signing function in this file - everything else only
// verifies. `domain` is the note's mint: its withdraw URL, server URL, or
// bare host (see spend.ts's spendDomainOf). Returns the note's x-only
// pubkey (its Q) alongside the 64-byte signature; callers bech32m-encode
// both together as ck1 (see recoverableNotes.ts's encodeCk1).
export const signNoteOwnership = (
  secretKey: Uint8Array,
  domain: string
): {pubkeyXOnly: Uint8Array; signature: Uint8Array} => {
  const pubkeyXOnly = schnorr.getPublicKey(secretKey)
  return {
    pubkeyXOnly,
    signature: schnorr.sign(
      keyPathSighash(pubkeyXOnly, spendDomainOf(domain)),
      secretKey,
      ZERO_AUX_RAND
    )
  }
}

export type NoteOwnershipPubkey = {pubkeyXOnly: Uint8Array}

// The note's Q a ck1 names, decoded only - nothing verified. What a lookup
// (p=cp1<Q>) or an output disclosure needs: SERVICE verifies the spend
// itself before honouring it.
export const ck1Pubkey = (ck1: string): Uint8Array | null =>
  decodeCk1(ck1)?.pubkeyXOnly ?? null

// Verifies a ck1 opens its note at `domain` (a note or mint URL, or a bare
// host), WITHOUT contacting SERVICE, and returns that note's Q. The current
// shape is verified directly - Verify(Q, keyPathSighash(Q, domain), sig) -
// so an unverified Q paired with a garbage signature never passes the way
// ECDSA recovery could never fail to produce *some* key.
export const recoverNoteOwnershipPubkey = (
  ck1: string,
  domain: string
): NoteOwnershipPubkey | null => {
  const decoded: DecodedCk1 | null = decodeCk1(ck1)
  if (!decoded) return null
  try {
    const sighash = keyPathSighash(decoded.pubkeyXOnly, spendDomainOf(domain))
    return schnorr.verify(decoded.signature, sighash, decoded.pubkeyXOnly)
      ? {pubkeyXOnly: decoded.pubkeyXOnly}
      : null
  } catch {
    return null
  }
}

// ---- LUD-26: un-/registering a Lightning Address ----
//
// A registration proof: a BIP-340 signature by a share's own key p
// (branchDerivation.ts's deriveShareNode), verified by the SERVICE against
// x(P) of a cx1, over a BIP-340 tagged hash (luds 67fbf61):
//
//   tagged_hash("LNURLcash/register",   domain:username:cx1)   POST, and a PUT's newsig
//   tagged_hash("LNURLcash/update",     domain:username:cx1)   a PUT's sig by the key on file, cx1 the new one
//   tagged_hash("LNURLcash/unregister", domain:username)       DELETE, by the key on file
//
// `domain` (the mint's host, canonicalised as LUD-25's domain) stops a proof
// one mint saw being replayed at another, binding the cx1 stops it putting
// another chain code around the same key or redirecting an update, and the
// username and cx1 are signed lowercase, as the SERVICE stores them.
export type AddressProofAction = 'register' | 'update' | 'unregister'

// the message a proof's tagged hash is over
export const addressProofMessage = (
  action: AddressProofAction,
  domain: string,
  username: string,
  cx1?: string
): string => {
  const at = `${serviceDomainOf(domain)}:${username.trim().toLowerCase()}`
  if (action === 'unregister') return at
  if (!cx1) throw new Error(`A ${action} proof binds the cx1 it puts on file.`)
  return `${at}:${cx1.trim().toLowerCase()}`
}

export const addressProofDigest = (
  action: AddressProofAction,
  domain: string,
  username: string,
  cx1?: string
): Uint8Array =>
  schnorr.utils.taggedHash(
    `LNURLcash/${action}`,
    utf8ToBytes(addressProofMessage(action, domain, username, cx1))
  )

// returns the raw 64-byte Schnorr signature - callers hex-encode it for the
// wire, not bech32m: unlike ck1/cs1 this value is never a note's own bearer
// secret, only ever a one-off proof.
export const signAddressProof = (
  shareSecretKey: Uint8Array,
  action: AddressProofAction,
  domain: string,
  username: string,
  cx1?: string
): Uint8Array =>
  // deterministic aux_rand - see signNoteOwnership's own ZERO_AUX_RAND
  // comment for why (a retried request should resend the exact same proof,
  // not a fresh-but-equally-valid one)
  schnorr.sign(
    addressProofDigest(action, domain, username, cx1),
    shareSecretKey,
    ZERO_AUX_RAND
  )

// the public commitment a wallet-generated ck1 secret names, computed
// purely locally (no SERVICE round trip) - lets a caller that only has a
// note's bearer secret (e.g. a wallet-initiated key-path mint, before the
// note even exists yet) get the exact same cp1 value the mint's own
// dispatch-by-shape comment handling expects, without separately tracking
// which branch/index it came from. Null (never throws) on anything that
// isn't actually a ck1, mirroring recoverNoteOwnershipPubkey's own
// "unverifiable, not a crash" convention.
// Whether a held k1 is a ck1 spending the note Q (x-only) - by Q, never by
// the ck1 string itself: the same note has a different ck1 per mint domain
// it was signed for, so a recovery scan must compare the Q.
export const k1SpendsNote = (k1: string | null, pubkeyXOnly: Uint8Array) => {
  const held = k1 ? ck1Pubkey(k1) : null
  return held !== null && bytesToHex(held) === bytesToHex(pubkeyXOnly)
}

export const cp1FromCk1 = (ck1: string): string | null => {
  const pubkey = ck1Pubkey(ck1)
  return pubkey ? encodeCp1(pubkey) : null
}

// A swap's certificates: `c` is an array, the i-th for the i-th `p` (luds
// 67fbf61). Each is a cs1, preserved exactly as SERVICE disclosed it, so
// the note's own stored URL/certificate matches the wire value
// byte-for-byte.
export const requireMutationSignature = (body: any, index: number): string => {
  const signature = Array.isArray(body?.c) ? body.c[index] : undefined
  if (typeof signature === 'string' && isCs1WithAmount(signature)) {
    return signature.trim()
  }
  // The SERVICE has already answered OK, so callers must preserve the fresh
  // output secret even though the response is non-conformant.  Reuse the
  // ambiguous-result path which carries or commits those secrets safely -
  // request.ts's rotateNote/splitNote/mergeNotes catch AmbiguousMintError
  // specifically and re-throw it as an AmbiguousMutationError carrying the
  // fresh secret(s), so this must stay an AmbiguousMintError and not a
  // plain Error, or that fund-safety path silently stops firing.
  throw new AmbiguousMintError(
    `SERVICE confirmed the swap without a valid certificate for output ${index + 1}.`
  )
}
