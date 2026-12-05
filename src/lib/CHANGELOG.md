# Changelog

## 0.22.0 - unreleased

Breaking. Follows LUD-25/26 as of lnurl/luds `b071263`, the same round as
`lnurlcash-core` 0.5.0 and `lnurlcash-conformance` 0.19.0 (it began at
`fd80cdd`, conformance 0.17.0; the second list below is what `67fbf61` and
`b071263` added). The kit shares the wallet's version, so this is the
release the next wallet tag publishes. Read
[MIGRATION-0.22.md](./MIGRATION-0.22.md) before upgrading.

As of luds `67fbf61` and `b071263` (conformance 0.18.0 - 0.19.0):

- **Breaking - one `lnurlcash` object.** `fetchPayRequest` and the note
  lookups read `withdrawLink`, `mintPubkey`, `fees` and `c` from the
  response's `lnurlcash` object, never the top level; a `withdrawRequest`
  without one is a plain LUD-03 voucher and is refused as a note.
  `PayRequestInfo` keeps the fields flat and gains `isMint` (lnurlcash and
  `commentAllowed >= 64`); `lnurlcashOf(body)` reads the object.
- **Breaking - swaps are one POST.** `swapNotesWithHash(callback, k1s,
outputs, amounts)` sends every `k1`, `p` and `amount` form-encoded in the
  body and returns one certificate per output, from `c` as an array.
  `rotateNoteWithHash`, `splitNoteWithHash` and `mergeNotesWithHash` (and
  everything on them) are swaps; `p1`, `p2` and `c2` are gone. A melt stays
  a GET. `requireMutationSignature(body, index)` takes the output's index.
  `lnurlFetch` takes a form as entries, keys repeating.
- **Breaking - fees only when value enters.** `MintFee` loses
  `addressFeeMsat`; `parseMintFee` is replaced by `readFees(lnurlcash.fees)`.
  `applyMintFee` credits whole msat, no rounding to sats, and a fee-free mint
  credits the gross. `requestInvoice` returns the quoted `creditMsat` and
  refuses a quote below what the fees give, or above the invoice. Swaps are
  free; a split amount is any positive whole msat. New `MIN_NOTE_MSAT`,
  `mintCreditOrNull`, `swapOutputValues`, `meltBoundsOf`, `meltPaidMsat`,
  `isFeeFree`, `proportionalFee`. A fee of 0,0 reads as no fee.
- **Melt bounds.** A note's `minWithdrawable` is its value rounded down to
  whole sats: a melt may pay any invoice from there to the value.
- **Breaking - tagged-hash address proofs.** `signAddressProof` signs
  `tagged_hash("LNURLcash/<action>", domain:username[:cx1])`; new
  `addressProofMessage`, `addressProofDigest`. Usernames are `a-z0-9-_.`
  only and not `mint` or `_` (`isValidUsername`, refused locally). New
  `checkCx1(server, cx1)` for LUD-26's `mint?cx1=` check. The address fee is
  no longer advertised: the registration's `pr` is the quote.
- **Breaking - internal transfers are a POST**, and `isRegisteredAddress`
  is a payRequest with `lnurlcash` that is no mint payRequest.
- A spend in a POST body never follows a redirect to another host either;
  `fetchJson` answers a 404 by its status whatever its body.
- `conformance.test.ts` drives the kit against `lnurlcash-conformance`
  0.19.0's mock mint (a dev dependency); the spec vectors replay both
  transcripts.

As of luds `fd80cdd` (conformance 0.17.0):

- **Breaking - timed certificates.** A `cs1` is 69 bytes, `r || s ||
recovery-id || u32 t`, over `LNURLcash:<domain>:<amount_msat>:<hex(Q)>:<t>`;
  a 65-byte one decodes as nothing. `encodeCs1WithAmount(amount, sig, t)`,
  `decodeCs1WithAmount` returns `t`. `verifyNoteSignatureForKey` and
  `verifyNoteSignatureHash` return the `t` they verified, or `null`;
  `noteCertificateSignedAt` replaces `noteCertificateKind`, and
  `CertifiedOver` and the domain-less legacy certificate are gone. New
  `noteSignatureMessageForKey` / `noteSignatureDigestForKey`.
- **Breaking - a gone note answers worth 0.** A burned note, or one with a
  melt in flight, answers the informational GET as a `withdrawRequest` worth
  0 with no certificate. `isEmptyNote(info)`; `settleNote` throws the new
  `NoteEmptyError` for one; `probeBurnedNote` reads it as `'gone'`;
  `scanForAddressNotes` counts it as a used index (`onSpent`), not a find;
  `payInternalTransfer` refuses to send one.
- **Breaking - `payLink` required.** `fetchNoteInfo` and its by-hash and
  by-pubkey variants refuse a `withdrawRequest` without an allowed LUD-19
  `payLink`; `WithdrawRequestInfo.payLink` is a string.
- **Breaking - `mintPubkey` required on a minting payRequest.**
  `fetchPayRequest` refuses one with a `withdrawLink` and `commentAllowed`
  but no valid `mintPubkey`. A registered Lightning Address's payRequest
  needs none.
- **Melt verify.** A melt's `OK` carries LUD-21 `verify` (`MeltResult.verify`,
  dropped if it is not a URL the kit would fetch). New `fetchMeltState(verify,
pr?)` and `parseMeltVerify(body)` read it as `MeltState`: `inFlight`,
  `settled` (with the preimage, checked against `pr` when given) or `failed`
  (LUD-21 `Not found`: the payment failed and the note is restored).
- **Exact reasons.** `classifyNoteError` matches LUD-25's `unknown note` and
  `already in use` first (`UNKNOWN_NOTE`, `ALREADY_IN_USE`), the older
  wordings after. `sendNoteInternally` classifies its refusals too.
- ~~Fees round down to whole satoshis; whole-sat splits~~ - superseded by
  `67fbf61` above: credits and swap amounts are whole msat.
  `grossUpForMintFee` accepts `null`; `withinMintFeeBand` is gone.
- **Domains.** `spendDomainOf`, and `serviceDomainOf` with it, is the host
  lowercased, in A-label form, without port, userinfo or trailing dot, for
  any scheme, a bech32 LNURL included. LUD-26 hashes the same string.
- **Redirects.** A request carrying a spend (`k1`) never follows a redirect
  to another host.
- `specVectors.test.ts` runs the new `domains`, `fees`, `timelock_note`,
  `transcripts` and LUD-26 descriptor vectors.

## 0.14.0 - unreleased

- `decodeBolt11ExpiresAt(pr)`: when an invoice stops being payable (unix
  seconds - its timestamp plus its `x` expiry, 3600 when absent), e.g. to
  show how long a LUD-26 address fee invoice holds its username.
- **Breaking - LUD-26 derivation (luds b62b8bf, a6c4652).** Seed-derived
  notes are plain BIP-32 below a SERVICE root `S = m/139'/d1/d2/d3/d4`, `S`
  now hashing the domain without its port: wallet notes `S/a'/0/i`, change
  notes `S/a'/1/i`, and per-address shares `S/a'/2/n'` whose notes
  `S/a'/2/n'/i` anyone holding the share's `cx1` derives by CKDpub. New in
  `branchDerivation.ts`: `serviceDomainOf`, `deriveServiceRoot`, `NotePath`,
  `notePathIndices`, `deriveNoteKey`, `deriveShareNode`, `shareCx1`,
  `legacyCx1Of`.
  - A `cx1` is `bech32m("cx", chainCode || P)` with `P` compressed (65
    bytes, 113 characters): `Cx1` is `{chainCode, pubkey}`,
    `encodeCx1(cx1)`, `decodeCx1` checks the point, `cx1PubkeyXOnly`.
  - `deriveNotePubkey(cx1, index)` is BIP-32 CKDpub and refuses a hardened
    index. `deriveNoteSecretKey` and `NOTE_PURPOSE_*` are gone.
  - The superseded tweak scheme stays, read-only, for sweeping: `LEGACY_NOTE_PURPOSE_*`,
    `LegacyCx1`, `encodeLegacyCx1`/`decodeLegacyCx1`,
    `legacyDeriveNotePubkey(cx1, purpose | null, index)` and
    `legacyDeriveNoteSecretKey` (`purpose` null is the pre-purpose variant).
- **Breaking:** a `cs1` certifies `LNURLcash:<domain>:<amount_msat>:<hex(Q)>`.
  `verifyNoteSignature`, `verifyNoteSignatureHash` and
  `verifyNoteSignatureForKey` take the mint's domain (any of its URLs) after
  the note; `validateBoundMintReceipt` takes it last. A certificate over the
  old domain-less message still verifies: `noteCertificateKind` says
  `'current'` or `'legacy'`. `decodeCs1WithAmount` refuses a recovery id
  above 3.
- **Breaking:** Lightning Address registration lives at
  `/.well-known/lnurlp/<username>`, form-encoded, each proof signed by a
  share's own key and binding its `cx1`: `registerUsername(server, username,
share, shareKey, npub?)` (returns `{pr}` when the SERVICE charges an
  address fee), new `updateUsername` (PUT: moves a name to a new share,
  signed by the key on file - for a pre-LUD-26 registration the old branch
  key) and `unregisterUsername(server, username, currentKey)`.
  `signAddressProof(key, 'register' | 'update' | 'unregister', domain,
username, cx1?)`.
- **Breaking:** `scanForAddressNotes(withdrawUrl, noteKeyAt, opts)` walks
  any chain by a function giving its note key at an index; `ScanPurpose` is
  gone.
- **Breaking - internal transfer.** `text/cpub` is gone, and with it
  `parseInternalTransferHint`, `InternalTransferHint` and
  `PayRequestInfo.internalTransfer`. A note goes to a Lightning Address at
  its own mint whole, as `?amount=<its value>&k1=<its spend>` on the
  address's payRequest callback: `isRegisteredAddress` (a `withdrawLink`
  and no `commentAllowed`), `canPayInternally`, `sendNoteInternally`
  and `payInternalTransfer(payee, withdrawLink, callback, k1s, amountMsat,
totalInputMsat)`, which splits or merges into a fresh note of the
  wallet's first when needed.
- `parseMintFee` finds `Mint fees: base,ppm[,address_fee]` anywhere in a
  `text/plain` entry; new `MintFee.addressFeeMsat`.
- `classifyNoteError` reads LUD-25's exact `already in use` (a burned note)
  as `NoteSpentError`.
- `lnurlFetch(url, method, form?)` and `Transport` can send a
  form-urlencoded body, dropped when a 301/302/303 turns the request into a
  GET.
- `specVectors.test.ts` runs the published `25-vectors.json` and
  `26-vectors.json` (copied into `vectors/`).

- `requestInvoice`/`requestInvoiceShort` take the payRequest itself as well
  as its callback, and then refuse an invoice whose description hash is not
  `sha256(metadata)` (LUD-06). One with a plain description still passes.
  New `decodeBolt11DescriptionHash` and `invoiceMatchesMetadata`.
- **Breaking:** the old `h`/`h2` field names are gone, and a bearer note's
  hex `h` goes on the wire as its hashlock note's `cp1<Q>` by default - as
  `comment` (`requestInvoice`), `p` (`fetchNoteInfoByHash`) and `p1`/`p2`
  (`rotateNoteWithHash`/`splitNoteWithHash`/`mergeNotesWithHash`). Each has a
  `…Short` variant sending LUD-25's 64-hex short form instead
  (`requestInvoiceShort`, `fetchNoteInfoByHashShort`,
  `rotateNoteWithHashShort`, `splitNoteWithHashShort`,
  `mergeNotesWithHashShort`). New `noteRef`/`shortNoteRef` convert a
  reference to either form.
- **Breaking:** LUD-25's unified note model - every note is a taproot
  output key `Q` (`cp1`), spent by a `ck1` (key path) or a `cw1` (script
  path), each checked as input 0 of the canonical spend transaction (see
  25.md). New `spend.ts`: `keyPathSighash`, `scriptPathSighash`,
  `spendSigMsg`, `spendPrevout`, `spendDomainOf`/`noteMintOf`, and the plain
  bearer note (`bearerNote`, `bearerNoteIdOfHash`,
  `bearerNoteIdOfPreimage` - NUMS internal key, one `OP_SHA256 <h>
OP_EQUAL` leaf, whose 64-hex short forms are the preimage as `k1` and `h`
  wherever a `cp1` goes).
- **Breaking:** `signNoteOwnership(secretKey, domain)` now signs the
  key-path sighash for the note's mint (its URL or host) instead of
  `sha256("LNURLcash")`, so a `ck1` is bound to one mint.
  `recoverNoteOwnershipPubkey(ck1, domain)` verifies against that sighash.
  New `ck1Pubkey(ck1)` decodes a `ck1`'s `Q` without verifying, for lookups
  and output disclosure (`cp1FromCk1` uses it).
- **Breaking:** removed `encodeCt1`/`decodeCt1`/`isCt1` - a note committing
  to script leaves is an ordinary `cp1`; `isPubkeyCommitment` is `isCp1`.
- `verifyNoteSignature`/`verifyNoteSignatureHash` check a bearer note's
  `cs1` against its `Q`. New `verifyNoteSignatureForKey` for a note known by
  its `Q`.
- **Breaking:** removed every deprecated compatibility path:
  - the pre-schnorr 65-byte `ck1` and a `ck1` signed over the old fixed
    `"LNURLcash"` message - `isLegacyCk1`, `CK1_LEGACY_LENGTH` and
    `NoteOwnershipPubkey.legacy` are gone; `decodeCk1` accepts 96 bytes only;
  - the fixed-HRP `cs1` without an amount (`encodeCs1`/`decodeCs1`/`isCs1`,
    `decodeAnyCs1`/`isAnyCs1`) and plain-hex signatures
    (`NOTE_SIGNATURE_PATTERN`) - a certificate is a `cs1<amount>` only, with
    its recovery id last;
  - certificates over a bearer note's `h` instead of its `Q`;
  - `fetchNoteInfo`'s retry with the raw `k1` for a mint that rejects `?p=`:
    every note is looked up by its `cp1<Q>`, derived from its spend.
  - The bound-mint receipt's `h` is normalized to the note's `Q` and its
    `sig` kept as a `cs1`.
- Add `minIndex` to `scanForAddressNotes`'s options: forces the forward
  walk to keep going through indices up to and including this one, even
  past what `gapLimit` consecutive unknowns would otherwise have stopped
  it at - the complementary guarantee to `checkBehind` at the other end.
  `lnurl-wallet`'s own `addressRecovery.ts` sets this to
  `serviceHint + gapLimit` on every scan, so a from-scratch walk is
  guaranteed to reach at least as far as SERVICE says it has handed out
  invoices, rather than stopping early on some unrelated dead stretch well
  short of it.
- Add `checkBehind` to `scanForAddressNotes`'s options: also re-checks up to
  `gapLimit` indices immediately below `startIndex` (down to 0) as a
  fixed-size safety net, before the ordinary forward walk - re-verifying
  the exact range `startIndex` claims is already covered, rather than only
  ever trusting it. Unlike the forward walk this never stops early on a
  run of unknowns (it's a bounded window, not an open-ended search).
  `lnurl-wallet`'s own `addressRecovery.ts`/`recovery.ts` now pass this on
  every scan.
- Add `resolveScanStartIndex` to `addresses.ts`: the LUD-25 rule for
  combining a caller's own already-confirmed scan floor with a
  SERVICE-advertised `text/xpub` index hint, factored out of
  `lnurl-wallet`'s own `addressRecovery.ts` after a real bug there let the
  hint skip a fresh scan (and an explicit full rescan) straight past a
  genuinely unrecovered note - `next_index` advances the moment SERVICE
  hands out an invoice, not once it settles, so it is never safe to trust
  as "already recovered" ground below any floor a caller hasn't confirmed
  itself. See the function's own doc comment.
- Publish the protocol library maintained and exercised by `lnurl-wallet`
  directly from the wallet repository.
- Include LN address registration and recovery scanning, key-path
  notes, configurable transports, offline note verification, fee handling,
  and bound mint receipts.
- Add `branchDerivation.ts`: the LUD-25 `m/139'`-rooted domain-branch walk
  (`deriveDomainBranchNode`, `CASH_ROOT_PURPOSE`, `lud05PathSuffix`),
  exported so another LUD-25 implementation can reproduce a wallet's
  watch-only branch for a given seed and domain byte-for-byte rather than
  reverse-engineering it - see `branchDerivation.test.ts`'s vector, pinning
  the literal `25.md` "Seed & derivation" path (`m/139'/d1/d2/d3/d4`, no
  extra purpose hop). Adds `@scure/bip32` as a real dependency of this
  package (this is the one piece of the kit that touches BIP32 nodes -
  "seed phrase -> `m/139'` root" stays wallet policy, outside the kit).
- Add `onProgress` and `onSpent` to `scanForAddressNotes`'s options:
  `onProgress` fires before every index probed (hit or not), so a caller can
  show live scan progress without a custom gap-limit loop of its own;
  `onSpent` fires for an index confirmed used but already spent (distinct
  from `onFound`, which only ever fires for a still-live note), so a caller
  can track the true highest-used index for its own "next index"
  bookkeeping past one it can no longer recover.
- Replace the separate pre-0.14 `lnurlcash-kit` implementation with the scoped
  `@lnurlcash/kit` package. This is an intentional package-name and API
  boundary: callers must change their dependency and imports, then review the
  exported surface before upgrading from `lnurlcash-kit@0.13.x`.
- **Breaking:** `ck1` (a note's own wallet-side ownership signature) is now a
  32-byte BIP-340 x-only pubkey concatenated with a 64-byte Schnorr
  signature (`encodeCk1`/`signNoteOwnership` signatures changed accordingly;
  `recoverNoteOwnershipPubkey` now takes the `ck1` string directly and
  returns `{pubkeyXOnly, legacy}` rather than raw recovered bytes), replacing
  the previous 65-byte recoverable-ECDSA signature. `decodeCk1`/`isCk1` still
  read the OLD shape for interop with a note minted before this change - see
  `isLegacyCk1` - but this is TODO(deprecated) and will be removed once no
  such notes are expected to remain in the wild; callers should warn holders
  and prompt a rotate for any note where `isLegacyCk1` is true.
- **Breaking:** `signAddressProof` (LN address un-/registration) is now a
  plain 64-byte BIP-340 Schnorr signature instead of a 65-byte recoverable
  ECDSA one, matching the same scheme change.
- **Breaking:** `signNoteOwnership` (`ck1`) and `signAddressProof`
  (register/unregister) now sign `sha256(message)` - a 32-byte digest -
  instead of the raw, variable-length message bytes. Most conforming
  Schnorr signers (`libsecp256k1`'s `schnorrsig` module included) only
  accept a 32-byte message; signing the raw string only ever worked here
  because `@noble/curves`' own `schnorr.sign` is more permissive than that,
  and would not have interoperated with an off-the-shelf signer. Neither
  function ever produces a signature under the old raw-message scheme
  anymore. `recoverNoteOwnershipPubkey` (`ck1` only, reading an
  already-minted note back) TODO(deprecated) still falls back to verifying
  against the old raw message when the current digest doesn't match, so a
  note minted before this change stays readable/redeemable until it's
  rotated - remove that fallback once no such notes are expected to remain
  in the wild. `signAddressProof`'s registration proof has no equivalent
  fallback: registering/unregistering is a fresh action a `WALLET`
  initiates itself, never a stored bearer secret read back later, so there
  is no old value that would ever need re-verifying.
- **Breaking:** `signAddressProof` now takes a `domain` argument
  (`signAddressProof(secretKey, action, domain, username)`) and folds it
  into the signed digest. A bare `cx1` (branch pubkey + chain code) carries
  no proof of which domain's hash a `WALLET` derived it under - that
  derivation is entirely `WALLET`-side and invisible to a verifying
  `SERVICE` - so without `domain` bound into the message, a register/
  unregister proof captured by one `SERVICE` could be replayed by it
  verbatim against any other `SERVICE`'s own `/p/{username}`, claiming or
  freeing the same username there under the same branch without the
  `WALLET`'s consent. `addresses.ts`'s `registerUsername`/
  `unregisterUsername` are unaffected (still just `server`) - they derive
  `domain` internally as `server`'s bare, lowercase hostname (no scheme,
  no port), matching exactly what `lnurl-mint`'s `router.py` resolves
  server-side from its own configured `base_url`/`onion_url`.

Existing `lnurlcash-kit` installations are unaffected and do not select the
new scoped package.
