# Migrating to 0.22

Version 0.22 follows LUD-25 and LUD-26 as of lnurl/luds `b071263`
(lnurlcash-conformance 0.19.0, lnurlcash-core 0.5.0). Mints change in the
same round, so a wallet on 0.22 and a mint on an earlier round do not
understand each other: an older mint's payRequest carries no `lnurlcash`
object, so 0.22 sees no mint there at all. Upgrade the mints you talk to
first.

```sh
npm install --save-exact @lnurlcash/kit@0.22.0
```

## What breaks for people's wallets

As of luds `67fbf61` and `b071263`:

- **Mints on an earlier round stop working until they upgrade.** Their
  payRequests and notes spell `withdrawLink`, `mintPubkey` and `c` at the top
  level; 0.22 reads them only from `lnurlcash`, refuses such a note as a plain
  voucher, and sees no mint behind such a payRequest. Notes there are not
  lost: they are spendable again once the mint upgrades.
- **Rotate, split and merge are one POST.** A mint on an earlier round
  refuses them (it expects `p1`/`p2` in a GET), and a mint on this round
  refuses the old GET. Certificates come back as an array `c`.
- **Registration proofs changed.** They are BIP-340 tagged hashes now, so a
  proof signed the old way is refused; usernames outside `a-z0-9-_.` cannot
  be registered. Existing registrations are unaffected: only new POST, PUT
  and DELETE requests carry a proof.
- **Fees are in msat and only on minting.** A note can now hold a msat
  remainder (`applyMintFee` no longer rounds to sats) and swaps cost
  nothing. Show the invoice's quoted `creditMsat` before paying: it is what
  the note will hold. The address fee is no longer advertised; show the
  registration invoice's amount instead.
- **Internal transfers are a POST**, refused by a mint on an earlier round.

As of luds `fd80cdd`:

- **Every stored certificate stops verifying.** A `cs1` now carries the time
  it was signed, `t`: 69 bytes over
  `LNURLcash:<domain>:<amount_msat>:<hex(Q)>:<t>`. A 65-byte `cs1` decodes as
  nothing, so a note holding one shows as unverified. The note itself is
  unaffected: fetch a fresh certificate with the informational GET
  (`fetchNoteInfo` returns it as `c`), once the mint issues timed ones.
- **A spent note no longer errors at the informational GET.** A burned note,
  and one with a melt in flight, answers worth 0 with no certificate.
  `fetchNoteInfo` returns it; check `isEmptyNote(info)` before treating a
  note as spendable. Code that waited for `NoteSpentError` from a lookup to
  mark a note spent will now see a note worth 0 instead. The callback still
  answers `already in use` and `pending`.
- **Recovery that only counted `already in use` as used stops early.** A
  burned index now answers worth 0. `scanForAddressNotes` counts it as used
  (`onSpent`); a hand-rolled scan must too, or it ends a seed restore before
  notes further along the chain.
- **Notes without `payLink`, minting payRequests without `mintPubkey`, are
  refused.** Both are required now. A mint that sends neither is on the
  previous round.
- **`withinMintFeeBand` is gone.** A bound-mint quote must credit at least
  `applyMintFee(gross, fee)` and exactly the invoice's quoted credit.
- **`verify` URLs from melts are opaque tokens.** A saved
  `/verify/<payment_hash>` link from an older mint stops working once it
  upgrades.

## Swaps

```ts
// split one note in three: 3000.5 sat, 2000 sat, and the rest
const {signatures} = await swapNotesWithHash(
  callback,
  [k1],
  [cp1A, cp1B, cp1Change],
  [3_000_500, 2_000_000]
)
```

One fewer amount than outputs; the last output takes the rest and must be
worth at least 1000 msat (`insufficient value`). `rotateNote`, `splitNote`
and `mergeNotes` keep their signatures.

## Fees and credit

```ts
const pay = await fetchPayRequest(url) // pay.mintFee from lnurlcash.fees
const invoice = await requestInvoice(pay, grossMsat, cp1)
invoice.creditMsat // what the note will hold - show it before paying
```

`parseMintFee(metadata)` is gone: use `readFees(lnurlcash.fees)` or the
`mintFee` `fetchPayRequest` fills in.

## Certificates

```ts
const t = noteCertificateSignedAt(k1, noteUrl, amountMsat, cs1, mintPubkey)
if (t === null) {
  // not certified by this mint for this note, amount and domain
}
```

`verifyNoteSignature` still answers yes or no. `verifyNoteSignatureForKey`
and `verifyNoteSignatureHash` now return `t` or `null` instead of a boolean:
compare with `!== null`, since a `t` is a number, not `true`.

A certificate proves the note was outstanding at `t`, not that it still is.
Weigh its age before accepting a note from someone else, and fetch a fresh
one before handing a note on. `noteCertificateKind` and `CertifiedOver` are
gone, with the domain-less certificate they reported.

## Melts

```ts
const {verify} = await meltNote(callback, k1, pr)
// later, without sending the spend again:
const state = await fetchMeltState(verify!, pr)
// {state: 'inFlight'} | {state: 'settled', preimage} | {state: 'failed'}
```

While a melt is in flight the informational GET answers the note worth 0,
the same as a burned note. Its `verify` is what tells them apart. `failed`
is LUD-21's `Not found`: the payment failed and the note is outstanding again,
worth what it was. A retry of the same melt is accepted again with the same
`verify`. `settleNote` throws `NoteEmptyError` for a note worth 0.

## Errors

`classifyNoteError` reads LUD-25's exact `unknown note` and `already in use`
before the older wordings, so wallets on mints of either round keep working.
`NoteEmptyError` is new; `NoteSpentError`, `NoteUnknownError` and
`PendingNoteError` keep their meaning at the callback.

## Network

A request carrying a spend (`k1`) no longer follows a redirect to another
host. A custom `Transport` must still return redirects unfollowed, as before,
so the kit can apply this.
