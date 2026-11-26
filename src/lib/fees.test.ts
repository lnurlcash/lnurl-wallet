import {describe, expect, it} from 'vitest'
import {
  readFees,
  isFeeFree,
  applyMintFee,
  mintCreditOrNull,
  grossUpForMintFee,
  swapOutputValues,
  meltBoundsOf,
  meltPaidMsat,
  canUseMintComment,
  requireMintComment,
  MIN_COMMENT_LENGTH_FOR_SECRET,
  type PayRequestCommentInfo
} from './fees'

describe('LUD-25 fees (luds 67fbf61)', () => {
  it('reads lnurlcash.fees', () => {
    expect(readFees({base_msat: 1000, ppm: 2000})).toEqual({
      baseFeeMsat: 1000,
      feePpm: 2000
    })
    // msat bases are fine now: fees are in whole msat
    expect(readFees({base_msat: 1500, ppm: 0})).toEqual({
      baseFeeMsat: 1500,
      feePpm: 0
    })
    expect(readFees({base_msat: 0, ppm: 0})).toEqual({
      baseFeeMsat: 0,
      feePpm: 0
    })
  })

  it('refuses a ppm of 100% or more, or values that are no safe integers', () => {
    for (const fees of [
      {base_msat: 0, ppm: 1_000_000},
      {base_msat: 1.5, ppm: 0},
      {base_msat: -1, ppm: 0},
      {base_msat: 9007199254740993, ppm: 0},
      {base_msat: '1000', ppm: 0},
      {ppm: 0},
      null,
      'Mint fees: 1000,0'
    ]) {
      expect(readFees(fees)).toBeNull()
    }
  })

  it('a fee of 0,0 withholds nothing', () => {
    expect(isFeeFree({baseFeeMsat: 0, feePpm: 0})).toBe(true)
    expect(isFeeFree(null)).toBe(true)
    expect(isFeeFree({baseFeeMsat: 1000, feePpm: 0})).toBe(false)
  })

  it('applies a flat fee plus a percentage of the gross amount, in msat', () => {
    const fee = {baseFeeMsat: 1000, feePpm: 2000} // 1 sat + 0.2%
    expect(applyMintFee(100_000, fee)).toBe(98_800)
    expect(applyMintFee(0, fee)).toBe(0) // never goes negative
    // a fee-free mint credits the gross, msat and all
    expect(applyMintFee(100_500, null)).toBe(100_500)
  })

  it('refuses a mint crediting under 1000 msat', () => {
    const fee = {baseFeeMsat: 1000, feePpm: 0}
    expect(mintCreditOrNull(1999, fee)).toBeNull()
    expect(mintCreditOrNull(2000, fee)).toBe(1000)
    expect(mintCreditOrNull(999, null)).toBeNull()
  })

  it('grosses up so the net amount survives the fee exactly', () => {
    const fees = [
      {baseFeeMsat: 1000, feePpm: 2000},
      {baseFeeMsat: 0, feePpm: 500_000}, // 50%, no flat component
      {baseFeeMsat: 5000, feePpm: 0}, // flat-only, no percentage
      {baseFeeMsat: 0, feePpm: 0} // no fee at all - gross-up is a no-op
    ]
    for (const fee of fees) {
      for (const net of [1, 1000, 21_000, 1_000_000]) {
        const gross = grossUpForMintFee(net, fee)
        expect(applyMintFee(gross, fee)).toBeGreaterThanOrEqual(net)
        // and it's the *smallest* such gross - anything above it is the
        // payer handing the mint a larger fee for no extra value
        expect(applyMintFee(gross - 1, fee)).toBeLessThan(net)
      }
    }
    expect(grossUpForMintFee(21_000, {baseFeeMsat: 0, feePpm: 0})).toBe(21_000)
  })
})

describe('LUD-25 swaps and melts', () => {
  it('a swap is free: the last output takes the rest', () => {
    expect(swapOutputValues([10_000], [4_000])).toEqual([4_000, 6_000])
    expect(swapOutputValues([4_000, 6_000], [])).toEqual([10_000])
    expect(swapOutputValues([10_000], [4_000.5])).toBeNull()
    expect(swapOutputValues([10_000], [9_500])).toBeNull()
  })

  it("a melt pays any pr from the value's whole sats to the value", () => {
    expect(meltBoundsOf(98_800)).toEqual({minMsat: 98_000, maxMsat: 98_800})
    expect(meltPaidMsat(98_800, 98_000)).toBe(98_000)
    expect(meltPaidMsat(98_800, null)).toBe(98_800)
    expect(meltPaidMsat(98_800, 97_999)).toBeNull()
    expect(meltPaidMsat(98_800, 98_801)).toBeNull()
  })
})

describe('LUD-12 comment protection (LUD-25 preimage-race mitigation)', () => {
  const payInfo = (commentAllowed?: number): PayRequestCommentInfo => ({
    commentAllowed
  })

  it('requires commentAllowed to fit a hex-encoded 32-byte hash', () => {
    expect(MIN_COMMENT_LENGTH_FOR_SECRET).toBe(64)
    expect(canUseMintComment(payInfo(64))).toBe(true)
    expect(canUseMintComment(payInfo(128))).toBe(true)
    expect(canUseMintComment(payInfo(63))).toBe(false)
    expect(canUseMintComment(payInfo(0))).toBe(false)
    expect(canUseMintComment(payInfo(undefined))).toBe(false)
  })

  it('ignores a malformed commentAllowed rather than trusting it', () => {
    expect(canUseMintComment({...payInfo(), commentAllowed: '64' as any})).toBe(
      false
    )
  })

  it('refuses current mint creation without the mandatory comment capacity', () => {
    expect(() => requireMintComment(payInfo(64))).not.toThrow()
    expect(() => requireMintComment(payInfo(63))).toThrow(/commentAllowed: 64/)
    expect(() => requireMintComment(payInfo(undefined))).toThrow(
      /commentAllowed: 64/
    )
  })
})

describe('LUD-25 mint fee arithmetic at the edges', () => {
  // the fee is SERVICE's to choose, so both of these are reachable on
  // purpose by a mint that wants them to be
  it('grosses up minimally even at a fee just under 100%', () => {
    const fee = {baseFeeMsat: 3000, feePpm: 999_999}
    const gross = grossUpForMintFee(1000, fee)
    expect(applyMintFee(gross, fee)).toBe(1000)
    expect(applyMintFee(gross - 1, fee)).toBeLessThan(1000)
  })

  it('credits the exact msat amount', () => {
    const fee = {baseFeeMsat: 5000, feePpm: 1000}
    // 56000 - 5000 - 56
    expect(applyMintFee(56000, fee)).toBe(50944)
  })

  it('is minimal across a sweep of hostile fees, not just near ones', () => {
    for (const feePpm of [1, 999, 500_000, 990_000, 999_000, 999_999]) {
      for (const baseFeeMsat of [0, 1, 3, 1000]) {
        const fee = {baseFeeMsat, feePpm}
        for (const net of [1, 2, 999, 21_000, 1_000_000]) {
          const gross = grossUpForMintFee(net, fee)
          expect(applyMintFee(gross, fee)).toBeGreaterThanOrEqual(net)
          expect(applyMintFee(gross - 1, fee)).toBeLessThan(net)
        }
      }
    }
  })

  it('takes no fee off a zero amount, and grosses zero up to zero', () => {
    const fee = {baseFeeMsat: 1000, feePpm: 2000}
    expect(applyMintFee(0, fee)).toBe(0)
    expect(grossUpForMintFee(0, fee)).toBe(0)
  })

  it('keeps the proportional cut exact past 2^53', () => {
    // gross * ppm leaves the safe-integer range around 100 BTC at a
    // realistic ppm, and a rounded product floors to the wrong msat.
    // BigInt is the oracle - it does the same arithmetic without losing
    // anything
    const exact = (gross: bigint, base: bigint, ppm: bigint): bigint => {
      const net = gross - base - (gross * ppm) / 1_000_000n
      return net < 0n ? 0n : net
    }
    const amounts = [
      9_990_000_000_000, // ~99.9 BTC
      12_345_678_901_234,
      100_000_000_000_000, // 1000 BTC
      2_100_000_000_000_000 // the whole supply, in msat
    ]
    for (const gross of amounts) {
      for (const feePpm of [1, 999, 100_000, 999_999]) {
        const fee = {baseFeeMsat: 0, feePpm}
        expect(applyMintFee(gross, fee)).toBe(
          Number(exact(BigInt(gross), 0n, BigInt(feePpm)))
        )
      }
    }
  })

  it('grosses up minimally at those amounts too', () => {
    const fee = {baseFeeMsat: 1000, feePpm: 100_000}
    for (const net of [9_990_000_000_000, 100_000_000_000_000]) {
      const gross = grossUpForMintFee(net, fee)
      expect(applyMintFee(gross, fee)).toBe(net)
      expect(applyMintFee(gross - 1, fee)).toBeLessThan(net)
    }
  })
})
