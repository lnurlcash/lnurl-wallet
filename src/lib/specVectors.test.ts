// Runs the published LUD-25 and LUD-26 test vectors (vectors/*-vectors.json,
// copied verbatim from lnurl/luds - refresh them from there, never by hand)
// against this package's own exported functions, never a re-implementation
// of the math: this file can only pass if the kit produces the exact bytes
// the spec publishes. If either drifts (a spec edit, a code change), this is
// where that shows up first.
import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {HDKey} from '@scure/bip32'
import {secp256k1, schnorr} from '@noble/curves/secp256k1.js'
import {sha256} from '@noble/hashes/sha2.js'
import {bytesToHex, hexToBytes, utf8ToBytes} from '@noble/hashes/utils.js'
import {
  CASH_ROOT_PURPOSE,
  lud05PathSuffix,
  deriveServiceRoot,
  deriveNoteKey,
  deriveShareNode,
  shareCx1,
  type NotePath
} from './branchDerivation'
import {
  decodeCx1,
  deriveNotePubkey,
  encodeCp1,
  encodeCk1,
  encodeCx1,
  encodeCs1WithAmount,
  decodeCs1WithAmount,
  encodeCw1,
  decodeCw1,
  decodeCp1,
  outputKeyOfCw1
} from './recoverableNotes'
import {
  signNoteOwnership,
  signAddressProof,
  recoverNoteOwnershipPubkey,
  noteCertificateSignedAt,
  noteSignatureMessageForKey,
  verifyNoteSignature,
  verifyNoteSignatureForKey,
  verifyNoteSignatureHash
} from './signature'
import {bearerNote, keyPathSighash, noteRef, spendDomainOf} from './spend'
import {
  applyMintFee,
  grossUpForMintFee,
  meltBoundsOf,
  meltPaidMsat,
  mintCreditOrNull,
  readFees,
  swapOutputValues
} from './fees'
import {isEmptyNote, lnurlcashOf, parseMeltVerify} from './request'
import {isRegisteredAddress} from './internalTransfer'
import {isValidUsername} from './addresses'
import {
  NoteSpentError,
  NoteUnknownError,
  PendingNoteError,
  ServiceError,
  classifyNoteError
} from './errors'
import {isAllowedServiceUrl} from './urls'

type Hex = string
type Note = {i: number; path: string; sk: Hex; pk: Hex; Q: Hex; cp1: string}
type Share = {
  share: number
  path: string
  p: Hex
  P: Hex
  chaincode: Hex
  cx1: string
  descriptor: string
  notes: Note[]
}
type Account = {
  account: number
  wallet: {path: string; descriptor: string; notes: Note[]}
  change: {path: string; descriptor: string; notes: Note[]}
  shareable: Share[]
}
type Derivation = {
  seed: Hex
  domain: string
  cashHashingKey: Hex
  d: number[]
  accounts: Account[]
}
type Proof = {tag: string; message: string; digest: Hex; sig: Hex}
type RefusedProof = Proof & {
  username: string
  domain: string
  cx1: string
  signed_message?: string
  signed_digest?: Hex
  error: boolean
}

const load = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`./vectors/${name}`, import.meta.url), 'utf8')
  )
const LUD25 = load('25-vectors.json')
const LUD26 = load('26-vectors.json') as {
  derivation: Derivation[]
  key_path_spend: Record<string, Hex>
  registration: {
    username: string
    domain: string
    cx1: string
    new_cx1: string
    register: Proof
    update: {sig: Proof; newsig: Proof}
    unregister: Proof
    refused_username: RefusedProof
    refused_sig: RefusedProof
  }
  transcripts: {description: string; steps: Step[]}
}

const checkNote = (serviceRoot: HDKey, path: NotePath, note: Note) => {
  const key = deriveNoteKey(serviceRoot, path)
  expect(bytesToHex(key.secretKey)).toBe(note.sk)
  expect(bytesToHex(key.pubkey)).toBe(note.pk)
  expect(bytesToHex(key.outputKey)).toBe(note.Q)
  expect(encodeCp1(key.outputKey)).toBe(note.cp1)
}

const cashRootOf = (v: Derivation) =>
  HDKey.fromMasterSeed(hexToBytes(v.seed)).deriveChild(CASH_ROOT_PURPOSE)
const serviceRootOf = (v: Derivation) =>
  deriveServiceRoot(cashRootOf(v), v.domain)

describe.each(LUD26.derivation.map(v => [v.domain, v] as const))(
  'LUD-26 derivation at %s',
  (_domain, v) => {
    it("cashHashingKey (m/139'/0) and d1..d4", () => {
      const hashing = cashRootOf(v).deriveChild(0)
      expect(bytesToHex(hashing.privateKey!)).toBe(v.cashHashingKey)
      expect(lud05PathSuffix(hashing.privateKey!, v.domain)).toEqual(v.d)
    })

    it('S is the same node for any URL of the domain, port or not', () => {
      expect(
        bytesToHex(
          deriveServiceRoot(cashRootOf(v), `https://${v.domain}:8443/w`)
            .publicKey!
        )
      ).toBe(bytesToHex(serviceRootOf(v).publicKey!))
    })

    it("wallet and change notes, S/a'/0/i and S/a'/1/i", () => {
      const S = serviceRootOf(v)
      for (const a of v.accounts) {
        for (const note of a.wallet.notes) {
          checkNote(
            S,
            {chain: 'wallet', account: a.account, index: note.i},
            note
          )
        }
        for (const note of a.change.notes) {
          checkNote(
            S,
            {chain: 'change', account: a.account, index: note.i},
            note
          )
        }
      }
    })

    it("shares S/a'/2/n': p, P, chain code and cx1", () => {
      const S = serviceRootOf(v)
      for (const a of v.accounts) {
        for (const share of a.shareable) {
          const node = deriveShareNode(S, a.account, share.share)
          expect(bytesToHex(node.privateKey!)).toBe(share.p)
          expect(bytesToHex(node.publicKey!)).toBe(share.P)
          expect(bytesToHex(node.chainCode!)).toBe(share.chaincode)
          expect(encodeCx1(shareCx1(node))).toBe(share.cx1)
        }
      }
    })

    it("share notes S/a'/2/n'/i - privately, and publicly from the cx1 alone", () => {
      const S = serviceRootOf(v)
      for (const a of v.accounts) {
        for (const share of a.shareable) {
          const cx1 = decodeCx1(share.cx1)!
          for (const note of share.notes) {
            checkNote(
              S,
              {
                chain: 'share',
                account: a.account,
                share: share.share,
                index: note.i
              },
              note
            )
            expect(bytesToHex(deriveNotePubkey(cx1, note.i))).toBe(note.Q)
          }
        }
      }
    })
  }
)

describe('LUD-26 key_path_spend (odd-y wallet note)', () => {
  const v = LUD26.key_path_spend

  it('signs with the negated key and gives the published ck1', () => {
    const S = serviceRootOf(LUD26.derivation[0]!)
    const key = deriveNoteKey(S, {chain: 'wallet', account: 0, index: 0})
    expect(bytesToHex(key.secretKey)).toBe(v.sk)
    expect(bytesToHex(keyPathSighash(key.outputKey, v.domain!))).toBe(v.sighash)
    const {pubkeyXOnly, signature} = signNoteOwnership(key.secretKey, v.domain!)
    expect(bytesToHex(pubkeyXOnly)).toBe(v.Q)
    expect(bytesToHex(signature)).toBe(v.sig)
    expect(encodeCk1(pubkeyXOnly, signature)).toBe(v.ck1)
    expect(recoverNoteOwnershipPubkey(v.ck1!, v.domain!)).not.toBeNull()
    expect(recoverNoteOwnershipPubkey(v.ck1!, 'other.example')).toBeNull()
  })
})

describe('LUD-26 registration proofs', () => {
  const r = LUD26.registration
  const shares = () => {
    const S = serviceRootOf(LUD26.derivation[1]!)
    return [deriveShareNode(S, 0, 0), deriveShareNode(S, 0, 1)] as const
  }

  const check = (proof: Proof, sig: Uint8Array, signer: HDKey) => {
    expect(
      bytesToHex(
        schnorr.utils.taggedHash(proof.tag, utf8ToBytes(proof.message))
      )
    ).toBe(proof.digest)
    expect(bytesToHex(sig)).toBe(proof.sig)
    expect(
      schnorr.verify(sig, hexToBytes(proof.digest), signer.publicKey!.slice(1))
    ).toBe(true)
  }

  it('the cx1s are account 0 shares 0 and 1', () => {
    const [share0, share1] = shares()
    expect(encodeCx1(shareCx1(share0))).toBe(r.cx1)
    expect(encodeCx1(shareCx1(share1))).toBe(r.new_cx1)
  })

  it('register, signed by the share key', () => {
    const [share0] = shares()
    const sig = signAddressProof(
      share0.privateKey!,
      'register',
      r.domain,
      r.username,
      r.cx1
    )
    check(r.register, sig, share0)
  })

  it('update: sig by the key on file, newsig by the new key over register', () => {
    const [share0, share1] = shares()
    const sig = signAddressProof(
      share0.privateKey!,
      'update',
      r.domain,
      r.username,
      r.new_cx1
    )
    check(r.update.sig, sig, share0)
    const newsig = signAddressProof(
      share1.privateKey!,
      'register',
      r.domain,
      r.username,
      r.new_cx1
    )
    check(r.update.newsig, newsig, share1)
  })

  it('unregister, signed by the key now on file', () => {
    const [, share1] = shares()
    const sig = signAddressProof(
      share1.privateKey!,
      'unregister',
      r.domain,
      r.username
    )
    check(r.unregister, sig, share1)
  })

  it('refuses eve+label locally: a username is a-z0-9-_. only', () => {
    expect(r.refused_username.error).toBe(true)
    expect(isValidUsername(r.refused_username.username)).toBe(false)
    expect(isValidUsername('alice')).toBe(true)
    expect(isValidUsername('mint')).toBe(false)
    expect(isValidUsername('_')).toBe(false)
  })

  it("a proof over another domain does not verify at this one's digest", () => {
    const v = r.refused_sig
    const S = serviceRootOf(LUD26.derivation[0]!)
    const share = deriveShareNode(S, 0, 1)
    expect(encodeCx1(shareCx1(share))).toBe(v.cx1)
    const sig = signAddressProof(
      share.privateKey!,
      'register',
      r.domain,
      v.username,
      v.cx1
    )
    expect(bytesToHex(sig)).toBe(v.sig)
    expect(
      bytesToHex(
        schnorr.utils.taggedHash(v.tag, utf8ToBytes(v.signed_message!))
      )
    ).toBe(v.signed_digest)
    const xP = share.publicKey!.slice(1)
    expect(schnorr.verify(sig, hexToBytes(v.signed_digest!), xP)).toBe(true)
    expect(schnorr.verify(sig, hexToBytes(v.digest), xP)).toBe(false)
  })
})

describe('LUD-25 key_path_spend', () => {
  const v = LUD25.key_path_spend

  it('signs the canonical spend transaction sighash for its domain (all-zero aux_rand)', () => {
    expect(bytesToHex(keyPathSighash(hexToBytes(v.Q), v.domain))).toBe(
      v.sighash
    )
    const {pubkeyXOnly, signature} = signNoteOwnership(
      hexToBytes(v.sk),
      v.domain
    )
    expect(bytesToHex(pubkeyXOnly)).toBe(v.Q)
    expect(encodeCp1(pubkeyXOnly)).toBe(v.cp1)
    expect(bytesToHex(signature)).toBe(v.sig)
    expect(encodeCk1(pubkeyXOnly, signature)).toBe(v.ck1)
    expect(recoverNoteOwnershipPubkey(v.ck1, v.domain)).not.toBeNull()
    expect(recoverNoteOwnershipPubkey(v.ck1, 'cash.example.com')).toBeNull()
  })
})

type CertCase = {
  amount_msat: number
  t: number
  message: string
  digest: Hex
  signature: Hex
  cs1: string
}

describe('LUD-25 certificates', () => {
  const v = LUD25.certificates

  it('mintPubkey is the SERVICE key', () => {
    expect(
      bytesToHex(secp256k1.getPublicKey(hexToBytes(v.service_sk), true))
    ).toBe(v.mintPubkey)
  })

  it.each((v.cases as CertCase[]).map(c => [c.amount_msat, c] as const))(
    'amount_msat = %i: message, digest, signature and cs1',
    (_amount, c) => {
      const {amount_msat, t, message, digest, signature, cs1} = c
      expect(message).toBe(`LNURLcash:${v.domain}:${amount_msat}:${v.Q}:${t}`)
      expect(noteSignatureMessageForKey(v.Q, v.domain, amount_msat, t)).toBe(
        message
      )
      expect(
        bytesToHex(
          sha256(sha256(utf8ToBytes(`Lightning Signed Message:${message}`)))
        )
      ).toBe(digest)
      expect(encodeCs1WithAmount(amount_msat, hexToBytes(signature), t)).toBe(
        cs1
      )
      expect(bytesToHex(decodeCs1WithAmount(cs1)!.signature)).toBe(signature)
      expect(decodeCs1WithAmount(cs1)!.t).toBe(t)
      const verify = (domain: string, amount: number, sig: string) =>
        verifyNoteSignatureForKey(v.Q, domain, amount, sig, v.mintPubkey)
      expect(verify(v.domain, amount_msat, cs1)).toBe(t)
      // the message binds the domain, the amount, Q and t, and only a cs1
      // is a certificate
      expect(verify('other.example', amount_msat, cs1)).toBe(null)
      expect(verify(v.domain, amount_msat + 1, cs1)).toBe(null)
      expect(verify(v.domain, amount_msat, signature)).toBe(null)
      expect(
        verify(
          v.domain,
          amount_msat,
          encodeCs1WithAmount(amount_msat, hexToBytes(signature), t + 1)
        )
      ).toBe(null)
    }
  )
})

describe('LUD-25 bearer_note', () => {
  const v = LUD25.bearer_note

  it('the full cw1 is the spend its preimage short form stands for', () => {
    expect(bytesToHex(sha256(hexToBytes(v.preimage)))).toBe(v.h)
    const {outputKey, controlBlock, leaf} = bearerNote(hexToBytes(v.h))
    expect(bytesToHex(leaf)).toBe(v.leaf)
    expect(bytesToHex(controlBlock)).toBe(v.control_block)
    expect(bytesToHex(outputKey)).toBe(v.Q)
    expect(encodeCp1(outputKey)).toBe(v.cp1)
    expect(
      encodeCw1({
        locktime: 0,
        sequence: 0xffffffff,
        script: leaf,
        controlBlock,
        witness: [hexToBytes(v.preimage)]
      })
    ).toBe(v.cw1)
    expect(outputKeyOfCw1(v.cw1)).toBe(v.Q)
  })

  it("the mint's cs1 over Q verifies from either form of the spend, at its domain only", () => {
    const {amount_msat, cs1} = v.certificate
    const {mintPubkey, domain} = LUD25.certificates
    expect(
      verifyNoteSignature(v.preimage, domain, amount_msat, cs1, mintPubkey)
    ).toBe(true)
    expect(
      verifyNoteSignature(v.cw1, domain, amount_msat, cs1, mintPubkey)
    ).toBe(true)
    expect(
      verifyNoteSignatureHash(v.h, domain, amount_msat, cs1, mintPubkey)
    ).toBe(LUD25.certificates.cases[0].t)
    expect(
      noteCertificateSignedAt(v.preimage, domain, amount_msat, cs1, mintPubkey)
    ).toBe(LUD25.certificates.cases[0].t)
    expect(
      verifyNoteSignature(v.preimage, domain, amount_msat + 1, cs1, mintPubkey)
    ).toBe(false)
    expect(
      verifyNoteSignature(
        v.preimage,
        'other.example',
        amount_msat,
        cs1,
        mintPubkey
      )
    ).toBe(false)
  })
})

describe('LUD-25 domains', () => {
  it.each(Object.entries(LUD25.domains.cases as Record<string, string>))(
    '%s is %s',
    (link, domain) => {
      expect(spendDomainOf(link)).toBe(domain)
    }
  )
})

type FeeMint = {
  amount_msat: number
  base_msat: number
  ppm: number
  credited_msat?: number
  error?: string
}
type FeeSwap = {
  values_in_msat: number[]
  amounts_msat: number[]
  values_out_msat?: number[]
  error?: string
}
type FeeMelt = {
  value_msat: number
  minWithdrawable: number
  maxWithdrawable: number
  pr_amount_msat: number | null
  paid_msat?: number
  kept_msat?: number
  error?: boolean
}

describe('LUD-25 fees', () => {
  it.each((LUD25.fees.mint as FeeMint[]).map(c => [c.amount_msat, c]))(
    'credits a mint of %i msat',
    (_amount, c) => {
      const fee = readFees({base_msat: c.base_msat, ppm: c.ppm})
      expect(fee).toEqual({baseFeeMsat: c.base_msat, feePpm: c.ppm})
      if (c.error) {
        expect(c.error).toBe('insufficient value')
        expect(mintCreditOrNull(c.amount_msat, fee)).toBeNull()
        return
      }
      expect(applyMintFee(c.amount_msat, fee)).toBe(c.credited_msat)
      expect(mintCreditOrNull(c.amount_msat, fee)).toBe(c.credited_msat)
      // and grossing the credit back up asks no more than the vector paid
      const gross = grossUpForMintFee(c.credited_msat!, fee)
      expect(applyMintFee(gross, fee)).toBe(c.credited_msat)
      expect(gross).toBeLessThanOrEqual(c.amount_msat)
    }
  )

  it.each((LUD25.fees.swap as FeeSwap[]).map(c => [c.values_in_msat, c]))(
    'swaps %j for free',
    (_in, c) => {
      const out = swapOutputValues(c.values_in_msat, c.amounts_msat)
      if (c.error) {
        expect(c.error).toBe('insufficient value')
        expect(out).toBeNull()
      } else {
        expect(out).toEqual(c.values_out_msat)
      }
    }
  )

  it.each((LUD25.fees.melt as FeeMelt[]).map(c => [c.value_msat, c]))(
    'melts a note of %i msat within its bounds',
    (_value, c) => {
      expect(meltBoundsOf(c.value_msat)).toEqual({
        minMsat: c.minWithdrawable,
        maxMsat: c.maxWithdrawable
      })
      const paid = meltPaidMsat(c.value_msat, c.pr_amount_msat)
      if (c.error) {
        expect(paid).toBeNull()
      } else {
        expect(paid).toBe(c.paid_msat)
        expect(c.value_msat - paid!).toBe(c.kept_msat)
      }
    }
  )

  it('reads no fee from a malformed fees object', () => {
    expect(readFees(undefined)).toBeNull()
    expect(readFees({base_msat: '1000', ppm: 0})).toBeNull()
    expect(readFees({base_msat: -1, ppm: 0})).toBeNull()
    expect(readFees({base_msat: 0, ppm: 1_000_000})).toBeNull()
  })
})

describe('LUD-25 timelock_note', () => {
  const v = LUD25.timelock_note

  it('each spend opens Q, its locktime the time it claims', () => {
    for (const spend of v.spends as {locktime: number; cw1: string}[]) {
      expect(outputKeyOfCw1(spend.cw1)).toBe(v.Q)
      expect(decodeCw1(spend.cw1)!.locktime).toBe(spend.locktime)
    }
  })
})

type Step =
  | {event: string}
  | {request: string; body?: string; response: Record<string, any>}

// a step's method, URL and form body, its placeholders filled
const PR = 'lnbc100u1placeholder'
const fillText = (text: string) =>
  text
    .replaceAll('<mint pr>', PR)
    .replaceAll('<fee pr>', PR)
    .replaceAll('<pay pr>', PR)
    .replaceAll('<pr>', PR)
    .replaceAll('<verify 2>', 'https://mint.example/v/y')
    .replaceAll('<verify>', 'https://mint.example/v/x')
    .replaceAll('<preimage>', '00'.repeat(32))
const parseStep = (step: {request: string; body?: string}) => {
  const [method, url] = fillText(step.request).split(' ') as [string, string]
  return {
    method,
    url: new URL(url),
    form: new URLSearchParams(step.body ? fillText(step.body) : '')
  }
}
const fillBody = (body: Record<string, any>) =>
  JSON.parse(fillText(JSON.stringify(body)))
// hex(Q) of a note reference: a cp1, or a bearer note's 64-hex h
const noteKeyOf = (ref: string): string => bytesToHex(decodeCp1(noteRef(ref))!)

const FIXED: Record<string, new (...args: any[]) => Error> = {
  'unknown note': NoteUnknownError,
  'already in use': NoteSpentError,
  pending: PendingNoteError
}

// what a wallet reads off a withdrawRequest step: a note, its certificate
// (none once pending or burned), and melt bounds
const checkWithdrawRequest = (
  body: {maxWithdrawable: number} & Record<string, any>,
  url: URL,
  mintPubkey: string,
  t: number
) => {
  expect(isAllowedServiceUrl(body.payLink)).toBe(true)
  const cash = lnurlcashOf(body)!
  expect(cash.mintPubkey).toBe(mintPubkey)
  expect(readFees(cash.fees)).not.toBeNull()
  if (isEmptyNote(body)) {
    expect(cash.c).toBeUndefined()
    return
  }
  expect(meltBoundsOf(body.maxWithdrawable).minMsat).toBe(body.minWithdrawable)
  const key = body.k1 ? null : noteKeyOf(url.searchParams.get('p')!)
  const signedAt = key
    ? verifyNoteSignatureForKey(
        key,
        url.toString(),
        body.maxWithdrawable,
        cash.c as string,
        mintPubkey
      )
    : noteCertificateSignedAt(
        body.k1,
        url.toString(),
        body.maxWithdrawable,
        cash.c as string,
        mintPubkey
      )
  expect(signedAt).toBe(t)
}

describe('LUD-25 transcripts', () => {
  const steps = LUD25.transcripts.steps as Step[]
  const {mintPubkey} = LUD25.certificates
  const t = LUD25.certificates.cases[0].t

  it('every answer a wallet reads means what the transcript says', () => {
    let melts = 0
    let swaps = 0
    for (const step of steps) {
      if (!('request' in step)) continue
      const {method, url, form} = parseStep(step)
      const body = fillBody(step.response)
      if (body.status === 'ERROR') {
        if (body.reason === '<reason>') continue // any reason: free text
        const want = FIXED[body.reason as string]
        expect(want, body.reason).toBeDefined()
        expect(classifyNoteError(new ServiceError(body.reason))).toBeInstanceOf(
          want!
        )
        continue
      }
      if (body.tag === 'payRequest') {
        const cash = lnurlcashOf(body)!
        expect(body.commentAllowed).toBeGreaterThanOrEqual(64)
        expect(isAllowedServiceUrl(cash.withdrawLink as string)).toBe(true)
        continue
      }
      if (url.pathname.startsWith('/v/')) {
        const state = parseMeltVerify(body)
        expect(['inFlight', 'settled']).toContain(state.state)
        continue
      }
      if (typeof body.pr === 'string') {
        // a mint invoice quotes its credit, at least what the fees give
        const fee = readFees({base_msat: 1000, ppm: 0})
        const amount = Number(url.searchParams.get('amount'))
        expect(body.lnurlcash.credit).toBeGreaterThanOrEqual(
          applyMintFee(amount, fee)
        )
        continue
      }
      if (body.tag === 'withdrawRequest') {
        checkWithdrawRequest(body, url, mintPubkey, t)
        continue
      }
      if (method === 'GET' && url.searchParams.has('pr')) {
        // a melt is a GET; its OK carries its verify, the same on a retry
        expect(body.verify).toMatch(/^https:\/\/mint\.example\/v\//)
        melts++
        continue
      }
      // a swap: a POST, one certificate per p, in order
      expect(method).toBe('POST')
      const outputs = form.getAll('p')
      expect(body.c).toHaveLength(outputs.length)
      const amounts = form.getAll('amount').map(Number)
      expect(amounts).toHaveLength(outputs.length - 1)
      outputs.forEach((output, i) => {
        const cs1 = decodeCs1WithAmount(body.c[i])!
        if (i < amounts.length) expect(cs1.amountMsat).toBe(amounts[i])
        expect(
          verifyNoteSignatureForKey(
            noteKeyOf(output),
            url.toString(),
            cs1.amountMsat,
            body.c[i],
            mintPubkey
          )
        ).toBe(t)
      })
      swaps++
    }
    expect(melts).toBe(3)
    expect(swaps).toBeGreaterThanOrEqual(4)
  })

  it("reads a restored note's verify as failed", () => {
    expect(parseMeltVerify({status: 'ERROR', reason: 'Not found'})).toEqual({
      state: 'failed'
    })
    expect(() =>
      parseMeltVerify({status: 'ERROR', reason: 'rate limited'})
    ).toThrow(ServiceError)
  })
})

describe('LUD-26 transcripts', () => {
  const steps = LUD26.transcripts.steps
  const {mintPubkey} = LUD25.certificates
  const t = LUD25.certificates.cases[0].t
  const r = LUD26.registration

  it('the proofs sent are the ones this kit signs', () => {
    const S = serviceRootOf(LUD26.derivation[1]!)
    const [share0, share1] = [
      deriveShareNode(S, 0, 0),
      deriveShareNode(S, 0, 1)
    ]
    const sign = (
      key: HDKey,
      ...args: Parameters<typeof signAddressProof> extends [any, ...infer R]
        ? R
        : never
    ) => bytesToHex(signAddressProof(key.privateKey!, ...args))
    for (const step of steps) {
      if (!('request' in step)) continue
      const {method, url, form} = parseStep(step)
      const username = url.pathname.split('/').pop()!
      if (method === 'POST' && form.has('cx1')) {
        const share = form.get('cx1') === r.cx1 ? share0 : share1
        expect(form.get('sig')).toBe(
          sign(share, 'register', url.toString(), username, form.get('cx1')!)
        )
      }
      if (method === 'PUT') {
        expect(form.get('sig')).toBe(
          sign(share0, 'update', url.toString(), username, form.get('cx1')!)
        )
        expect(form.get('newsig')).toBe(
          sign(share1, 'register', url.toString(), username, form.get('cx1')!)
        )
      }
      if (method === 'DELETE') {
        expect(form.get('sig')).toBe(
          sign(share1, 'unregister', url.toString(), username)
        )
      }
    }
  })

  it('every answer a wallet reads means what the transcript says', () => {
    for (const step of steps) {
      if (!('request' in step)) continue
      const {method, url, form} = parseStep(step)
      const body = fillBody(step.response)
      if (body.tag === 'payRequest') {
        // the mint's payRequest takes a comment; alice's address does not,
        // so it is an internal transfer's target
        const info = {
          withdrawLink: lnurlcashOf(body)!.withdrawLink as string,
          commentAllowed: body.commentAllowed
        }
        expect(isRegisteredAddress(info)).toBe(!url.pathname.endsWith('/mint'))
        continue
      }
      if (body.tag === 'withdrawRequest') {
        checkWithdrawRequest(body, url, mintPubkey, t)
        continue
      }
      if (method === 'POST' && form.has('k1')) {
        // an internal transfer: a POST of the note's value and its spend
        expect(form.get('amount')).toBe('5000000')
        expect(body.status).toBe('OK')
      }
    }
  })
})

// BIP-380's descriptor checksum, to check the informational descriptors
const INPUT_CHARSET =
  '0123456789()[],\'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#"\\ '
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GENERATOR = [
  0xf5dee51989n,
  0xa9fdca3312n,
  0x1bab10e32dn,
  0x3706b1677an,
  0x644d626ffdn
]
const polymod = (c: bigint, value: number): bigint => {
  const c0 = c >> 35n
  c = ((c & 0x7ffffffffn) << 5n) ^ BigInt(value)
  GENERATOR.forEach((g, i) => {
    if ((c0 >> BigInt(i)) & 1n) c ^= g
  })
  return c
}
const descriptorChecksum = (descriptor: string): string => {
  let c = 1n
  let cls = 0
  let count = 0
  for (const ch of descriptor) {
    const pos = INPUT_CHARSET.indexOf(ch)
    if (pos < 0) throw new Error(`not a descriptor character: ${ch}`)
    c = polymod(c, pos & 31)
    cls = cls * 3 + (pos >> 5)
    if (++count === 3) {
      c = polymod(c, cls)
      cls = 0
      count = 0
    }
  }
  if (count > 0) c = polymod(c, cls)
  for (let j = 0; j < 8; j++) c = polymod(c, 0)
  c ^= 1n
  let out = ''
  for (let j = 0; j < 8; j++) {
    out += CHECKSUM_CHARSET[Number((c >> BigInt(5 * (7 - j))) & 31n)]
  }
  return out
}

describe('LUD-26 descriptors', () => {
  const withChecksum = (body: string) => `${body}#${descriptorChecksum(body)}`
  // m/139'/d1/../a'/c/i as BIP-380 writes it below the master key: an index
  // of 2^31 or more is hardened
  const pathOf = (path: string) =>
    path
      .replace(/^m\//, '')
      .replace(/\/i$/, '')
      .split('/')
      .map(part => {
        const hardened = part.endsWith("'")
        const n = Number(part.replace("'", ''))
        return hardened || n >= 2 ** 31
          ? `${hardened ? n : n - 2 ** 31}h`
          : `${n}`
      })
      .join('/')

  it.each(LUD26.derivation.map(v => [v.domain, v] as const))(
    'at %s: rawtr of the master xprv for each chain, of the share xpub for each share',
    (_domain, v) => {
      const master = HDKey.fromMasterSeed(hexToBytes(v.seed))
      for (const a of v.accounts) {
        for (const chain of [a.wallet, a.change]) {
          expect(chain.descriptor).toBe(
            withChecksum(
              `rawtr(${master.privateExtendedKey}/${pathOf(chain.path)}/*)`
            )
          )
        }
        for (const share of a.shareable) {
          const xpub = new HDKey({
            publicKey: hexToBytes(share.P),
            chainCode: hexToBytes(share.chaincode)
          }).publicExtendedKey
          expect(share.descriptor).toBe(withChecksum(`rawtr(${xpub}/*)`))
        }
      }
    }
  )
})
