// Drives this kit's own exported functions against lnurlcash-conformance's
// mock mint - the reference SERVICE the grader checks real mints against,
// a real HTTP server - so the kit is held to the same wire as every mint,
// not to a stub written alongside it. Pinned to an exact conformance
// version in package.json; bump it with each luds round.
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {schnorr} from '@noble/curves/secp256k1.js'
import {bytesToHex} from '@noble/hashes/utils.js'
import {createMockMint, type MockMint} from 'lnurlcash-conformance/mock-mint'
import {fetchPayRequest, requestInvoice} from './mintRequest'
import {
  fetchMeltState,
  fetchNoteInfo,
  fetchNoteInfoByPubkey,
  isEmptyNote,
  meltNote,
  swapNotesWithHash
} from './request'
import {
  cp1FromCk1,
  signNoteOwnership,
  verifyNoteSignatureForKey
} from './signature'
import {decodeCp1, encodeCk1} from './recoverableNotes'
import {decodeBolt11PaymentHash} from './bolt11'
import {NoteSpentError, NoteUnknownError, PendingNoteError} from './errors'
import {checkCx1, registerUsername, unregisterUsername} from './addresses'
import {isRegisteredAddress, sendNoteInternally} from './internalTransfer'
import {HDKey} from '@scure/bip32'

let mint: MockMint
const FEES = {baseFeeMsat: 1000, feePpm: 2000}

beforeAll(async () => {
  mint = await createMockMint({baseFeeMsat: 1000, feePpm: 2000})
})
afterAll(() => mint.close())

// a fresh key-path note at the mock: its ck1 (signed for the host the mock
// is reached at) and its cp1
const freshNote = () => {
  const {pubkeyXOnly, signature} = signNoteOwnership(
    schnorr.utils.randomSecretKey(),
    mint.url
  )
  const ck1 = encodeCk1(pubkeyXOnly, signature)
  return {ck1, cp1: cp1FromCk1(ck1)!}
}
const keyOf = (cp1: string) => bytesToHex(decodeCp1(cp1)!)
const noteUrl = (ck1: string) => `${mint.url}/w?k1=${ck1}`

describe('against lnurlcash-conformance 0.19.0', () => {
  it('reads the mint payRequest and its lnurlcash object', async () => {
    const info = await fetchPayRequest(`${mint.url}/.well-known/lnurlp/mint`)
    expect(info.isMint).toBe(true)
    expect(info.withdrawLink).toBe(`${mint.url}/w`)
    expect(info.mintPubkey).toBe(mint.state.pubkey)
    expect(info.mintFee).toEqual(FEES)
  })

  it('mints at the quoted credit, certified at the domain', async () => {
    const info = await fetchPayRequest(`${mint.url}/.well-known/lnurlp/mint`)
    const note = freshNote()
    const invoice = await requestInvoice(info, 100_000, note.cp1)
    expect(invoice.creditMsat).toBe(98_800)
    // a retry gets the same open invoice; the note is pending until paid
    expect((await requestInvoice(info, 100_000, note.cp1)).pr).toBe(invoice.pr)
    expect(
      isEmptyNote(await fetchNoteInfoByPubkey(info.withdrawLink!, note.cp1))
    ).toBe(true)

    mint.state.settle(decodeBolt11PaymentHash(invoice.pr)!)
    const held = await fetchNoteInfo(noteUrl(note.ck1))
    expect(held.maxWithdrawable).toBe(98_800)
    expect(held.minWithdrawable).toBe(98_000)
    expect(
      verifyNoteSignatureForKey(
        keyOf(note.cp1),
        mint.url,
        held.maxWithdrawable,
        held.c!,
        held.mintPubkey
      )
    ).not.toBeNull()

    // the same key again is used: a fresh key, not this one
    await expect(requestInvoice(info, 100_000, note.cp1)).rejects.toThrow(
      /already in use/
    )
  })

  it('splits, merges and rotates by POST swaps, free and msat-exact', async () => {
    const source = freshNote()
    mint.state.creditNote(source.ck1, 10_000_000)
    const [a, b, c] = [freshNote(), freshNote(), freshNote()]
    const split = await swapNotesWithHash(
      `${mint.url}/w/cb`,
      [source.ck1],
      [a.cp1, b.cp1, c.cp1],
      [3_000_500, 2_000_000]
    )
    expect(split.signatures).toHaveLength(3)
    const values = await Promise.all(
      [a, b, c].map(
        async n => (await fetchNoteInfo(noteUrl(n.ck1))).maxWithdrawable
      )
    )
    expect(values).toEqual([3_000_500, 2_000_000, 4_999_500])

    // the burned source answers worth 0 at a lookup and is refused as spent
    expect(isEmptyNote(await fetchNoteInfo(noteUrl(source.ck1)))).toBe(true)
    await expect(
      swapNotesWithHash(`${mint.url}/w/cb`, [source.ck1], [freshNote().cp1])
    ).rejects.toBeInstanceOf(NoteSpentError)

    const merged = freshNote()
    await swapNotesWithHash(
      `${mint.url}/w/cb`,
      [a.ck1, b.ck1, c.ck1],
      [merged.cp1]
    )
    expect((await fetchNoteInfo(noteUrl(merged.ck1))).maxWithdrawable).toBe(
      10_000_000
    )
  })

  it('refuses a last output under 1000 msat', async () => {
    const source = freshNote()
    mint.state.creditNote(source.ck1, 5_000)
    await expect(
      swapNotesWithHash(
        `${mint.url}/w/cb`,
        [source.ck1],
        [freshNote().cp1, freshNote().cp1],
        [4_500]
      )
    ).rejects.toThrow(/insufficient value/)
  })

  it('answers an unknown note exactly', async () => {
    await expect(
      fetchNoteInfo(noteUrl(freshNote().ck1))
    ).rejects.toBeInstanceOf(NoteUnknownError)
  })

  it('melts by GET and follows the verify to settled or failed', async () => {
    // a mock whose melts stay in flight until the test settles or fails them
    const held = await createMockMint({meltNeverSettles: true})
    try {
      const signFor = () => {
        const {pubkeyXOnly, signature} = signNoteOwnership(
          schnorr.utils.randomSecretKey(),
          held.url
        )
        return encodeCk1(pubkeyXOnly, signature)
      }
      const note = signFor()
      held.state.creditNote(note, 21_500)
      // an invoice for the value's whole sats is within the melt bounds
      const info = await fetchPayRequest(`${mint.url}/.well-known/lnurlp/mint`)
      const {pr} = await requestInvoice(info, 21_000, freshNote().cp1)
      const cb = `${held.url}/w/cb`
      const melt = await meltNote(cb, note, pr)
      expect(melt.verify).toBeDefined()
      expect(await fetchMeltState(melt.verify!)).toEqual({state: 'inFlight'})
      await expect(
        swapNotesWithHash(cb, [note], [cp1FromCk1(signFor())!])
      ).rejects.toBeInstanceOf(PendingNoteError)

      held.state.failMelt(note)
      expect((await fetchMeltState(melt.verify!)).state).toBe('failed')
      expect(
        (await fetchNoteInfo(`${held.url}/w?k1=${note}`)).maxWithdrawable
      ).toBe(21_500)

      const again = await meltNote(cb, note, pr)
      held.state.settleMelt(note)
      expect((await fetchMeltState(again.verify!)).state).toBe('settled')
    } finally {
      await held.close()
    }
  })

  it('registers an address, finds it by cx1, and pays it internally (LUD-26)', async () => {
    const share = HDKey.fromMasterSeed(
      crypto.getRandomValues(new Uint8Array(32))
    ).derive("m/0'/2/0'")
    const cx1 = {chainCode: share.chainCode!, pubkey: share.publicKey!}
    await expect(checkCx1(mint.url, cx1)).resolves.toEqual({state: 'unknown'})
    const {pr} = await registerUsername(
      mint.url,
      'carol',
      cx1,
      share.privateKey!
    )
    if (pr) mint.state.settle(decodeBolt11PaymentHash(pr)!)
    await expect(checkCx1(mint.url, cx1)).resolves.toEqual({
      state: 'registered',
      username: 'carol'
    })

    const payee = await fetchPayRequest(`${mint.url}/.well-known/lnurlp/carol`)
    expect(isRegisteredAddress(payee)).toBe(true)
    const note = freshNote()
    mint.state.creditNote(note.ck1, 7_500)
    await sendNoteInternally(payee, `${mint.url}/w/cb`, note.ck1, 7_500)
    expect(isEmptyNote(await fetchNoteInfo(noteUrl(note.ck1)))).toBe(true)

    await unregisterUsername(mint.url, 'carol', share.privateKey!)
    await expect(checkCx1(mint.url, cx1)).resolves.toEqual({state: 'used'})
  })
})
