# WebZjs Zcash Snap: Least Authority Audit Remediation Report

**Prepared for:** Least Authority
**Date:** 30 December 2026
**Codebase:** redbridge WebZjs fork (Snap, web wallet, and `webzjs-*` crates) at commit
`23583681f6bb942891ebc5b2383b9ebdd2d18b2f` (branch `feat/nu7-portable-keys`), which contains the
recovery code and the vendored `wasm_thread`; store fork `zcash_client_memory` at pinned rev
`3dd43f9`.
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
- Addressed or core fix in place: A, B, E, 2, 4, 6, 7, 8, 11, 12, 13.
- Partial (fix landed; residual tracked): C, D, 1, 3, 5, 9, 10.
- No unauthorized spend or loss of funds was demonstrated at any point.
- Release remains held pending: the store fork built in (rev bump plus WASM rebuild), a
  builder-produced migration sweep exercised end-to-end, production CSP validated with the worker
  pool, and the browser/e2e test matrix.

---

## 2. Original audit findings (A-E)

| ID | Finding | Severity | Status |
|----|---------|----------|--------|
| **A** | Hidden spends / PCZT spend integrity | **High** | Addressed |
| **B** | Recipient verification | **High** | Core fix (1 residual) |
| **C** | Repeated payment (broadcast-retry double-pay) | **Medium** | Partial |
| **D** | Output ciphertext and memo | **Medium** | Partial |
| **E** | Transaction lifetime (expiry / lock time) | **Medium** | Addressed |

**A. Hidden spends (High).** The Snap now describes and validates the PCZT with shared Rust checks:
value-commitment verification (`verify_cv` / `verify_cv_net`) rejects on any error including a
missing `rcv`, and spend / commitment / padding fixtures pass. Spend and describe are scope-aware.
See `crates/webzjs-keys/src/pczt_describe.rs` and `pczt_sign.rs`.

**B. Recipient verification (High).** Output `enc_ciphertext` is verified (own/change via IVK,
external via OVK) and the external shielded address is checked against the receiver and displayed to
the user. Residual: the user must still compare the intended recipient against what is shown (no way
to verify intent from inside the Snap).

**C. Repeated payment (Medium).** A durable pre-broadcast record (`pendingBroadcast.ts`) is written
before `pczt_send` (fail-closed) and cleared only after a confirmed DB flush; a startup
`reconcilePendingBroadcast` rebroadcasts (idempotent) an interrupted submit. The rebroadcast
heuristic was tightened so a double-spend conflict ("inputs already spent") is not misread as our own
already-known transaction. Residual: cross-tab concurrent send.

**D. Ciphertext and memo (Medium).** Output ciphertext verified and memos surfaced and sanitized;
binary/unsupported memos are rejected (user's chosen policy), and the migration and legacy-shield
dialogs now display memos. Residual: a long text memo still truncates with a notice.

**E. Transaction lifetime (Medium).** `expiry_height` / `lock_time` are computed in-core, displayed,
and gated: a disabled expiry (`expiry==0`), a nonzero committed lock time, or an undeterminable
lifetime are refused (fail closed before approval rather than panicking after).

---

## 3. Original audit findings (1-13)

| ID | Finding | Severity | Status |
|----|---------|----------|--------|
| **1** | Test coverage | **Low** (informational) | Partial |
| **2** | Sapling change-note spend | **Medium** | Addressed |
| **3** | Dependency maintenance | **Low-Medium** | Partial |
| **4** | Reorg replacement blocks | **Medium** | Addressed (store) |
| **5** | False security warnings | **Medium** | Partial |
| **6** | Migration destination | **High** | Addressed |
| **7** | Wallet state / recovery consistency | **Medium** | Core fix |
| **8** | Empty-tree checkpoints | **Medium** | Addressed (store) |
| **9** | Keep both accounts reachable | **High** | Partial |
| **10** | Small transparent balances | **Low-Medium** | Partial |
| **11** | Public migration amount | **Medium** | Addressed |
| **12** | RPC / origin gating | **Medium** | Addressed |
| **13** | Content-Security-Policy | **Medium** | Policy tightened |

**1. Tests (Low).** Regression suites expanded substantially across Snap, keys and web wallet.
Residual: mounted-recovery, concurrent-persistence and full-browser-flow e2e tests still needed.

**2. Sapling change spend (Medium).** The Sapling internal scope has a distinct `nk`/`nsk` (only
`ak`/`ask` are shared); describe and sign are now scope-aware so internal (change) notes are spent
correctly.

**3. Dependencies (Low-Medium).** Pinned `tonic`/`wasm-pack`, `--locked` builds, `cargo-deny`
(`deny.toml`, 20 advisories triaged) and an npm-audit CI step. The `wasm_thread` dependency was
vendored to remove its `js_sys::eval` usage (see 13). Residual: release source must include the
untracked `vendor/` directory; `async-std` fork item flagged.

**4. Replacement blocks (Medium).** In the store fork, `truncate_to_height` now also clears the
`tx_locator` and nullifier maps above the retained height, so replacement blocks after a reorg are no
longer rejected. Per-pool regression plus reorg-to-checkpoint tests pass.

**5. False security warnings (Medium).** Fixed zatoshi-as-ZEC unit errors that produced bogus
"100M ZEC" warnings on shields/self-transfers; corrected Ironwood migration display (exclude change,
net-into-pool detection, real `source_pool`). Residual: `signPczt` still skips the claim comparison
for self-transfers (now shows the claimed amount with a nudge rather than silently skipping).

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
from trusted history (viewing key plus birthday) rather than loading an ambiguous tree.

**9. Keep both accounts reachable (High).** Snap state-write mutex and clearer migration dialog
wording; store `put_transparent_output` raw-data guard and a `MaxSpendMode::Everything` error path;
web-wallet pre-switch balance guard; legacy re-watch/recovery flows (`signLegacyShield`,
`signLegacyRecovery`, birthday resolution from the original scan origin). Residual: recovery still
depends on scan coverage (see 10) and the browser/e2e pass.

**10. Small transparent balances (Medium).** Shielding threshold lowered 100k to 20k zats (Rust and
web in sync), shield-page alignment, preflight permits sub-threshold dust with a reactive warning, and
migration auto-shields transparent funds before the sweep.

**11. Public amount (Medium, privacy).** Migration consent surfaces now warn that the swept amount can
be public on-chain, and the per-pool net disclosure is exact (publicZats = transparent plus net
outflow of shielded pools not in the destination, after fee). The mixed-pool case (e.g. 100M in, 40M
back to Sapling, 59.98M to Ironwood) reports the correct public amount, not the gross.

**12. RPC / origin (Medium).** `endowment:rpc.allowedOrigins` enforced; identity-revealing RPCs gated
behind consent; the pending-migration marker is write-restricted and approval-bound; the standalone
fingerprint RPC is gated; and both state read/write responses redact the protected legacy fingerprint.

**13. CSP (Medium).** Production CSP shipped as a prod-only `<meta>` (`inject-csp.js`) plus
`X-Frame-Options`/`nosniff`/`Referrer-Policy` headers; `wasm_thread` was vendored eval-free so the
policy can drop `'unsafe-eval'` (keeping `'wasm-unsafe-eval'`). Residual: production nginx must set
`frame-ancestors` plus these as real headers, and a no-eval browser smoke test (sync plus prover) is
still to be run.

---

## 4. Additional issues we found and fixed (outside the audit)

| Finding | Severity | Status |
|---------|----------|--------|
| PCZT value-commitment not rejected on error (external review) | **High** | Fixed |
| Zero-balance wallet cannot adopt portable keys (empty-switch) | **Medium** | Fixed |
| Recovery state-machine regressions (self-induced, caught on retest) | **High** (several) | Fixed |
| Stale build cache could ship a crashing WASM bundle | **Medium** | Fixed |
| Mainnet migration validation defects (subtree root, checkpoints, auto-sync) | **Medium** | Fixed |
| gRPC error statuses not surfaced to the client (external review) | **Low-Medium** | Fixed |

**Value-commitment verification (High).** Raised by an external (Tamil) review: `pczt_describe`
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
inverts good key-hygiene ordering. Fix: a no-transaction v1-to-v2 flip for an exactly empty account.
The Snap gained a consent-gated `commitEmptySwitch` RPC, where the dialog (which states plainly that no
funds move and to confirm only if the legacy account is empty) is the guard in place of the sweep-txid
requirement; the flip only hides legacy funds, which stay recoverable, so an honest dialog is the right
protection. The web side added a fail-closed `emptySwitch` preflight (exact zeros only; any negative,
garbage, or dust reading routes to the old refuse/sweep paths), re-verifies emptiness live immediately
before the flip, and then resumes through the same crash-consistent rebuild machinery as the swept
path. Guards: refuses if already v2 or if a real sweep is in flight. Snap jest 69 / web vitest 126
green; the flip to v2 with a zero balance and no on-chain transaction was observed in the browser.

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
  sweep's funds; the birthday now keeps the earliest across attempts, with an in-memory uncertainty
  latch when the durable write fails.
- Participant/scope records made per-migration and ownership-checked, so two concurrent migrations
  coexist and cleanup never touches another wallet's records.

These are the LA "latest findings" (fingerprint disclosure, stuck prompt, participant conflicts, scan
coverage), all now passing focused retest.

**Build / packaging integrity (Medium).** A stale Parcel cache could ship a wallet WASM whose
declared minimum memory (834 pages) exceeded what the generated JS glue allocated (832 pages),
producing a bundle that crashed at runtime while all unit tests passed. Fix: the web-wallet build now
cleans `dist` and the Parcel cache before building (with an explicit `--cache-dir` so the cleaned path
is the one Parcel actually uses), and a new `scripts/verify-wasm.js` fails the build unless every
bundled `.wasm` is byte-identical by sha256 to the current generated `webzjs-wallet` / `webzjs-keys`
package, and rejects any bundled `.wasm` that matches no generated source (a stale leftover). This
turns a silent ship-a-broken-binary failure into a hard build error.

**Mainnet migration validation defects (Medium).** During end-to-end validation of the NU7
portable-keys migration on mainnet we found and fixed several sync/state defects that only surfaced
against real chain data: a subtree-root guard (reject inconsistent subtree roots rather than corrupt
the note-commitment tree), checkpoint-anchor handling so proofs anchor to a valid checkpoint, and
incremental auto-sync so the wallet advances in bounded rounds instead of stalling or rescanning from
scratch. With these the full migration (including the sweep) completed on mainnet.

**gRPC error statuses not surfaced (Low-Medium).** Also from the external review: the vendored
`tonic-web-wasm-client` dropped trailers-only responses, so server-side gRPC error statuses did not
reach the client and surfaced as opaque failures. Fixed by adding a trailers-only end-of-stream path
(with native trailers-only tests) so error statuses are surfaced via headers.

---

## 5. Verification (latest)

- Snap: `tsc` 0 errors; `jest` 69 pass (incl. the new empty-switch boundary tests).
- Web wallet: `tsc` 0 errors; `vitest` 126 pass; `eslint` 0 errors (2 pre-existing warnings);
  `git diff --check` clean.
- Earlier full runs: 256 WebZjs tests across Rust keys and wallet (75 incl. doctests), Snap Jest, and
  web Vitest; production `verify-wasm` passed; store suite 107 pass. Store pin `3dd43f9`.
