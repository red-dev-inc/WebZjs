# Known Security Issues

Status as of 2026-11-09, branch `feat/nu7-portable-keys`. This list covers the whole repository (the Rust crates, the MetaMask Snap, the web wallet and the CI workflows), not only the changes on this branch.

The threat model follows the Snap's own design: the Snap holds the seed and is the trust boundary. The dApp origin (`https://webzjs.red.dev`) and lightwalletd servers are **untrusted**. The Snap must never sign anything it has not checked itself and shown to the user.

| # | Issue | Severity | Status |
|---|-------|----------|--------|
| 1 | Zero-value spends and outputs with no `rcv` get past PCZT checks, so the user unknowingly signs away funds | **High** | Open |
| 2 | Transparent outputs with non-standard scripts are signed but labelled "refused" | Low | Open |
| 3 | `setSnapStete` overwrites Snap state without confirmation | Low | Open |
| 4 | Localhost origins are committed in `snap.manifest.json` | Low (release process) | Open |

---

## 1. Zero-value spends and outputs with no `rcv` get past PCZT checks (High)

**Where**

- `crates/webzjs-keys/src/pczt_describe.rs:269`, `:289`, `:296`, `:257-258` (`analyze_orchard_like_bundle`, used for both Orchard and Ironwood)
- `crates/webzjs-keys/src/pczt_describe.rs:486-511` (Sapling, same pattern)
- `crates/webzjs-keys/src/pczt_sign.rs:69-110` (which spends get signed)
- Reached from `packages/snap/src/rpc/signPczt.tsx:104` (validate) and `:233` (sign)

**What's wrong**

The analyzer assumes any spend or output whose declared value is `Some(0)` is dummy padding, and skips every check on it:

- Spends: it skips `verify_nullifier`, the foreign-input flag and the `total_in` sum.
- Outputs: it skips `verify_note_commitment`, the display and the `total_out` sum.
- An action that is zero on both sides is also left out of the ZIP-317 action count, so the fee check does not move.

The only thing that ties a declared value to the real one is the value commitment `cv_net`. The check `verify_cv_net()` (`:289`) only treats `VerifyError::InvalidValueCommitment` as tampering. If `rcv` is left out, orchard 0.16.0 (`src/pczt/verify.rs:56-71`) returns `MissingValueCommitTrapdoor` before it compares anything, and the analyzer accepts that silently.

Signing doesn't catch it either:

- `pczt_sign` signs every spend whose caller-supplied `zip32_derivation` carries our seed fingerprint. It does not check whether the validator verified that spend.
- orchard's `Spend::sign` only checks `rk == ask.randomize(alpha)`. The dApp knows `ak` from the UFVK and picks `alpha`.
- The pczt Signer's own nullifier check (`pczt-0.10.0/src/roles/signer/mod.rs:496-506`) treats `MissingRecipient` as OK, so leaving out the recipient gets past it.
- The shielded sighash covers only the effects (nullifier, `rk`, `cv_net`, `cmx`, value balance). It does not cover the declared values or `rcv`, so these can be filled in after signing.

**How it can be exploited**

The attacker controls the allowed origin, for example through XSS on or a compromise of `webzjs.red.dev`.

1. Build a PCZT with one honest action: a small payment (such as 0.001 ZEC) that matches `signDetails`.
2. Add a hidden action:
   - Spend the victim's largest note, with value V. Use the real nullifier, `rk` and `alpha`, set `fvk` to the victim's FVK, include a `zip32_derivation` with the victim's seed fingerprint, declare `value = Some(0)` and leave out the recipient.
   - Output a value-V note to the attacker, with the real `cmx` and declared `value = Some(0)`.
   - Leave out `rcv`. `cv_net` commits to the true net value, which is 0.
3. `pczt_validate` passes, and the dialog shows only the 0.001 ZEC payment. The user approves.
4. The Snap returns a valid spend-authorization signature for the hidden action.
5. Offline, the attacker fills in the true values, `rcv` and the witness, then creates the Orchard proof and binding signature. This needs only the FVK, the note, the Merkle path and `alpha`. The attacker broadcasts the transaction and takes the note.

This works for both Orchard and Ironwood. The Sapling code has the same skips, but proving a Sapling spend offline needs `nsk`, which no Snap RPC exposes. So Sapling is probably not exploitable by someone who only controls the origin, but it should get the same fix. Transparent inputs are not affected, because ZIP-244 commits to their amounts and scripts.

**Fix**

1. On every action, in both the Orchard-like and Sapling loops, require `verify_cv_net()` / `verify_cv()` to return `Ok(())`. Treat any error as a hard reject, including `MissingValueCommitTrapdoor` and `MissingValue`. Honest builders always set `rcv`, so valid PCZTs keep working.
2. A declared `Some(0)` should not count as proof of padding. Zero-value spends should still pass `verify_nullifier` against their dummy `fvk`, and zero-value outputs should still pass `verify_note_commitment`.
3. In `pczt_sign`, only sign spend indices that the analyzer confirmed as ours, meaning `verify_nullifier(Some(our_fvk))` passed and the value was counted. Reject any spend that carries our seed fingerprint but wasn't counted. Real dummy spends are signed with their own `dummy_sk` and never need our `ask`.
4. Add a regression fixture to `crates/webzjs-keys/tests/spoof_pczt.rs` for a zero-value spend and output with `rcv` left out.

---

## 2. Transparent outputs with non-standard scripts are signed but labelled "refused" (Low)

**Where:** `packages/snap/src/rpc/signPczt.tsx` (`shortAddr`), with the transparent output handling in `crates/webzjs-keys/src/pczt_describe.rs`

A transparent output whose script is neither P2PKH nor P2SH gets `recipient = None` and `verified = true`. The dialog shows it as "(unrecoverable — refused)", but it is still signed. The amount is shown and counted in "Total sent", so the user isn't hiding value from themselves, but the label is misleading.

**Fix:** reject PCZTs that have such outputs, or change the label so it is accurate (for example, "non-standard script").

---

## 3. `setSnapStete` overwrites Snap state without confirmation (Low)

**Where:** `packages/snap/src/index.tsx` (the `setSnapStete` handler)

The allowed origin can replace the whole Snap state without any user prompt or schema check. That includes `derivationVersion`, which means the confirmation dialog in `completeMigration` can be skipped. The impact is that funds look hidden or lost, because the wallet shows the wrong account. The funds are not stolen.

**Fix:** check incoming state against a schema, and remove security-relevant fields such as `derivationVersion`, so that only `completeMigration` can set them.

---

## 4. Localhost origins are committed in `snap.manifest.json` (Low, release process)

**Where:** `packages/snap/snap.manifest.json`, the `endowment:rpc.allowedOrigins` field

The committed manifest lists `http://localhost:3000` and `http://app-provider.localhost:3000` as allowed origins. `yarn build` runs `manifest:prod`, which strips them. The `check-snap-allowed-origins.yml` CI job also blocks merging to `main` while they are present. The gap is that `prepublishOnly` only runs `mm-snap manifest`, so publishing directly from this branch without `yarn build` would ship them.

**Fix:** run `yarn manifest:prod` before merging, and make `prepublishOnly` run the prod manifest step as well.

---

## Reviewed, no issue found

- **Snap RPC handlers** (`packages/snap/src/index.tsx`, `rpc/*`): the mnemonic is shown only in a Snap dialog and never returned to the dApp. Showing the viewing key requires confirmation. Entropy is validated in `getSeed.ts`.
- **v2 portable key derivation and migration:** deterministic, matches the test vectors, and uses the network setting consistently.
- **ZIP-321 parsing** (`crates/webzjs-requests`): a thin wrapper around `zip321`.
- **Secret logging:** no keys, seeds or mnemonics are logged in the Snap or the crates.
- **Web wallet:** no `dangerouslySetInnerHTML`, `innerHTML`, `eval` or dynamic `href`s. The lightwalletd proxies use HTTPS.
- **GitHub workflows:** no `pull_request_target` or `issue_comment` triggers, and no untrusted `${{ github.event.* }}` values used in `run:` steps.
- **Hardcoded secrets:** none found.
- **Vendored `tonic-web-wasm-client`:** only lightly reviewed. Nothing found.
