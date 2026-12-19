# MR Review: `feat/nu7-portable-keys` → `main`

| | |
|---|---|
| **Branch** | `feat/nu7-portable-keys` @ `c045717` (5 commits on top of `main` @ `317d790`) |
| **Size** | 55 files, +3,146 / −401 (≈1,600 of the added lines are the vendored `tonic-web-wasm-client`) |
| **Review type** | Code review + security audit (Rust crates, MetaMask Snap, web-wallet, dependencies) |
| **Verdict** | **Request changes.** The design is sound and most of the code is well written, but there are **2 merge blockers** (one a security issue), **2 high-severity issues** in the new key-migration flow, and CI will fail as-is. |

---

## 1. What this MR does

The branch bundles four separate pieces of work:

| # | Change | Commits | Why |
|---|---|---|---|
| A | **Port to the NU7 librustzcash crates** (`zcash_keys 0.17`, `zcash_client_backend 0.25`, `pczt 0.10`, `orchard 0.16`, …). The `[patch.crates-io]` git overrides are dropped in favour of exact-pinned crates.io releases. | `d5f1a4f`, `d22fe76`, `c045717` | Required. Wallets built on the old crates stop producing valid transactions once NU7 activates. |
| B | **Upgrade-aware pool and circuit selection.** A new `chain_params.rs` works out the change pool and the Orchard circuit version from the consensus branch at the target height, instead of hard-coding `Orchard` / `Nu6_3`. The Ironwood balance is exposed to JS (`balance.rs`, `useBalance.ts`). | `d5f1a4f`, `50389e9` | Required. Since NU6.3, change goes to Ironwood. Without this, the balance under-reports and proofs would be built with the wrong circuit under NU7. |
| C | **Portable keys (v1 → v2 derivation) + migration.** The Snap can now route its 32-byte BIP-44 entropy through BIP-39 (v2). That makes the account importable into standard Zcash wallets. New Snap RPCs: `exportZcashSecret`, `getPortableAddress`, `completeMigration`. New web-wallet migration flow: `useMigration.ts`, plus UI in `AccountSummary.tsx`. | `c045717` | The feature. Today's v1 account uses the raw 32 bytes as the ZIP-32 seed, which no other wallet can import. |
| D | **Testnet build switch + sync robustness.** `NETWORK=test` build flag for the Snap and web-wallet. A vendored `tonic-web-wasm-client` with a trailers-only fix (testnet lightwalletd v0.5.4). An incremental sync loop. | `4785673`, `c045717` | Supporting work, mostly for testing against testnet. See §5: much of this is not required for A–C. |

### How the portable-key migration works

```
MetaMask SRP ──snap_getBip44Entropy(133)──► 32-byte entropy E
                                              │
              v1 (legacy, today):  seed = E ──┤──► ZIP-32 ──► USK_v1  (not importable elsewhere)
              v2 (portable, new):  seed = BIP39_seed(BIP39_mnemonic(E), "") ──► USK_v2  (importable)

Migration: web-wallet builds PCZT  [v1 notes] ──► v2 address  →  Snap signs with USK_v1
           → prove → broadcast → completeMigration() stamps derivationVersion=2 in Snap state
           → web-wallet re-imports with UFVK_v2 and re-syncs
```

---

## 2. Verification performed

All of these were run locally on this branch:

| Check | Result |
|---|---|
| `cargo test -p webzjs-keys` (spoofing suite + new BIP-39 tests) | ✅ 15 passed, 1 ignored (fixture generator) |
| `cargo test -p webzjs-wallet --lib` | ❌ **1 failed** / 25 passed: `chain_params::tests::mainnet_change_pool_before_and_after_nu6_3` (see B2) |
| `cargo fmt --all -- --check` | ✅ clean |
| `cargo clippy` **as CI runs it** (`--all --lib -- -D warnings …`) | ❌ **7 warnings → CI failure** (see H3) |
| `just build` (all three WASM packages) | ✅ |
| Snap `tsc --noEmit` and `yarn snap:build` | ✅ (but the build rewrites the committed manifest; see B1) |
| Web-wallet `tsc --noEmit` | ⚠️ 9 errors vs 8 on `main`. **1 new:** `AccountSummary.tsx:31` (see L3) |
| Vendored `tonic-web-wasm-client` vs crates.io 0.8.0 | ✅ byte-identical except the documented ~15-line patch in `call.rs` / `response_body.rs` |
| BIP-39 encoding | ✅ matches the official all-zero 24-word test vector |
| Live MetaMask / on-chain test | ❌ not performed (needs funded test accounts) |

---

## 3. Findings

Severity scale: **Blocker** (must fix before merge) · **High** · **Medium** · **Low** · **Nit**.

### 🔴 B1. Blocker (Security): the Snap manifest ships with localhost origins

**Where:** [packages/snap/snap.manifest.json:25-28](packages/snap/snap.manifest.json#L25-L28)

```json
"allowedOrigins": ["https://webzjs.red.dev", "http://localhost:3000", "http://app-provider.localhost:3000"]
```

**Impact:** if this manifest is published, **any web page served on the user's `localhost:3000`** can call the Snap. That includes any local dev server, a malicious npm package's dev script, or a local tool. Such a page could call `getViewingKey` (permanent read access to all history), trigger signing and export dialogs, call `completeMigration`, and overwrite state through `setSnapStete` (see H1). User approval is still required for the dialogs, but the origin allowlist is the Snap's main perimeter. The committed `shasum` also doesn't match the code: `yarn snap:build` immediately rewrites both fields. The `check-snap-manifest` / `check-snap-allowed-origins` CI jobs will fail.

**Fix:** run `yarn workspace @zcashcommunitygrants/webzjs-zcash-snap manifest:prod` (or `yarn snap:build`) and commit the result: `allowedOrigins: ["https://webzjs.red.dev"]` plus the matching shasum. Consider a pre-commit hook that rejects `localhost` in the manifest.

### 🔴 B2. Blocker (Correctness): failing test, and stale assumption "mainnet has no NU7 height"

**Where:** [crates/webzjs-wallet/src/chain_params.rs:105](crates/webzjs-wallet/src/chain_params.rs#L105), [Cargo.toml:36](Cargo.toml#L36)

```
assertion `left == right` failed   left: Some(BlockHeight(3543405))   right: None
```

The test and the `Cargo.toml` comment were written against the `-pre` crates. The **final `zcash_protocol 0.11.0` this branch now pins sets mainnet NU7 at height 3,543,405**. The production logic (`change_pool_at`) is still correct, because NU7 keeps the Ironwood pool, but:
- The test suite is red. CI doesn't run `cargo test`, so this would merge unnoticed.
- The comment misinforms anyone planning deployment. The real situation is the reverse: `main`'s NU6.3 crates **will stop producing valid mainnet transactions at 3,543,405**. That makes this MR time-critical, and it should be scheduled against that height.

**Fix:** update the test to assert `Some(3_543_405)` and add an `nu7` boundary case like the testnet test has. Correct the `Cargo.toml` comment. Add `cargo test --workspace` to `rust-checks.yml`.

### 🟠 H1. High (Security): `derivationVersion` can be changed by the dApp without consent

**Where:** `derivationVersion` lives in the same Snap state that [index.tsx:63](packages/snap/src/index.tsx#L63) (`setSnapStete`) lets any allowed origin overwrite **with no schema validation**. See also [setSnapState.tsx](packages/snap/src/rpc/setSnapState.tsx).

`completeMigration` deliberately asks for user confirmation before switching to v2. But a dApp (compromised, XSS'd, or any localhost page per B1) can skip that dialog entirely:

```js
invokeSnap({ method: 'setSnapStete', params: { ...state, derivationVersion: 2 } }) // or delete it → back to v1
```

Effects: the Snap silently switches which key it signs with and which UFVK it exports. Flipping to v2 before the sweep makes the wallet show **zero balance**. Flipping back hides v2 funds. This doesn't let an attacker steal funds directly, because `pczt_validate` still binds signing to the active key. But it defeats a consent gate the design relies on, and it's a cheap way to cause confusion or a denial of service against users. The same state also caused the accidental-wipe bug the branch patched with `...existing` in `useWebzjsActions.ts`. That patch is good, but it's defensive on the wrong side of the trust boundary.

**Fix (in the Snap, not the dApp):**
1. Keep `derivationVersion` in a **separate, Snap-only key**, or have `setSnapState` read the current value and **always preserve it**, ignoring whatever the caller sent.
2. Validate `setSnapStete` params with `superstruct`, the same way `signPczt` is validated, and reject unknown keys.

### 🟠 H2. High (Funds availability): the migration is not a full sweep, so funds can be stranded in the legacy account

**Where:** [useMigration.ts:17](packages/web-wallet/src/hooks/useMigration.ts#L17), [:70](packages/web-wallet/src/hooks/useMigration.ts#L70)

```ts
const MIGRATION_FEE_BUFFER = 20_000;
const sweepZats = spendableBalance - MIGRATION_FEE_BUFFER;   // then pczt_create(account, v2Addr, sweepZats)
```

1. `pczt_create` is a normal send. The ZIP-317 fee (usually 10,000 zats) comes out of the buffer, and **the rest (≈10,000 zats) returns as change to the v1 account**.
2. **Transparent funds:** `spendableBalance` is `confirmedShielded + confirmedUnshielded` ([useBalance.ts:68](packages/web-wallet/src/hooks/useBalance.ts#L68)), so it **includes** transparent value. But the proposal is built with `SpendPolicy::default()`, which sets no transparent spend policy, so transparent UTXOs most likely can't fund it. A user with any transparent balance asks for more than their shielded notes cover, and `pczt_create` fails with "insufficient balance". If it does somehow succeed, the transparent funds stay in v1. Please confirm the exact behaviour with a test.
3. **Pending notes** (`pending_change` / `pending_spendable`) aren't swept, and if the wallet hasn't loaded, `spendableBalance` falls back to the **cached** Snap balance ([useBalance.ts:104](packages/web-wallet/src/hooks/useBalance.ts#L104)). The sweep amount can therefore be stale.
4. If the account has many notes, the ZIP-317 fee can exceed 20,000 zats. `pczt_create` then fails, and the user can't migrate at all.

After `completeMigration`, the wallet only views v2, so anything left in v1 **disappears from the UI**. The comment says the dust is "recoverable later", but there is no UI path to do that. v1 is a raw-seed account that no other wallet can import, so the only way back is the H1 state hack.

**Fix:** sweep the **whole** balance with an exact fee: a "send max" proposal (`propose_send_max` / `SweepMax`-style in `zcash_client_backend` if available, otherwise compute the fee from the proposal and rebuild). Shield transparent funds first, and block migration while `pending_change` / `pending_spendable` > 0. Also keep a **"legacy account still has X ZEC"** indicator (view v1 with its UFVK) after the switch.

### 🟠 H3. High (Process): CI will fail on clippy

**Where:** [crates/webzjs-wallet/src/wallet.rs:768-850](crates/webzjs-wallet/src/wallet.rs#L768-L850) (7 instances)

The branch rewrote the prove/send paths and re-introduced `format!("…{:?}", e)`. `main` had just been cleaned up for this (`7b4a194 chore: make rustfmt and clippy pass on main`), and CI runs clippy with `-D warnings`. **Fix:** `cargo clippy --fix --lib -p webzjs-wallet`, which turns them into `{e:?}`.

### 🟡 M1. Medium: `completeMigration` commits the switch on *broadcast*, not on *mining*

**Where:** [useMigration.ts:120-128](packages/web-wallet/src/hooks/useMigration.ts#L120-L128), [migrate.tsx:27](packages/snap/src/rpc/migrate.tsx#L27)

`pczt_send` returning success means lightwalletd accepted the transaction, not that it was mined. If it expires or gets dropped, the funds stay in v1 but the wallet has switched to an empty v2. Also, if the user declines the final dialog, the message says *"Re-run the migration to finish switching"*. Re-running would try **another sweep** of v1, which is now nearly empty, so it fails on insufficient balance before it ever reaches `completeMigration`. The user is stuck.

**Fix:** wait for the sweep txid to reach ≥1 confirmation (poll `get_transaction_history` / tx status) before calling `completeMigration`. Persist "sweep txid pending" so a reload can resume. Add a separate "Finish switching" action that only calls `completeMigration`.

### 🟡 M2. Medium (Security): the Snap doesn't recognise its own portable address in the sweep dialog

**Where:** [useMigration.ts:83](packages/web-wallet/src/hooks/useMigration.ts#L83) → generic `signPczt`

The destination is fetched by the dApp (`getPortableAddress`) and then passed back to the Snap as an ordinary payment. Under the v1 key, the v2 output isn't "ours", so the dialog shows a generic **"Pays u1…"**. A compromised dApp could swap in an attacker's address. The user would see an almost identical long `u1…` string with no indication of whether it's their own portable account. That is exactly the spoofing class this Snap was hardened against.

**Fix:** in `signPczt`, derive `UFVK_v2` inside the Snap and mark outputs it can decrypt as **"✓ Your portable account"**. Better still, add a dedicated `signMigration` RPC that **rejects** any PCZT whose non-change outputs aren't all to `UFVK_v2`, and use a migration-specific dialog.

### 🟡 M3. Medium (Supply chain): `zcash_client_memory` tracks a moving branch

**Where:** [Cargo.toml:41](Cargo.toml#L41)

`branch = "feat/snap-nu7"`. `Cargo.lock` pins `b4c8f0d`, but any `cargo update` silently pulls whatever is pushed to that branch. Commit `d22fe76` says "Depend … by git revision" and pinned a `rev` on a personal fork (`ETIM-PAUL/zcash_client_memory`); `c045717` then replaced that with a branch reference. This crate holds the wallet database, so it's security-relevant.

**Fix:** `rev = "b4c8f0d33c65c5bab4155ddeba4f201ea2d28c43"`, or a tag. Make sure the referenced commit is on `red-dev-inc` and reviewed. When squashing, avoid leaving the personal-fork URL in history.

### 🟢 L1. Low: `getPortableAddress` returns an address without user consent

[migrate.tsx:12](packages/snap/src/rpc/migrate.tsx#L12). Any allowed origin can silently learn the v2 receiving address. That's less sensitive than the UFVK, but it's a stable identifier linked to this MetaMask user, and every other identity-revealing RPC here asks for consent. Consider gating it, or returning it only as part of the migration flow (see M2).

### 🟢 L2. Low: wrong error variant in `get_unified_address`

[keys.rs:201](crates/webzjs-keys/src/keys.rs#L201) maps a unified-address failure to `Error::TransparentAddressDerivation`. That will mislead debugging. Add an `AddressDerivation` variant, or reuse `KeyEncoding`.

### 🟢 L3. Low: new TypeScript error. The web-wallet `SnapState` type wasn't updated

[AccountSummary.tsx:31](packages/web-wallet/src/pages/AccountSummary.tsx#L31) reads `snapState?.derivationVersion`, but `packages/web-wallet/src/types/snap.ts` has no such field. Only the Snap's own `types.ts` was updated. Add `derivationVersion?: 1 | 2`.

### 🟢 L4. Low: `pczt_prove` / `pczt_send` now need an Orchard circuit version even when there's no Orchard bundle

[wallet.rs:770](crates/webzjs-wallet/src/wallet.rs#L770), [:849](crates/webzjs-wallet/src/wallet.rs#L849). The function errors for branches with no Orchard revision, even for a transparent- or Sapling-only PCZT. This is harmless on today's networks. Computing the version lazily inside `if requires_orchard_proof() || requires_ironwood_proof()` would be more correct.

### 🟢 L5. Low: the export dialogs don't show the requesting origin

`exportZcashSecret` and `completeMigration` don't display `origin`, unlike `signPczt` and `getViewingKey`. Pass `origin` through from `onRpcRequest` and show it. This matters more once B1 is fixed and there's more than one origin.

### 🟢 L6. Low: please confirm trailers-only *error* statuses still come through

The vendored patch ends the body cleanly when `grpc-status` is present in the headers. It needs a test that a trailers-only response with `grpc-status ≠ 0` still becomes a `tonic::Status` error and isn't read as an empty success. Tonic normally checks header status, but please add a regression test for it.

### ⚪ Nits
- [getSeed.ts:54](packages/snap/src/utils/getSeed.ts#L54): `getSeed(version = LEGACY)` makes the default silently v1. Every call site now passes the version explicitly, so **drop the default**. That makes a forgotten argument a type error instead of a wrong key.
- The secret material (mnemonic string, seed `Vec<u8>`) isn't zeroized. JS strings can't be zeroized anyway, but on the Rust side `secrecy`/`zeroize` are already dependencies and could wrap the seed.
- `exportZcashSecret` names third-party wallets ("Zkool or Zodl") in user-facing copy. Check that these names are correct and intended.
- `useWebzjsActions.ts:372` and `:501` both declare `MAX_SYNC_ROUNDS = 20`. Hoist it to a shared constant.

---

## 4. What's good

- **Backward-compatible key versioning:** if no `derivationVersion` is stored, the Snap uses v1. Existing users are never silently switched, and both derivations come from the same entropy. This is the right way to do it.
- **The secret is never returned to the dApp:** `exportZcashSecret` reveals it only inside a MetaMask dialog (`Copyable sensitive`) and returns `true`/`false`.
- **Standards compliance is tested:** there are BIP-39 vector, determinism and v1≠v2 tests.
- **Upgrade logic comes from consensus data:** `chain_params.rs` uses `orchard_protocol_revision()` instead of string-matching branch IDs, and has good boundary tests. It also fixes a latent bug: `main`'s `_ => FixedPostNu6_2` fallback would have built **invalid proofs under NU7**.
- **Proving is per bundle:** `requires_orchard_proof()` / `requires_ironwood_proof()` are checked separately.
- **Exact `=` pins on crates.io releases** replace git `[patch]` overrides, which means verifiable checksums in `Cargo.lock`.
- **The vendoring is well documented:** `VENDORED.md` covers why, the exact diff, the upstream issue/PR, and how to remove it. The code is byte-identical to upstream apart from the patch.
- **The spoofing protections are intact:** all 10 spoof cases and the FVK-plant case still pass after the crate bump.
- **Serde compatibility:** `#[serde(default)]` on the new balance and summary fields means older persisted wallets still load, and there's a test for it.

---

## 5. Changes not needed for the NU7 port + portable keys, which can be reverted or split out

| Change | Location | Recommendation |
|---|---|---|
| Localhost origins + mismatched shasum in the manifest | `packages/snap/snap.manifest.json` | **Revert** (B1). Dev-only artefact of `yarn dev`. |
| Error-format churn `{e:?}` → `{:?}", e` | `crates/webzjs-wallet/src/wallet.rs` | **Revert to `main`'s style** (H3). It's a regression, not a change. |
| `MAINNET_LIGHTWALLETD_PROXY` "back-compat alias" | [constants.ts:16](packages/web-wallet/src/config/constants.ts#L16) | **Remove.** No remaining imports in `packages/web-wallet`. The only other match is a separate local constant in `e2e-tests/src/index.js`. |
| Incremental sync loop rewrite ("reliable sync"): `MAX_SYNC_ROUNDS`, backoff, early `return` on tip-fetch failure | `useWebzjsActions.ts:341-414` | **Split into its own MR.** It's unrelated to keys or NU7, changes sync behaviour for all users, and deserves its own review and test. |
| Testnet build switch (`NETWORK` env in the Snap and web-wallet) | `snap.config.ts`, `snap/src/config.ts`, `constants.ts`, `WebzjsContext.tsx` | **Split out (keep).** Valuable for QA, but not needed for the feature. Note that since NU7 now has a mainnet height (B2), testnet is no longer the only place NU7 runs. |
| Vendored `tonic-web-wasm-client` + `[patch.crates-io]` + workspace `exclude` | `vendor/`, `Cargo.toml` | **Move it with the testnet MR.** Per `VENDORED.md`, only testnet lightwalletd v0.5.4 needs it, and mainnet v0.5.3 works with upstream. That removes ~1,600 lines of third-party code from this MR. Keep it if the mainnet proxy is expected to upgrade to v0.5.4 soon. |

**Required and should stay:** the crate bumps and API adaptations (`from_receivers` 5-arg, `p2pkh()`, `expsk()`, RNG arguments, `BundlePadding`, `WalletClock`), `chain_params.rs`, `balance.rs` + Ironwood balance in JS, `next_ironwood_subtree_index`, the `KeyEncoding`/`Bip39` error variants, `getrandom04`/`rand10` (needed by the new crates on wasm32), the Snap v1/v2 derivation, `exportSecret.tsx`, `migrate.tsx`, `useMigration.ts`, and the `...existing` state-merge fix.

---

## 6. Professionalism and hygiene

- **Commit structure:** `c045717` ("portable keys, v1->v2 migration, final NU7 crates, reliable sync") mixes four concerns in 754 lines, and its message body is empty. Split it to match §1 (A / B / C / D) and write bodies explaining the *why*, especially for the key-derivation change, which affects user funds.
- **Docs:** there is no README or guide update for the 3 new RPC methods, the `NETWORK` build flag, the migration flow, or the "this is NOT your MetaMask SRP" model. Snap integrators and support staff need this.
- **Tests:** there are no TS tests for the new Snap code (`getSeed` v1/v2, `exportZcashSecret` never returning the secret, `completeMigration` declining) or for `useMigration`. The repo already has `jest` (Snap) and `vitest` (web-wallet) set up.
- **E2E:** `packages/e2e-tests` still targets `zcash-mainnet.chainsafe.dev` and wasn't touched.
- **Release:** a Snap source change means a version bump (`1.0.2` → `1.1.0`), a new shasum, and users re-approving the Snap. Add a changelog entry that calls out the migration.

---

## 7. Merge checklist

- [ ] **B1** Manifest reset to prod origins + correct shasum
- [ ] **B2** Mainnet NU7 test/comment fixed; `cargo test --workspace` added to CI
- [ ] **H1** `derivationVersion` protected in the Snap; `setSnapStete` schema-validated
- [ ] **H2** Migration sweeps the full balance (exact fee, transparent + pending handled) and shows a residual v1 balance
- [ ] **H3** Clippy clean with CI flags
- [ ] **M1** Switch committed after confirmation; resumable; separate "finish switching" action
- [ ] **M2** Snap labels or enforces the portable destination
- [ ] **M3** `zcash_client_memory` pinned by `rev`
- [ ] Sync rewrite and testnet/vendor work split into separate MRs (§5)
- [ ] Unused alias removed; L2–L5 addressed
- [ ] Docs, TS tests, Snap version bump + changelog
- [ ] Manual test on testnet: v1 wallet with Orchard + Ironwood + transparent + pending funds → migrate → export phrase → import into a second wallet → balances match
