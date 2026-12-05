// ---- LUD-25 fees (luds 67fbf61, b071263) ----
//
// SERVICE charges fees only when value enters it: a mint (or a LUD-26
// auto-mint) credits `amount - base_msat - floor(amount * ppm / 1e6)` msat,
// and every mint invoice quotes the `credit` it will hold. Swaps are free; a
// melt pays the note's value, SERVICE paying its routing from the fees it
// collected. `fees` is advertised as `lnurlcash.fees = {base_msat, ppm}` on
// the mint payRequest and on every note's withdrawRequest, the same in both.

export type MintFee = {
  baseFeeMsat: number
  feePpm: number
}

// The current LUD-25 draft profile requires enough room for exactly what
// a wallet-generated secret + hashK1 produce: a hex-encoded 32-byte hash.
export const MIN_COMMENT_LENGTH_FOR_SECRET = 64

// No note is ever worth less: a mint crediting less, or a swap's last `p`
// left with less, is refused `insufficient value`.
export const MIN_NOTE_MSAT = 1000

export type PayRequestCommentInfo = {commentAllowed?: number}

// true only if SERVICE's payRequest advertised enough `commentAllowed`
// (LUD-12) to carry a hex-encoded 32-byte hash. Generic callers can inspect
// this predicate; mint-creation paths must call requireMintComment below.
export const canUseMintComment = (info: PayRequestCommentInfo): boolean =>
  typeof info.commentAllowed === 'number' &&
  info.commentAllowed >= MIN_COMMENT_LENGTH_FOR_SECRET

// Refuse before requesting an invoice: paying an unnamed mint invoice can
// recreate the preimage-race design the current LUD-25 profile removes.
export const requireMintComment = (info: PayRequestCommentInfo): void => {
  if (!canUseMintComment(info)) {
    throw new Error(
      'This mint cannot create current LUD-25 notes because it does not advertise commentAllowed: 64.'
    )
  }
}

// above 2^53 a number loses integer precision: a fee read wrong is worse
// than no fee
const feeValue = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null

// Reads `lnurlcash.fees`. null when absent or malformed - a fee this
// client does not know, so rely on the quoted credit alone. A >= 100% ppm
// can never net anything, so there is no gross-up to offer: unknown too.
export const readFees = (fees: unknown): MintFee | null => {
  if (!fees || typeof fees !== 'object') return null
  const raw = fees as Record<string, unknown>
  const baseFeeMsat = feeValue(raw.base_msat)
  const feePpm = feeValue(raw.ppm)
  if (baseFeeMsat === null || feePpm === null) return null
  if (feePpm >= 1_000_000) return null
  return {baseFeeMsat, feePpm}
}

// a fee that withholds nothing, the same as a fee-free mint
export const isFeeFree = (fee: MintFee | null | undefined): boolean =>
  !fee || (fee.baseFeeMsat === 0 && fee.feePpm === 0)

// floor(msat * ppm / 1e6), exact at any msat amount: gross * ppm exceeds
// Number.MAX_SAFE_INTEGER around 100 BTC at a realistic ppm, and a rounded
// product floors to the wrong msat - so the multiply is split across the
// divide, keeping both halves exact
export const proportionalFee = (msat: number, ppm: number): number => {
  const whole = Math.floor(msat / 1e6)
  const rest = msat % 1e6
  return whole * ppm + Math.floor((rest * ppm) / 1e6)
}

// What `fees` say a mint of grossMsat credits, in whole msat:
// gross - base - floor(gross * ppm / 1e6), at least 0. A fee-free mint (fee
// null) credits the gross. Under MIN_NOTE_MSAT SERVICE refuses the invoice
// request (`insufficient value`); see mintCreditOrNull. SERVICE MAY quote a
// higher credit, never a lower one - the invoice's `lnurlcash.credit` is
// what the note will hold.
export const applyMintFee = (
  grossMsat: number,
  fee: MintFee | null
): number => {
  if (!fee) return grossMsat
  return Math.max(
    0,
    grossMsat - fee.baseFeeMsat - proportionalFee(grossMsat, fee.feePpm)
  )
}

// applyMintFee, or null where SERVICE refuses the mint as `insufficient
// value` (a credit under MIN_NOTE_MSAT)
export const mintCreditOrNull = (
  grossMsat: number,
  fee: MintFee | null
): number | null => {
  const credit = applyMintFee(grossMsat, fee)
  return credit < MIN_NOTE_MSAT ? null : credit
}

// the inverse: the smallest invoice whose note still nets netMsat once
// SERVICE's fee comes out - exactly netMsat for a fee-free mint. It has to
// be the smallest - anything above it is the payer overpaying a fee for
// nothing - and the flooring in the ppm part puts it a little either side
// of the linear inverse, so it's searched for rather than computed
// (applyMintFee is non-decreasing in gross, so that gross always exists and
// is unique)
export const grossUpForMintFee = (
  netMsat: number,
  fee: MintFee | null
): number => {
  if (netMsat <= 0) return 0
  let lo = netMsat
  let hi = netMsat + (fee?.baseFeeMsat ?? 0) + 1000
  // doubled rather than derived from the linear inverse, which divides by
  // zero at a 100% fee. Exhausting the guard means no gross ever nets
  // netMsat (a >= 100% fee, which readFees already refuses to return)
  let guard = 0
  while (applyMintFee(hi, fee) < netMsat && guard++ < 64) hi *= 2
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (applyMintFee(mid, fee) < netMsat) lo = mid + 1
    else hi = mid
  }
  return lo
}

// A swap's resulting values (luds 67fbf61): each `p` but the last is worth
// its `amount`, in order, and the last the rest of the burned notes' value.
// null where SERVICE refuses it: amounts that are not positive whole msat,
// not one fewer than the outputs, or a last output under MIN_NOTE_MSAT
// (`insufficient value`).
export const swapOutputValues = (
  valuesInMsat: number[],
  amountsMsat: number[]
): number[] | null => {
  if (
    amountsMsat.some(a => !Number.isSafeInteger(a) || a <= 0) ||
    valuesInMsat.some(v => !Number.isSafeInteger(v) || v < 0)
  ) {
    return null
  }
  const total = valuesInMsat.reduce((sum, v) => sum + v, 0)
  const last = total - amountsMsat.reduce((sum, a) => sum + a, 0)
  if (last < MIN_NOTE_MSAT) return null
  return [...amountsMsat, last]
}

// A melt's bounds (luds b071263): the note's withdrawRequest offers
// maxWithdrawable = its value and minWithdrawable = that value rounded down
// to whole satoshis, so a wallet that invoices only in whole sats can still
// melt a note with a msat remainder; SERVICE keeps what the pr leaves.
export type MeltBounds = {minMsat: number; maxMsat: number}

export const meltBoundsOf = (valueMsat: number): MeltBounds => ({
  minMsat: Math.floor(valueMsat / 1000) * 1000,
  maxMsat: valueMsat
})

// What a melt of a note worth valueMsat pays a pr for prAmountMsat (null:
// an amountless pr, paid the note's value), or null when SERVICE rejects
// that pr. The rest of the value, under 1000 msat, SERVICE keeps.
export const meltPaidMsat = (
  valueMsat: number,
  prAmountMsat: number | null
): number | null => {
  if (prAmountMsat === null) return valueMsat
  const {minMsat, maxMsat} = meltBoundsOf(valueMsat)
  return prAmountMsat >= minMsat && prAmountMsat <= maxMsat
    ? prAmountMsat
    : null
}
