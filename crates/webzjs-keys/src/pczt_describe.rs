// Copyright 2024 ChainSafe Systems
// SPDX-License-Identifier: Apache-2.0, MIT

//! Trusted display + pre-sign validation for the dialog-spoofing fix.
//!
//! "Show only what you can prove, sign only what you showed."
//!
//! - [`pczt_describe`] (Layer A) recovers a [`PcztSummary`] **from the PCZT
//!   itself** + the user's UFVK, binding each displayed output to the note
//!   commitment that will actually be signed.
//! - [`pczt_validate`] (Layer B) refuses anything that doesn't balance, spends
//!   foreign inputs, or carries an unprovable output.
//!
//! See `Architecture/Snap Issue Resolution Plan - Dialog Spoofing & Key Derivation.md`
//! §1.4–1.5.

use crate::error::Error;
use crate::UnifiedFullViewingKey;
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::str::FromStr;
use wasm_bindgen::prelude::*;

use orchard::keys::{FullViewingKey as OrchardFvk, Scope};
use pczt::roles::verifier::Verifier;
use webzjs_common::{pool, MigrationSummary, Network, Pczt, PcztOutputSummary, PcztSummary};
use zcash_keys::address::{Address, UnifiedAddress};
use zcash_keys::encoding::AddressCodec;
use zcash_transparent::address::TransparentAddress;
use zcash_primitives::transaction::txid::{to_txid, TxIdDigester};
use zcash_transparent::keys::AccountPubKey;
use zcash_transparent::pczt::Bip32Derivation;
use zip32::AccountId;

/// Recover a human-verifiable summary of what a PCZT does.
///
/// The Snap renders THIS, never the caller-supplied `signDetails`.
///
/// # Arguments
/// * `network` - "main" or "test"
/// * `pczt` - the PCZT the dApp wants signed
/// * `ufvk` - the signer's Unified Full Viewing Key (for OVK/IVK recovery)
///
/// # Returns
/// A JSON [`PcztSummary`] (`{ network, outputs, total_in, total_out, fee }`).
#[wasm_bindgen]
pub fn pczt_describe(
    network: &str,
    pczt: &Pczt,
    ufvk: &UnifiedFullViewingKey,
) -> Result<JsValue, Error> {
    let summary = pczt_describe_inner(
        Network::from_str(network)?,
        pczt.clone().into(),
        ufvk.as_inner(),
    )?;
    serde_wasm_bindgen::to_value(&summary).map_err(|e| Error::PcztDescribe(e.to_string()))
}

/// Validate that a PCZT is safe to sign with this user's key.
///
/// Returns `Ok(())` only if every spend is the user's, value balances, and the
/// fee is sane. Any failure is a hard reject — this is what kills blind signing.
#[wasm_bindgen]
pub fn pczt_validate(
    network: &str,
    pczt: &Pczt,
    ufvk: &UnifiedFullViewingKey,
) -> Result<(), Error> {
    pczt_validate_inner(
        Network::from_str(network)?,
        pczt.clone().into(),
        ufvk.as_inner(),
    )
}

/// Compute the canonical transaction id (ZIP-244) of a PCZT from its effecting data alone.
///
/// The txid commits only to the transaction's effects (values, commitments, anchors, …), never to
/// its signatures or zk-proofs, so it is fixed from the moment the PCZT is constructed. That lets
/// the signer bind an approval to the exact transaction it is about to authorize, before the
/// untrusted page proves and broadcasts it. The hex matches the wallet's `hex::encode(txid.as_ref())`
/// so the Snap can compare it against the id the page later reports.
#[wasm_bindgen]
pub fn pczt_txid(pczt: &Pczt) -> Result<String, Error> {
    pczt_txid_inner(pczt.clone().into())
}

pub fn pczt_txid_inner(pczt: pczt::Pczt) -> Result<String, Error> {
    let data = pczt
        .into_effects()
        .map_err(|e| Error::PcztTxid(format!("could not extract effects: {e:?}")))?;
    let digests = data.digest(TxIdDigester);
    let txid = to_txid(data.version(), data.consensus_branch_id(), &digests)
        .ok_or_else(|| Error::PcztTxid("unsupported transaction version".to_string()))?;
    Ok(hex::encode(txid.as_ref()))
}

// ---------------------------------------------------------------------------
// Inner entry points: plain Rust (no wasm), so they can be unit-tested against
// crafted spoof PCZTs without a browser. See tests/spoof_pczt.rs.
// ---------------------------------------------------------------------------

/// Lower-bound marginal fee per logical action, in zatoshis. Uses the ZIP 2009
/// (ZIP-317 Rev 2) value so this floor accepts both pre- and post-reduction fees.
const MARGINAL_FEE: u64 = 1_000;
/// ZIP-317 grace: the conventional fee covers at least this many logical actions.
const GRACE_ACTIONS: u64 = 2;
/// Defense-in-depth ceiling: a fee more than this multiple of the ZIP-317
/// conventional minimum is treated as an attempt to drain funds via the fee and
/// is rejected even though ZIP-317 itself sets no upper bound.
const FEE_CEILING_MULTIPLE: u64 = 1_000;

/// The accumulated result of walking a PCZT's bundles. [`pczt_describe_inner`]
/// returns `summary`; [`pczt_validate_inner`] enforces the boolean invariants
/// plus value balance and the ZIP-317 fee band.
struct Analysis {
    summary: PcztSummary,
    /// A real (non-dummy) input was found that is not spendable under `ufvk`.
    foreign_input: bool,
    /// A real input or output had its `value` redacted, so the transaction
    /// cannot be balance-checked (the safe verdict is to refuse).
    value_missing: bool,
    /// A declared value disagreed with its value commitment (`cv` / `cv_net`),
    /// i.e. the cleartext numbers were tampered relative to what is signed.
    cv_mismatch: bool,
    /// A value-0 output failed its note-commitment check (the "hidden output" trick).
    output_commitment_mismatch: bool,
    /// A payment to someone else carries no `user_address`, or one that doesn't pay the
    /// output's real receiver — no verified recipient to show, so refuse.
    recipient_unverifiable: bool,
    /// A real output's `enc_ciphertext` did not decrypt to the signed note, so we cannot prove its
    /// recipient can detect the payment — refuse.
    ciphertext_unverifiable: bool,
    /// An output carries a non-text or unreadable memo we cannot faithfully display — refuse.
    memo_unsupported: bool,
    /// Lock time could not be determined (conflicting per-input requirements) — refuse.
    lock_time_undeterminable: bool,
    /// ZIP-317 logical action count, for the conventional-fee floor.
    logical_actions: u64,
}

/// Native core of [`pczt_describe`].
///
/// Walks the Orchard / Sapling / Transparent bundles with the [`Verifier`] role
/// (mirrors `pczt_sign.rs`) and, for every output, recomputes the note
/// commitment from the cleartext `(recipient, value, rseed)` carried in the
/// PCZT and checks it against the `cmx` / `cmu` that will be signed. That bind
/// is what ties the displayed numbers to the exact bytes signed — Layer A.3.
/// Transparent outputs are read directly from their `script_pubkey`.
pub fn pczt_describe_inner(
    network: Network,
    pczt: pczt::Pczt,
    ufvk: &zcash_keys::keys::UnifiedFullViewingKey,
) -> Result<PcztSummary, Error> {
    Ok(analyze(network, pczt, ufvk)?.summary)
}

/// Native core of [`pczt_validate`].
///
/// Layer B — "kill blind signing". Refuses the PCZT unless:
///   - every real spend is under this `ufvk` (no co-signing foreign inputs);
///   - every displayed output is commitment-bound (`verified`) — an unprovable
///     output is refused rather than shown as if attested;
///   - no declared value contradicts its value commitment;
///   - value balances (`total_in >= total_out`, no redacted values); and
///   - the fee sits within the ZIP-317 band (>= conventional minimum, and not
///     absurdly high).
///
/// Note: comparing against the dApp-supplied `signDetails` is the Snap glue
/// layer's job (it diffs these parsed values against the claim and rejects on
/// mismatch); this function attests to what the PCZT *itself* says.
pub fn pczt_validate_inner(
    network: Network,
    pczt: pczt::Pczt,
    ufvk: &zcash_keys::keys::UnifiedFullViewingKey,
) -> Result<(), Error> {
    let a = analyze(network, pczt, ufvk)?;

    if a.foreign_input {
        return Err(Error::PcztValidate(
            "PCZT spends an input that is not under this key".into(),
        ));
    }
    if a.value_missing {
        return Err(Error::PcztValidate(
            "PCZT has redacted input/output values; cannot verify the balance".into(),
        ));
    }
    if a.cv_mismatch {
        return Err(Error::PcztValidate(
            "a declared value does not match its value commitment".into(),
        ));
    }
    if a.output_commitment_mismatch {
        return Err(Error::PcztValidate(
            "an output's note commitment does not match its declared value; refusing to sign a \
             transaction with a hidden output"
                .into(),
        ));
    }
    if a.recipient_unverifiable {
        return Err(Error::PcztValidate(
            "a payment's recipient address could not be verified against the transaction; \
             refusing to sign"
                .into(),
        ));
    }
    if a.ciphertext_unverifiable {
        return Err(Error::PcztValidate(
            "a shielded output's ciphertext could not be verified; the recipient may be unable \
             to detect the payment, refusing to sign"
                .into(),
        ));
    }
    if a.memo_unsupported {
        return Err(Error::PcztValidate(
            "an output carries a non-text memo that cannot be displayed for review; refusing to \
             sign an unreadable payload"
                .into(),
        ));
    }
    // Zero expiry never expires: the signed tx could be withheld and broadcast later.
    if a.summary.expiry_height == 0 {
        return Err(Error::PcztValidate(
            "transaction expiry is disabled (expiry height 0); it would never expire, refusing \
             to sign"
                .into(),
        ));
    }
    // Undeterminable lock time (conflicting requirements) → unextractable tx; refuse.
    if a.lock_time_undeterminable {
        return Err(Error::PcztValidate(
            "transaction lock time cannot be determined (conflicting input lock requirements), \
             refusing to sign"
                .into(),
        ));
    }
    // webzjs never sets a lock time; refuse any nonzero committed value.
    if a.summary.lock_time != 0 {
        return Err(Error::PcztValidate(format!(
            "transaction has a nonzero lock time ({}) that could delay it, refusing to sign",
            a.summary.lock_time
        )));
    }
    if let Some(unprovable) = a.summary.outputs.iter().find(|o| !o.verified) {
        return Err(Error::PcztValidate(format!(
            "refusing: {} output is not commitment-bound (unprovable)",
            unprovable.pool
        )));
    }

    let total_in = a.summary.total_in;
    let total_out = a.summary.total_out;
    if total_out > total_in {
        return Err(Error::PcztValidate(format!(
            "value does not balance: outputs {total_out} exceed inputs {total_in}"
        )));
    }
    let fee = total_in - total_out;

    let min_fee = MARGINAL_FEE.saturating_mul(GRACE_ACTIONS.max(a.logical_actions));
    if fee < min_fee {
        return Err(Error::PcztValidate(format!(
            "fee {fee} is below the ZIP-317 conventional minimum {min_fee}"
        )));
    }
    let max_fee = min_fee.saturating_mul(FEE_CEILING_MULTIPLE);
    if fee > max_fee {
        return Err(Error::PcztValidate(format!(
            "fee {fee} is implausibly high (> {max_fee}); refusing to sign"
        )));
    }

    Ok(())
}

/// Encode an Orchard receiver as a Unified Address string for display.
fn encode_orchard(network: &Network, addr: &orchard::Address) -> Option<String> {
    UnifiedAddress::from_receivers(Some(*addr), None, None, None, None).map(|ua| ua.encode(network))
}

/// Encode a Sapling receiver as a Unified Address string for display.
fn encode_sapling(network: &Network, addr: &sapling::PaymentAddress) -> Option<String> {
    UnifiedAddress::from_receivers(None, Some(*addr), None, None, None).map(|ua| ua.encode(network))
}

/// Decode a claimed recipient address into its per-pool receiver encodings, matching
/// exactly how `pczt_describe` encodes output recipients. Lets the signing dialog verify
/// the site's claimed recipient against the PCZT's real outputs instead of trusting a
/// plain string. Returns a JSON object `{orchard, sapling, transparent}` (null if absent).
#[wasm_bindgen]
pub fn decode_address_receivers(network: &str, address: &str) -> Result<String, Error> {
    let net = Network::from_str(network)?;
    let addr = Address::decode(&net, address)
        .ok_or_else(|| Error::KeyDecoding("could not decode recipient address".into()))?;
    let (orchard, sapling, transparent) = match addr {
        Address::Unified(ua) => (
            ua.orchard().and_then(|a| encode_orchard(&net, a)),
            ua.sapling().and_then(|a| encode_sapling(&net, a)),
            ua.transparent().map(|a| a.encode(&net)),
        ),
        Address::Sapling(a) => (None, encode_sapling(&net, &a), None),
        Address::Transparent(a) => (None, None, Some(a.encode(&net))),
        _ => (None, None, None),
    };
    // Address encodings are bech32m/base58 (no quotes or backslashes), so direct
    // interpolation is safe.
    let field = |v: &Option<String>| match v {
        Some(s) => format!("\"{s}\""),
        None => "null".to_string(),
    };
    Ok(format!(
        "{{\"orchard\":{},\"sapling\":{},\"transparent\":{}}}",
        field(&orchard),
        field(&sapling),
        field(&transparent),
    ))
}

// Each output's `user_address` holds the address the user entered. These helpers confirm
// it pays the output's real (commitment-bound) receiver, so the Snap can show it to compare.

/// True iff `user_address` decodes to an address whose Orchard receiver is `recipient`.
fn user_address_pays_orchard(
    network: &Network,
    user_address: &str,
    recipient: &orchard::Address,
) -> bool {
    matches!(
        Address::decode(network, user_address),
        Some(Address::Unified(ua)) if ua.orchard() == Some(recipient)
    )
}

/// True iff `user_address` decodes to an address whose Sapling receiver is `recipient`.
fn user_address_pays_sapling(
    network: &Network,
    user_address: &str,
    recipient: &sapling::PaymentAddress,
) -> bool {
    match Address::decode(network, user_address) {
        Some(Address::Unified(ua)) => ua.sapling() == Some(recipient),
        Some(Address::Sapling(a)) => *a == *recipient,
        _ => false,
    }
}

/// Longest memo we surface to the dialog; longer text is marked as truncated, never silently cut.
const MEMO_DISPLAY_CAP: usize = 200;

/// Outcome of decoding a memo for the trusted display.
enum MemoDisplay {
    /// Empty memo: no row to show, not an error.
    None,
    /// Displayable text (sanitized, and marked when truncated).
    Text(String),
    /// Non-text or unreadable memo we cannot faithfully display, so the signer can't vet it.
    Unsupported,
}

/// Decode a memo for display. Text is sanitized for one line (control chars fold to spaces, so a
/// crafted memo can't forge extra dialog rows) and marked when over the cap; a non-text or
/// unreadable memo is `Unsupported` so the signer is never shown a hidden payload as "no memo".
fn decode_memo(memo: &[u8; 512]) -> MemoDisplay {
    match zcash_protocol::memo::Memo::from_bytes(&memo[..]) {
        Ok(zcash_protocol::memo::Memo::Empty) => MemoDisplay::None,
        Ok(zcash_protocol::memo::Memo::Text(text)) => {
            let cleaned: String = text
                .to_string()
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
            let s = cleaned.trim();
            let total = s.chars().count();
            if total == 0 {
                MemoDisplay::None
            } else if total > MEMO_DISPLAY_CAP {
                let shown: String = s.chars().take(MEMO_DISPLAY_CAP).collect();
                MemoDisplay::Text(format!(
                    "{shown}… (truncated; full memo is {total} characters)"
                ))
            } else {
                MemoDisplay::Text(s.to_string())
            }
        }
        // Future/Arbitrary bytes, or a malformed text memo: not safely displayable.
        _ => MemoDisplay::Unsupported,
    }
}

/// Prove the ciphertext decrypts to the signed note (recipient can detect it) + return its memo;
/// `None` = tampered → refuse. Own outputs via IVK (Sender leaves change no OVK), else external OVK.
fn recover_orchard_memo(
    action: &orchard::pczt::Action,
    ofvk: &OrchardFvk,
    bundle_version: orchard::bundle::BundleVersion,
) -> Option<[u8; 512]> {
    for scope in [Scope::External, Scope::Internal] {
        let ivk = orchard::keys::PreparedIncomingViewingKey::new(&ofvk.to_ivk(scope));
        if let Ok(Some((_note, _addr, memo))) = action.decrypt_output_with_ivk(&ivk, bundle_version)
        {
            return Some(memo);
        }
    }
    match action.recover_output_with_ovk(&ofvk.to_ovk(Scope::External), bundle_version) {
        Ok(Some((_note, _addr, memo))) => Some(memo),
        _ => None,
    }
}

/// Sapling [`recover_orchard_memo`]: rebuild the `OutputDescription` (recovery ignores the zk-proof,
/// so a placeholder stands in) then check own outputs by IVK and external payments by OVK.
fn recover_sapling_memo(
    output: &sapling::pczt::Output,
    dfvk: &sapling::zip32::DiversifiableFullViewingKey,
) -> Option<[u8; 512]> {
    let zkproof = output.zkproof().unwrap_or([0u8; 192]);
    let desc = sapling::bundle::OutputDescription::from_parts(
        output.cv().clone(),
        *output.cmu(),
        output.ephemeral_key().clone(),
        *output.enc_ciphertext(),
        *output.out_ciphertext(),
        zkproof,
    );
    for scope in [Scope::External, Scope::Internal] {
        let ivk = sapling::keys::PreparedIncomingViewingKey::new(&dfvk.to_ivk(scope));
        if let Some((_note, _addr, memo)) = sapling::note_encryption::try_sapling_note_decryption(
            &ivk,
            &desc,
            sapling::note_encryption::Zip212Enforcement::On,
        ) {
            return Some(memo);
        }
    }
    sapling::note_encryption::try_sapling_output_recovery(
        &dfvk.to_ovk(Scope::External),
        &desc,
        sapling::note_encryption::Zip212Enforcement::On,
    )
    .map(|(_note, _addr, memo)| memo)
}

/// True iff this Orchard spend is recoverable under `ofvk`.
///
/// Attribution is made **only** via the nullifier bind: [`verify_nullifier`]
/// reconstructs the full note from the spend's `(recipient, value, rho, rseed)`
/// and checks both that `ofvk` scopes the recipient *and* that the note's
/// nullifier matches the one published in the action. That cryptographically
/// ties the exact note to our `nk`.
///
/// We deliberately do **not** fall back to comparing the spend's `fvk` field
/// against `ofvk`. That field is attacker-suppliable: a malicious PCZT can
/// "plant" the victim's FVK bytes onto a foreign note (with an intact but
/// foreign recipient, or with the recipient redacted), which a byte-comparison
/// fallback would then mis-attribute to the victim — defeating the
/// foreign-input check that is the core invariant of [`pczt_validate_inner`].
/// See `SECURITY_REPORT.md` Finding 1. A genuinely redacted spend cannot be
/// proven or signed by us anyway, and its missing `value` independently trips
/// the `value_missing` reject, so dropping the fallback loses no legitimate
/// case. Without an Orchard FVK we cannot attribute the spend at all.
///
/// [`verify_nullifier`]: orchard::pczt::Spend::verify_nullifier
fn orchard_spend_is_ours(spend: &orchard::pczt::Spend, ofvk: Option<&OrchardFvk>) -> bool {
    let Some(ofvk) = ofvk else { return false };
    spend.verify_nullifier(Some(ofvk)).is_ok()
}

/// Walk an Orchard-shaped bundle — either the Orchard pool or the NU6.3 Ironwood
/// pool, which reuses the identical action/key/receiver shape — accumulating
/// value, attribution, tampering flags, and one display row per real output into
/// the shared accumulators. Returns this bundle's ZIP-317 logical-action count.
///
/// Ironwood is deliberately walked by the SAME code as Orchard: the whole point
/// of the spoofing fix is that display and gate cannot diverge, and giving the
/// two pools separate walks would reintroduce exactly that risk. `pool` is the
/// only per-pool input, and it only tags the output row.
#[allow(clippy::too_many_arguments)]
fn analyze_orchard_like_bundle(
    bundle: &orchard::pczt::Bundle,
    pool: &str,
    network: &Network,
    ofvk: Option<&OrchardFvk>,
    outputs: &mut Vec<PcztOutputSummary>,
    total_in: &mut u64,
    pool_in: &mut u64,
    total_out: &mut u64,
    foreign_input: &mut bool,
    value_missing: &mut bool,
    cv_mismatch: &mut bool,
    output_commitment_mismatch: &mut bool,
    recipient_unverifiable: &mut bool,
    ciphertext_unverifiable: &mut bool,
    memo_unsupported: &mut bool,
) -> u64 {
    // Orchard pool (any protocol version) uses the Orchard note-encryption domain; Ironwood its own.
    let bundle_version = if pool == pool::IRONWOOD {
        orchard::bundle::BundleVersion::ironwood_v3()
    } else {
        orchard::bundle::BundleVersion::orchard_v3()
    };
    // ZIP-317 logical actions, excluding fully-dummy padding the builder inserts
    // (both spend and output value 0). Such padding is invisible in the display
    // yet would otherwise inflate the fee band — see SECURITY_REPORT.md Finding 2.
    // A real spend OR a real output makes an action count; counting only the spend
    // would wrongly drop output-only actions (dummy spend + real output).
    let n_actions = bundle
        .actions()
        .iter()
        .filter(|action| {
            action.spend().value().map(|v| v.inner()) != Some(0)
                || action.output().value().map(|v| v.inner()) != Some(0)
        })
        .count() as u64;

    for action in bundle.actions() {
        let spend = action.spend();
        let output = action.output();

        // --- spend side ---
        // Attribute every spend by nullifier incl. value 0 (never by the declared value) — a hidden value-0 spend is refused.
        let is_ours = orchard_spend_is_ours(spend, ofvk);
        match spend.value().map(|v| v.inner()) {
            // Redacted value: cannot balance; refuse (and flag foreign if not ours).
            None => {
                *value_missing = true;
                if !is_ours {
                    *foreign_input = true;
                }
            }
            // Dummy adds 0, a real spend of ours adds its value, an unattributable one is refused.
            Some(v) => {
                if is_ours {
                    *total_in = total_in.saturating_add(v);
                    *pool_in = pool_in.saturating_add(v);
                } else {
                    *foreign_input = true;
                }
            }
        }

        // The value commitment binds the declared values to what is signed. Any failure —
        // a mismatch, or a missing `rcv`/value that leaves it uncheckable — is a hard reject,
        // so a hidden value-0 spend can't move real value past the display into the fee.
        if action.verify_cv_net().is_err() {
            *cv_mismatch = true;
        }

        // --- output side ---
        // Bind every output to its signed cmx regardless of declared value — a hidden value-0 output (real cmx) is refused.
        match output.value().map(|v| v.inner()) {
            // Redacted value: refuse (don't push a misleading 0-ZEC row).
            None => {
                *value_missing = true;
            }
            Some(0) => {
                // Genuine padding verifies; a tampered value-0 output is refused. Not shown either way.
                if output.verify_note_commitment(spend).is_err() {
                    *output_commitment_mismatch = true;
                }
            }
            Some(value) => {
                // Bind the displayed (recipient, value) to the signed cmx.
                let verified = output.verify_note_commitment(spend).is_ok();
                let recipient = output
                    .recipient()
                    .as_ref()
                    .and_then(|a| encode_orchard(network, a));
                let scope = output
                    .recipient()
                    .as_ref()
                    .and_then(|a| ofvk.and_then(|k| k.scope_for_address(a)));
                let is_change = scope == Some(Scope::Internal);
                let is_ours = scope.is_some();
                // Surface the address only when verified to pay this output's real receiver;
                // an exempt (ours) output shows nothing, an unverifiable one is refused.
                let user_address = if is_ours {
                    None
                } else {
                    let ua = output.user_address().clone();
                    let ok = match (output.recipient().as_ref(), ua.as_deref()) {
                        (Some(r), Some(s)) => user_address_pays_orchard(network, s, r),
                        _ => false,
                    };
                    if ok {
                        ua
                    } else {
                        *recipient_unverifiable = true;
                        None
                    }
                };
                // Prove the recipient can detect this output and surface its memo; an undecryptable
                // ciphertext is refused.
                let memo = match ofvk.and_then(|k| recover_orchard_memo(action, k, bundle_version))
                {
                    Some(m) => match decode_memo(&m) {
                        MemoDisplay::None => None,
                        MemoDisplay::Text(s) => Some(s),
                        MemoDisplay::Unsupported => {
                            *memo_unsupported = true;
                            None
                        }
                    },
                    None => {
                        *ciphertext_unverifiable = true;
                        None
                    }
                };
                *total_out = total_out.saturating_add(value);
                outputs.push(PcztOutputSummary {
                    pool: pool.into(),
                    recipient,
                    user_address,
                    value,
                    memo,
                    is_change,
                    is_ours,
                    verified,
                });
            }
        }
    }

    n_actions
}

/// The BIP-44 account this Snap derives keys for (Zcash Snap convention: account 0).
const SNAP_ACCOUNT: u32 = 0;

/// True iff some key that can authorize a transparent coin re-derives from our
/// transparent account FVK at its declared BIP-32 path **and** hashes to the exact
/// address on the coin (`addr`).
///
/// This is the transparent analogue of the shielded nullifier check, and it is
/// **viewing-key-only** — it needs no seed. For each `(pubkey, derivation)` the PCZT
/// records, we re-derive the pubkey from our account FVK at the claimed path; the
/// bind is "our FVK genuinely produces this pubkey, and the coin pays to its
/// address." The `seed_fingerprint` recorded alongside the path is an *unverified
/// hint* and is deliberately ignored — a malicious dApp can put anything there, so
/// it must never be the basis for attribution.
///
/// Returns `false` when the UFVK carries no transparent component (`tfvk == None`):
/// that key genuinely cannot see this pool, so the safe verdict is "not ours".
fn transparent_addr_is_ours(
    network: &Network,
    tfvk: Option<&AccountPubKey>,
    addr: &TransparentAddress,
    bip32_derivation: &BTreeMap<[u8; 33], Bip32Derivation>,
) -> bool {
    let Some(tfvk) = tfvk else { return false };
    let Ok(account) = AccountId::try_from(SNAP_ACCOUNT) else {
        return false;
    };
    bip32_derivation.iter().any(|(claimed_pk, deriv)| {
        match tfvk.derive_pubkey_at_bip32_path(network, account, deriv.derivation_path()) {
            Ok(pk) => {
                &pk.serialize() == claimed_pk && TransparentAddress::from_pubkey(&pk) == *addr
            }
            Err(_) => false,
        }
    })
}

/// Recognize a NU6.3 Path-A migration (ZIP 318 "Migrate Immediately") from the
/// per-output summary. Returns `Some` iff the PCZT creates any Ironwood output —
/// i.e. it moves value into the Ironwood pool. In the current Path-A-only world
/// (no Ironwood scanning/spending yet), an Ironwood output can only be a
/// migration, so this recognition is exact; when Ironwood-to-Ironwood payments
/// later exist this heuristic will need the caller's intent to disambiguate.
///
/// The returned [`MigrationSummary`] drives the consent dialog; it does **not**
/// gate signing — [`pczt_validate_inner`] already enforces the hard safety
/// invariants (spends are ours, value balances / turnstile identity holds, every
/// output is commitment-bound, fee is sane) for migrations as for any PCZT.
fn detect_migration(
    outputs: &[PcztOutputSummary],
    orchard_in: u64,
    sapling_in: u64,
    transparent_in: u64,
    ironwood_in: u64,
) -> Option<MigrationSummary> {
    let ironwood: Vec<&PcztOutputSummary> = outputs
        .iter()
        .filter(|o| o.pool == pool::IRONWOOD)
        .collect();
    if ironwood.is_empty() {
        return None;
    }
    // A migration moves value *into* Ironwood from another pool; a (future)
    // Ironwood-to-Ironwood payment that nets no new value in is not one.
    let ironwood_out: u64 = ironwood
        .iter()
        .map(|o| o.value)
        .fold(0, u64::saturating_add);
    if ironwood_out <= ironwood_in {
        return None;
    }
    // The migrated amount is the value landing in Ironwood, excluding change back to us.
    let amount = ironwood
        .iter()
        .filter(|o| !o.is_change)
        .map(|o| o.value)
        .fold(0u64, u64::saturating_add);
    // Self-migration iff every Ironwood output pays one of our own addresses.
    let to_self = ironwood.iter().all(|o| o.is_ours);
    // Clean Path A: the whole balance into a single Ironwood note, with any other
    // output being change back to us — no third-party payments riding along.
    let others_all_ours = outputs
        .iter()
        .filter(|o| o.pool != pool::IRONWOOD)
        .all(|o| o.is_ours);
    let is_clean_path_a = ironwood.len() == 1 && others_all_ours;
    // Report the real source pool (the one actually being spent), not an assumption.
    let source_pool = [
        (pool::ORCHARD, orchard_in),
        (pool::SAPLING, sapling_in),
        (pool::TRANSPARENT, transparent_in),
    ]
    .into_iter()
    .max_by_key(|(_, v)| *v)
    .filter(|(_, v)| *v > 0)
    .map(|(name, _)| name)
    .unwrap_or(pool::ORCHARD)
    .to_string();
    Some(MigrationSummary {
        amount,
        source_pool,
        to_self,
        is_clean_path_a,
    })
}

/// Walk the PCZT once and accumulate the trusted-display summary plus the
/// invariants [`pczt_validate_inner`] enforces.
fn analyze(
    network: Network,
    pczt: pczt::Pczt,
    ufvk: &zcash_keys::keys::UnifiedFullViewingKey,
) -> Result<Analysis, Error> {
    let ofvk = ufvk.orchard();
    let sdfvk = ufvk.sapling();
    let tfvk = ufvk.p2pkh();

    let mut outputs: Vec<PcztOutputSummary> = Vec::new();
    let mut total_in: u64 = 0;
    let mut total_out: u64 = 0;
    let mut foreign_input = false;
    let mut value_missing = false;
    let mut cv_mismatch = false;
    let mut output_commitment_mismatch = false;
    let mut recipient_unverifiable = false;
    let mut ciphertext_unverifiable = false;
    let mut memo_unsupported = false;
    let mut n_orchard_actions: u64 = 0;
    let mut n_ironwood_actions: u64 = 0;
    let mut n_sapling_actions: u64 = 0;
    let mut n_tin: u64 = 0;
    let mut n_tout: u64 = 0;
    // Per-pool input totals, so a migration can report its real source pool and be
    // recognised only when value actually crosses into Ironwood.
    let mut orchard_in: u64 = 0;
    let mut sapling_in: u64 = 0;
    let mut ironwood_in: u64 = 0;
    let mut transparent_in: u64 = 0;

    // Lifetime fields, read from the global before `Verifier` consumes the PCZT. Lock time is
    // computed via BIP-370, never from the caller (`None` = conflicting requirements → refuse).
    let expiry_height = *pczt.global().expiry_height();
    let determined_lock_time =
        pczt::common::determine_lock_time(pczt.global(), pczt.transparent().inputs());
    let lock_time_undeterminable = determined_lock_time.is_none();
    let lock_time = determined_lock_time.unwrap_or(0);

    // Each `with_*` closure runs to completion before the next, so the mutable
    // borrows of the accumulators above never overlap.
    let verifier = Verifier::new(pczt);

    let verifier = verifier
        .with_orchard::<Infallible, _>(|bundle| {
            n_orchard_actions = analyze_orchard_like_bundle(
                bundle,
                pool::ORCHARD,
                &network,
                ofvk,
                &mut outputs,
                &mut total_in,
                &mut orchard_in,
                &mut total_out,
                &mut foreign_input,
                &mut value_missing,
                &mut cv_mismatch,
                &mut output_commitment_mismatch,
                &mut recipient_unverifiable,
                &mut ciphertext_unverifiable,
                &mut memo_unsupported,
            );
            Ok(())
        })
        .map_err(|e| Error::PcztDescribe(format!("Invalid Orchard bundle: {e:?}")))?;

    // NU6.3 / Ironwood. A v6 PCZT carries an `ironwood` bundle after the Orchard
    // one. Ironwood reuses the Orchard action/key/receiver shape (same
    // `orchard::pczt::Bundle`, same FVK/nullifier, same UA Orchard receiver), so
    // it is walked by the *same* code as Orchard — display and gate cannot diverge
    // between the two pools. The only differences are internal to the parsed
    // bundle (v3 note plaintext, Ironwood note-encryption domain), which
    // `with_ironwood`/`verify_note_commitment` already account for. Rows are tagged
    // `pool = "ironwood"`. Was previously a hard "reject any Ironwood bundle" guard
    // (there was no `.with_ironwood()` lens); now that upstream ships the lens, we
    // describe and attribute it properly.
    let verifier = verifier
        .with_ironwood::<Infallible, _>(|bundle| {
            n_ironwood_actions = analyze_orchard_like_bundle(
                bundle,
                pool::IRONWOOD,
                &network,
                ofvk,
                &mut outputs,
                &mut total_in,
                &mut ironwood_in,
                &mut total_out,
                &mut foreign_input,
                &mut value_missing,
                &mut cv_mismatch,
                &mut output_commitment_mismatch,
                &mut recipient_unverifiable,
                &mut ciphertext_unverifiable,
                &mut memo_unsupported,
            );
            Ok(())
        })
        .map_err(|e| Error::PcztDescribe(format!("Invalid Ironwood bundle: {e:?}")))?;

    let verifier = verifier
        .with_sapling::<Infallible, _>(|bundle| {
            n_sapling_actions = bundle.spends().len().max(bundle.outputs().len()) as u64;

            for spend in bundle.spends() {
                // Any cv failure (mismatch, or missing rcv/value) is a hard reject.
                if spend.verify_cv().is_err() {
                    cv_mismatch = true;
                }
                // Ours if the nullifier verifies under our external or internal key
                // (a change note uses the internal one).
                let is_ours = sdfvk.map(|dfvk| {
                    spend.verify_nullifier(Some(dfvk.fvk())).is_ok()
                        || spend
                            .verify_nullifier(Some(&dfvk.to_internal_fvk()))
                            .is_ok()
                }) == Some(true);
                match spend.value().map(|v| v.inner()) {
                    None => {
                        value_missing = true;
                        foreign_input = true;
                    }
                    Some(v) => {
                        if is_ours {
                            total_in = total_in.saturating_add(v);
                            sapling_in = sapling_in.saturating_add(v);
                        } else {
                            foreign_input = true;
                        }
                    }
                }
            }

            for output in bundle.outputs() {
                // Any cv failure (mismatch, or missing rcv/value) is a hard reject.
                if output.verify_cv().is_err() {
                    cv_mismatch = true;
                }
                match output.value().map(|v| v.inner()) {
                    // Redacted value: reject via `value_missing`, don't display a
                    // 0-ZEC entry (SECURITY_REPORT.md Finding 4).
                    None => {
                        value_missing = true;
                    }
                    Some(0) => {
                        // Genuine padding verifies; a hidden value-0 output (real cmu) is refused. Not shown either way.
                        if output.verify_note_commitment().is_err() {
                            output_commitment_mismatch = true;
                        }
                    }
                    Some(value) => {
                        let verified = output.verify_note_commitment().is_ok();
                        let addr = output.recipient();
                        let recipient = addr.as_ref().and_then(|a| encode_sapling(&network, a));
                        // Change = the note pays back to one of our own internal (change)
                        // addresses. NB: `DiversifiableFullViewingKey::decrypt_diversifier`
                        // is unreliable for the internal scope in sapling-crypto 0.6 (its
                        // internal branch checks the external key), so we reconstruct the
                        // change address for the output's own diversifier and compare.
                        let is_change = addr
                            .as_ref()
                            .and_then(|a| {
                                sdfvk.map(|dfvk| {
                                    dfvk.diversified_change_address(*a.diversifier()).as_ref()
                                        == Some(a)
                                })
                            })
                            .unwrap_or(false);
                        // Surface the user's address only for a verified payment to someone else.
                        let user_address = if is_change {
                            None
                        } else {
                            let ua = output.user_address().clone();
                            let ok = match (addr.as_ref(), ua.as_deref()) {
                                (Some(r), Some(s)) => user_address_pays_sapling(&network, s, r),
                                _ => false,
                            };
                            if ok {
                                ua
                            } else {
                                recipient_unverifiable = true;
                                None
                            }
                        };
                        // Same ciphertext + memo check as Orchard; an undecryptable output refuses.
                        let memo = match sdfvk.and_then(|k| recover_sapling_memo(output, k)) {
                            Some(m) => match decode_memo(&m) {
                                MemoDisplay::None => None,
                                MemoDisplay::Text(s) => Some(s),
                                MemoDisplay::Unsupported => {
                                    memo_unsupported = true;
                                    None
                                }
                            },
                            None => {
                                ciphertext_unverifiable = true;
                                None
                            }
                        };
                        total_out = total_out.saturating_add(value);
                        outputs.push(PcztOutputSummary {
                            pool: pool::SAPLING.into(),
                            recipient,
                            user_address,
                            value,
                            memo,
                            is_change,
                            // We only positively detect the internal (change) scope for
                            // Sapling here; treat that as the extent of "ours". A
                            // Path-A migration carries no Sapling outputs, so this only
                            // affects the conservative `is_clean_path_a` check.
                            is_ours: is_change,
                            verified,
                        });
                    }
                }
            }
            Ok(())
        })
        .map_err(|e| Error::PcztDescribe(format!("Invalid Sapling bundle: {e:?}")))?;

    let verifier = verifier
        .with_transparent::<Infallible, _>(|bundle| {
            n_tin = bundle.inputs().len() as u64;
            n_tout = bundle.outputs().len() as u64;

            // Attribute each transparent spend to our key, exactly as the shielded
            // pools attribute via nullifiers. The address being spent is recovered
            // from the prevout `script_pubkey` (a `FromChain` script), then bound to
            // a pubkey our account FVK derives. A spend we cannot attribute is
            // foreign and makes the PCZT unsafe to co-sign.
            for input in bundle.inputs() {
                let value = u64::from(*input.value());
                total_in = total_in.saturating_add(value);
                let ours = TransparentAddress::from_script_from_chain(input.script_pubkey())
                    .map(|addr| {
                        transparent_addr_is_ours(&network, tfvk, &addr, input.bip32_derivation())
                    })
                    .unwrap_or(false);
                if ours {
                    transparent_in = transparent_in.saturating_add(value);
                } else {
                    foreign_input = true;
                }
            }

            for output in bundle.outputs() {
                let value = u64::from(*output.value());
                // The script_pubkey is part of the signed transaction, so the
                // recovered address is bound directly — `verified = true`.
                let addr = TransparentAddress::from_script_pubkey(output.script_pubkey());
                let recipient = addr.map(|addr| addr.encode(&network));
                // Change = the coin pays back to one of our own transparent keys.
                let is_change = addr
                    .map(|addr| {
                        transparent_addr_is_ours(&network, tfvk, &addr, output.bip32_derivation())
                    })
                    .unwrap_or(false);
                total_out = total_out.saturating_add(value);
                outputs.push(PcztOutputSummary {
                    pool: pool::TRANSPARENT.into(),
                    recipient,
                    // Transparent recipient is bound to the signed script and shown
                    // directly; no separate user_address indirection is needed.
                    user_address: None,
                    value,
                    memo: None,
                    is_change,
                    // `is_change` here already means "pays one of our transparent
                    // keys", i.e. ours.
                    is_ours: is_change,
                    // Unrecoverable (non-standard) script has no displayable recipient,
                    // so mark it unverified for pczt_validate_inner to refuse.
                    verified: addr.is_some(),
                });
            }
            Ok(())
        })
        .map_err(|e| Error::PcztDescribe(format!("Invalid Transparent bundle: {e:?}")))?;

    let _ = verifier.finish();

    let logical_actions =
        n_tin.max(n_tout) + n_sapling_actions + n_orchard_actions + n_ironwood_actions;

    let migration = detect_migration(
        &outputs,
        orchard_in,
        sapling_in,
        transparent_in,
        ironwood_in,
    );
    let summary = PcztSummary {
        network: match network {
            Network::MainNetwork => "main".into(),
            Network::TestNetwork => "test".into(),
        },
        outputs,
        total_in,
        total_out,
        fee: total_in.saturating_sub(total_out),
        sapling_in,
        orchard_in,
        ironwood_in,
        transparent_in,
        expiry_height,
        lock_time,
        migration,
    };

    Ok(Analysis {
        summary,
        foreign_input,
        value_missing,
        cv_mismatch,
        output_commitment_mismatch,
        recipient_unverifiable,
        ciphertext_unverifiable,
        memo_unsupported,
        lock_time_undeterminable,
        logical_actions,
    })
}

#[cfg(test)]
mod migration_tests {
    use super::*;

    fn out(pool: &str, value: u64, is_change: bool, is_ours: bool) -> PcztOutputSummary {
        PcztOutputSummary {
            pool: pool.into(),
            value,
            is_change,
            is_ours,
            ..Default::default()
        }
    }

    #[test]
    fn amount_excludes_ironwood_change() {
        let outputs = vec![
            out(pool::IRONWOOD, 90_000, false, true), // migrated note
            out(pool::IRONWOOD, 5_000, true, true),   // change back to us
        ];
        let m = detect_migration(&outputs, 100_000, 0, 0, 0).expect("a migration");
        assert_eq!(
            m.amount, 90_000,
            "change must not count toward the migrated amount"
        );
        assert!(m.to_self);
        assert_eq!(m.source_pool, pool::ORCHARD);
    }

    #[test]
    fn source_pool_reflects_the_spent_pool() {
        let outputs = vec![out(pool::IRONWOOD, 50_000, false, true)];
        let m = detect_migration(&outputs, 0, 60_000, 0, 0).expect("a migration");
        assert_eq!(m.source_pool, pool::SAPLING);
    }

    #[test]
    fn no_migration_without_net_value_into_ironwood() {
        // An Ironwood output fully funded from Ironwood input moves no new value in.
        let outputs = vec![out(pool::IRONWOOD, 40_000, false, true)];
        assert!(detect_migration(&outputs, 0, 0, 0, 40_000).is_none());
    }

    #[test]
    fn no_migration_without_ironwood_outputs() {
        let outputs = vec![out(pool::ORCHARD, 10_000, false, false)];
        assert!(detect_migration(&outputs, 20_000, 0, 0, 0).is_none());
    }
}
