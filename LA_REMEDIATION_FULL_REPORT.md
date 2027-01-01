# WebZjs Zcash Snap: Least Authority Audit Remediation Report

**Prepared for:** Least Authority
**Date:** 31 December 2026
**Codebase:** redbridge WebZjs fork (Snap, web wallet, and `webzjs-*` crates) on branch
`feat/nu7-portable-keys`, including the recovery code and the vendored `wasm_thread`; store fork
`zcash_client_memory` at pinned rev `af16209`.
**Audit baseline:** LA reviewed WebZjs `9ad0a58` and `zcash_client_memory` `b4c8f0d`.

This report consolidates the entire remediation: every original audit finding (A-E, 1-13), the
step(s) we took, a severity (impact) rating, and current status. It then lists the additional issues
we discovered and fixed outside the audit.

> **Severity key (impact-based).** **High** = fund loss, unauthorized spend, permanent loss of
> access, or a trust/consent bypass. **Medium** = a correctness, privacy, or recovery defect that
> does not directly lose funds. **Low** = hardening, maintenance, UX, or test-coverage items.
> Ratings reflect the impact of the defect as we understand it.

---

## 1. Status at a glance

- Both original release blockers (fingerprint disclosure; stuck retry prompt after a completed
rebuild) passed focused retest.
- Addressed or core fix in place: A, B, C, D, E, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13.
- The store fork is now built in: `zcash_client_memory` is committed and pinned by exact revision
(`af16209`) in `Cargo.toml`, with `Cargo.lock` updated and the wallet Wasm rebuilt against it.
- Release remains held pending (post-audit, pre-deployment validation): a migration sweep exercised end-to-end on the release build, production CSP validated with the worker pool and real `frame-ancestors`/headers, and the full browser/e2e matrix.

---

## 2. Original audit findings (Issues A-E)

| ID | Finding | Severity | Status |
|----|---------|----------|--------|
| **A** | Hidden spends / PCZT spend integrity | **High** | Addressed |
| **B** | Recipient verification | **High** | Addressed |
| **C** | Repeated payment (broadcast-retry double-pay) | **Medium** | Addressed |
| **D** | Output ciphertext and memo | **Medium** | Addressed |
| **E** | Transaction lifetime (expiry / lock time) | **Medium** | Addressed |

**A. Hidden spends (High).** The Snap now describes and validates the PCZT with shared Rust checks:
value-commitment verification (`verify_cv` / `verify_cv_net`) rejects on any error including a
missing `rcv`, and spend / commitment / padding fixtures pass. Spend and describe are scope-aware.
See `crates/webzjs-keys/src/pczt_describe.rs` and `pczt_sign.rs`.

**B. Recipient verification (High).** Output `enc_ciphertext` is verified (own/change via IVK,
external via OVK) and the external shielded address is checked against the receiver and displayed to
the user. The signing dialog now also cross-checks the site's claimed recipient against the real
outputs: if no payment in the transaction pays that address, it warns (the claimed address is decoded
with the same receiver logic the migration path uses; an undecodable claim is left to the user). The
decode is exhaustive over every address type, including TEX (ZIP-320), which is matched against the
transparent receiver it settles to, so an honest payment to one of those is not falsely flagged. The
address is still shown for comparison, because the Snap cannot know the user's intent.

**C. Repeated payment (Medium).** The signed payment is recorded durably (`pendingBroadcast.ts`) before
`pczt_send`; if it can't be recorded it is not broadcast. After an uncertain broadcast the wallet shows
the pending txid and offers only a rebroadcast of that transaction. Server-supplied error text is no
longer shown on that screen. A conflict ("inputs already spent") is not misread as our own transaction.
Across tabs, every send, shield, migration sweep and legacy recovery runs under one lock per wallet and
network (`sendLock.ts`, Web Locks API), from build to broadcast. The lock refuses the send if the API,
the wallet identity or the lock is unavailable. Because a lock does not refresh another tab's in-memory
wallet, a payment's record is kept until the wallet sees it mined or expired, and every path that builds
a transaction under the lock (ordinary send, shield, migration sweep and legacy recovery) first settles
those records (`settlePendingBroadcasts.ts`) and reads the full history. If an ordinary payment is still
outstanding, or a record's outcome is unknown, nothing is built, so a self-moving transaction can never
spend notes a pending payment already spent. A blocked send has its own status and offers no rebroadcast.

**D. Ciphertext and memo (Medium).** Output ciphertext is verified, and every text memo on an output with
value is shown in full (up to the 512-byte maximum) in the payment, migration, legacy recovery and
legacy shielding dialogs. Line breaks, invisible characters and text-direction overrides are shown as
escapes, so a memo can't forge dialog rows or hide content. Non-text memos are refused. The dialog
renders text as markdown, so markdown metacharacters (`` ` ``, `*`, `_`, `~`, `[ ] ( )`, `!`, `< >`,
`#`, `&`, `-`, `+`, `@`) are now backslash-escaped too, and bare `scheme://` / `www.` runs (which a
GFM renderer would autolink with no markdown syntax at all) are broken as well: a crafted memo cannot
inject a masked link, a clickable bare URL or email, emphasis, a heading, a list or rule, or a
decoding HTML entity into the trusted signing prompt. The user still sees the literal characters,
because markdown consumes the escaping backslash.

**E. Transaction lifetime (Medium).** `expiry_height` / `lock_time` are computed in-core, displayed,
and gated: a disabled expiry (`expiry==0`), a nonzero committed lock time, or an undeterminable
lifetime are refused (fail closed before approval rather than panicking after). An expiry set
absurdly far in the future (so the signed transaction would stay valid for years) is now refused too,
via a coarse absolute ceiling (height 25,000,000, roughly 17 years of NU7-spacing margin above the
current tip) with a wide margin. The refusal is covered
end-to-end: tests drive both `signPczt` and `signMigration` with PCZTs (generated for the Snap's own
keys) whose expiry is disabled or whose lock time is committed, and the Snap refuses each before any
dialog is shown.

---

## 3. Original audit findings (Suggestions 1-13)

| ID | Finding | Severity | Status |
|----|---------|----------|--------|
| **1** | Test coverage | **Low** (informational) | Addressed |
| **2** | Sapling change-note spend | **Medium** | Addressed |
| **3** | Dependency maintenance | **Low-Medium** | Addressed |
| **4** | Reorg replacement blocks | **Medium** | Addressed (store) |
| **5** | False security warnings | **Medium** | Addressed |
| **6** | Migration destination | **High** | Addressed |
| **7** | Wallet state / recovery consistency | **Medium** | Addressed (store, pinned) |
| **8** | Empty-tree checkpoints | **Medium** | Addressed (store) |
| **9** | Keep both accounts reachable | **High** | Addressed |
| **10** | Small transparent balances | **Low-Medium** | Addressed |
| **11** | Public migration amount | **Medium** | Addressed |
| **12** | RPC / origin gating | **Medium** | Addressed |
| **13** | Content-Security-Policy | **Medium** | Policy tightened |

**1. Tests (Low).** Regression suites expanded substantially across Snap, keys and web wallet (Snap
Jest, web Vitest, Rust unit and doctests). The Rust suites already ran in CI; the Snap Jest and web
Vitest suites now run in CI too (a dedicated job builds the Wasm packages and the Snap bundle, then
runs both), and the previously disabled Playwright e2e step is re-enabled, so the suites gate changes
rather than only existing. The signing surfaces are now also exercised end-to-end: tests drive the
real `signPczt` and `signMigration` RPCs through `installSnap` with PCZTs generated for the Snap's own keys (lifetime refusal, dialog cancel, dialog amount, and approve-signs).

**2. Sapling change spend (Medium).** The Sapling internal scope has a distinct `nk`/`nsk` (only
`ak`/`ask` are shared); describe and sign are now scope-aware so internal (change) notes are spent
correctly.

**3. Dependencies (Low-Medium).** Pinned `tonic`/`wasm-pack`, `--locked` builds, `cargo-deny`
(`deny.toml`, 20 advisories triaged) and an npm-audit CI step. The `wasm_thread` dependency was
vendored to remove its `js_sys::eval` usage (see 13). The vendored `vendor/wasm_thread` is now
committed, so the release-source concern is closed.

**4. Replacement blocks (Medium).** In the store fork, `truncate_to_height` now also clears the
`tx_locator` and nullifier maps above the retained height, so replacement blocks after a reorg are no
longer rejected. Per-pool regression plus reorg-to-checkpoint tests pass.

**5. False security warnings (Medium).** Fixed zatoshi-as-ZEC unit errors that produced bogus
"100M ZEC" warnings on shields/self-transfers; corrected Ironwood migration display (exclude change,
net-into-pool detection, real `source_pool`). The earlier residual is closed: `signPczt` now checks
the site's claimed amount against the verified inflow even for a self-transfer
(`selfTransferClaimMatches`), so a grossly wrong claim is flagged rather than silently skipped.

**6. Migration destination (High).** The Snap pins the v1-to-v2 sweep to its own derived portable
address and refuses any transparent/change/foreign/other-receiver output, displaying the destination.
`keys.rs` aligned Snap and store address derivation (`AllAvailableKeys`). Orchard and Ironwood
destinations and a wrong-Ironwood-receiver regression all pass.

**7. Recovery consistency (Medium).** Store: an unmined no-expiry note is treated as pending; recovery
no longer panics; `put_tx_mined` works from the locator; ZIP-315 confirmation depth applied. Metadata
errors now propagate instead of `expect`/`unwrap` panics.

**8. Empty checkpoints (Medium).** Store tree serialization bumped to version 3: it stores checkpoint
position as optional (absent = empty tree, fixing the empty-to-`at_position(0)` ambiguity) and refuses
any non-v3 record (`OutdatedProtoVersion` / `UnsupportedProtoVersion`), so a legacy wallet rebuilds
from trusted history (viewing key plus birthday) rather than loading an ambiguous tree. The Ironwood
tree now fails closed on read like the Sapling and Orchard trees: an absent tree record (only possible
from a write-time failure, since an empty tree still serializes to a present record) is refused and
rebuilt instead of being silently loaded as empty. Caller note: the store correctly refuses a pre-v3
or ambiguous record, and the web wallet already handles that refusal: the context constructor wraps
the decode in a try/catch, warns the user that the stored data is incompatible after an upgrade, and
constructs a fresh wallet that re-syncs, so a refusal degrades to a resync rather than a dead-end load
failure.

**9. Keep both accounts reachable (High).** Snap state-write mutex and clearer migration dialog
wording; store `put_transparent_output` raw-data guard and a `MaxSpendMode::Everything` error path;
web-wallet pre-switch balance guard; legacy re-watch/recovery flows (`signLegacyShield`,
`signLegacyRecovery`, birthday resolution from the original scan origin). Recovery scan coverage is
handled by `resolveRebuildBirthday` (a returning or prior-activity wallet scans conservatively from
NU5, never from the current tip), so a pre-upgrade deposit is not missed. A sweep or empty switch now
stops before anything is signed unless the rebuild height, or a marker that it is unknown, is saved.
Claiming an account for a migration, and cleaning up afterwards, are each one IndexedDB transaction: in
200 two-tab races in Chrome the earlier code let both tabs claim the account 194 times, the new code never.

**10. Small transparent balances (Medium).** The shielding threshold is 20,000 zats in Rust and the web
wallet, down from 100,000, and the shield page uses it with no extra buffer. The migration shields
transparent funds first when the result can also pay for the sweep. A balance that can't pay to be moved
no longer blocks the switch, including in a wallet that holds nothing else: the page and the MetaMask
dialog both state the amount staying in v1, and balances are read again from the wallet just before the
dialog. This also covers many tiny inputs whose combined fee exceeds their value. Access to what stays
behind depends on legacy recovery.

**11. Public amount (Medium, privacy).** Migration consent surfaces now warn that the swept amount can
be public on-chain, and the per-pool net disclosure is exact (publicZats = transparent plus net
outflow of shielded pools not in the destination, after fee). The mixed-pool case (e.g. 100M in, 40M
back to Sapling, 59.98M to Ironwood) reports the correct public amount, not the gross. An end-to-end
test drives `signMigration` with a real sweep to the Snap's own portable address and asserts the
dialog shows the swept amount and destination before signing, and that a cancel prevents signing.

**12. RPC / origin (Medium).** `endowment:rpc.allowedOrigins` enforced; identity-revealing RPCs gated
behind consent; the pending-migration marker is write-restricted and approval-bound; the standalone
fingerprint RPC is gated; and both state read/write responses redact the protected legacy fingerprint.
What the origin can read, change or sign through each method, with and without a dialog, is listed in
`docs/RPC_PERMISSIONS.md`. `setBirthdayBlock` was removed: it saved
the site's `latestBlock` as the scan start even when the user closed the dialog, and the web wallet did not use it.
Regression tests confirm the redaction both ways: `getSnapStete` returns a non-null state that omits
the stored fingerprint while storage still holds it (the fingerprint still classifies as `legacy` via
the gated `migrationRole` op), and a post-switch `setSnapStete` write discards a client's echoed value
rather than clearing the stored one.

**13. CSP (Medium).** Production CSP shipped as a prod-only `<meta>` (`inject-csp.js`) plus
`X-Frame-Options`/`nosniff`/`Referrer-Policy` headers; `wasm_thread` was vendored eval-free so the
policy can drop `'unsafe-eval'` (keeping `'wasm-unsafe-eval'`).

---

## 4. Additional issues we found and fixed (apart from the auditor's findings)

| Finding | Severity | Status |
|---------|----------|--------|
| PCZT value-commitment not rejected on error (internal review) | **High** | Fixed |
| Zero-balance wallet cannot adopt portable keys (empty-switch) | **Medium** | Fixed |
| Recovery state-machine regressions (self-induced, caught on retest) | **High** | Fixed |
| Stale build cache could ship a crashing WASM bundle | **Medium** | Fixed |
| Mainnet migration validation defects (subtree root, checkpoints, auto-sync) | **Medium** | Fixed |
| gRPC error statuses not surfaced to the client (internal review) | **Low-Medium** | Fixed |

**Value-commitment verification (High).** Raised by an internal review: `pczt_describe`
did not reject when the value-commitment checks errored (for example a missing `rcv`), so a malformed
or crafted PCZT could pass description instead of being refused. Fixed to reject on any error from
`verify_cv` / `verify_cv_net`, with a regression test over spoofed fixtures. The same review's smaller
items were also swept: the `prepublishOnly` guard, the verified-output gate, `getSeed` /
`MAX_SYNC_ROUNDS` nits, and zeroization of the derived seed in `keys.rs`.

**Empty-switch / zero-balance migration (Medium).** Found during this round's browser pass. A
first-time install lands on v1 (legacy), and the sweep-based migration refused a zero-balance account
("There is no shielded balance to migrate"), with the v2 commit structurally downstream of a mined
sweep. So a new user with no funds was stranded on v1, unable to obtain portable, exportable BIP-39
keys without first receiving funds into a legacy address and paying for a sweep (fee plus a
Sapling-to-Orchard public-crossing exposure), and could not back up their phrase before funding, which
inverts good key-hygiene ordering. Fix: a no-transaction v1-to-v2 flip for an exactly empty account (since extended to dust).
The Snap gained a consent-gated `commitEmptySwitch` RPC, where the dialog (which states plainly that no
funds move and to confirm only if the legacy account is empty) is the guard in place of the sweep-txid
requirement; the flip only hides legacy funds, which stay recoverable, so an honest dialog is the right
protection. The web side added a fail-closed `emptySwitch` preflight (never on a negative or unreadable
balance, or while funds are pending), re-verifies emptiness live immediately
before the flip, and then resumes through the same crash-consistent rebuild machinery as the swept
path. Guards: refuses if already v2 or if a real sweep is in flight. Snap jest / web vitest green.

**Recovery state-machine hardening (High, iterative).** The v1-to-v2 migration/recovery path went
through several focused-retest rounds in which our own fixes seeded the next round's findings. Each was
caught before release and fixed. The significant ones:
- Legacy fingerprint leaked in the `setSnapStete` write response (not just the read), now redacted from
  both.
- A completed rebuild left a stuck "Finish switching" prompt because the retry path could not tell
  "already rebuilt onto portable" from "unrelated wallet"; replaced the boolean check with a
  consent-free `migrationRole(fp)` returning `legacy|portable|unrelated|none`, so a positive `portable`
  match retires only its own stale markers.
- A stale local marker could route a rebuild onto an unrelated account; the owed decision now always
  goes through the Snap-verified `reconcileSnapSwitch`, never a local marker alone.
- A follow-up sweep could overwrite the rebuild birthday with a later height and scan past an earlier
  sweep's funds; the birthday now keeps the earliest across attempts, and nothing is sent unless it or
  an uncertainty marker is durably saved.
- Participant/scope records made per-migration and ownership-checked, so two concurrent migrations
  coexist and cleanup never touches another wallet's records.

**Build / packaging integrity (Medium).** A stale Parcel cache could ship a wallet WASM whose
declared minimum memory (834 pages) exceeded what the generated JS glue allocated (832 pages),
producing a bundle that crashed at runtime while all unit tests passed. Fix: the web-wallet build now
cleans `dist` and the Parcel cache before building (with an explicit `--cache-dir` so the cleaned path
is the one Parcel actually uses), and a new `scripts/verify-wasm.js` fails the build unless every
bundled `.wasm` is byte-identical by sha256 to the current generated `webzjs-wallet` / `webzjs-keys`
package, and rejects any bundled `.wasm` that matches no generated source (a stale leftover). This
turns a silent ship-a-broken-binary failure into a hard build error.

**Migration validation defects (Medium).** During end-to-end validation of the NU7
portable-keys migration we found and fixed several sync/state defects that only surfaced
against real chain data: a subtree-root guard (reject inconsistent subtree roots rather than corrupt
the note-commitment tree), checkpoint-anchor handling so proofs anchor to a valid checkpoint, and
incremental auto-sync so the wallet advances in bounded rounds instead of stalling or rescanning from
scratch.

**gRPC error statuses not surfaced (Low-Medium).** Also from the internal review: the vendored
`tonic-web-wasm-client` dropped trailers-only responses, so server-side gRPC error statuses did not
reach the client and surfaced as opaque failures. Fixed by adding a trailers-only end-of-stream path
(with native trailers-only tests) so error statuses are surfaced via headers.

---

## 5. Verification (latest)

- Snap: `tsc` 0 errors; `eslint` 0 errors; `jest` 96 pass. These include the dialog-builder unit tests
  (full, multibyte and multiple memos; migration amount and source pool; the legacy-shield amount and
  memo; the substitution warnings) and the end-to-end suites that drive the real `signPczt` and
  `signMigration` RPCs through `installSnap` with PCZTs generated for the Snap's own simulated keys:
  a disabled expiry and a committed lock time are each refused before any dialog, a dialog
  cancel returns no signature, the sweep dialog shows the swept amount and portable destination,
  and an approve signs. The boundary suite also proves `getSnapStete` preserves (does not drop) the
  stored legacy fingerprint and that a post-switch `setSnapStete` write keeps it.
- Web wallet: `tsc` 0 errors; `vitest` 187 pass (incl. the empty-switch, cross-tab send, storage-failure,
  concurrent-claim, outstanding-send-refusal and the missing-summary fail-closed tests); `eslint` 0
  errors (2 pre-existing warnings); `git diff --check` clean.
- Keys crate: `cargo test -p webzjs-keys` passes: 18 library tests (incl. the memo escaper neutralizing
  markdown metacharacters and bare autolinks, and a multibyte-faithful test) and 43 `spoof_pczt`
  fixture tests (incl. the lifetime, ciphertext and far-future-expiry cases). The fixture generator
  now also emits mainnet PCZTs owned by the Snap's own keys for the end-to-end Snap tests above.
- Store fork: committed and pinned by exact revision (`af16209`) in `Cargo.toml`; `Cargo.lock`
  updated and the wallet Wasm rebuilt against it. Native tests (`cargo test --locked -p webzjs-wallet
  -p webzjs-keys`) and the web wallet vitest suite (187) pass against the new pin.
- Earlier full runs: 256 WebZjs tests across Rust keys and wallet (75 incl. doctests), Snap Jest, and
  web Vitest; production `verify-wasm` passed; store suite 107 pass. Store pin now `af16209`.