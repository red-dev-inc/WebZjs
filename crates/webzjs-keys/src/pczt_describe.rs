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
use orchard::note_encryption::{IronwoodDomain, OrchardDomain};
use pczt::roles::verifier::Verifier;
use webzjs_common::{pool, MigrationSummary, Network, Pczt, PcztOutputSummary, PcztSummary};
use zcash_keys::address::{Address, UnifiedAddress};
use zcash_keys::encoding::AddressCodec;
use zcash_note_encryption::{try_output_recovery_with_pkd_esk, Domain, ShieldedOutput};
use zcash_primitives::transaction::txid::{to_txid, TxIdDigester};
use zcash_transparent::address::TransparentAddress;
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
/// Defense-in-depth ceiling on the transaction expiry height. The signer has no trusted chain
/// tip, so this cannot be a tip-relative bound; it is a coarse absolute cap that rejects an
/// expiry set so far out that the signed transaction would stay valid for many years (and could
/// be withheld then broadcast). Mainnet is near height 2.9M (late 2026); at the NU7 target
/// spacing (~25s, ~1.26M blocks/year) this leaves ~17 years of margin and cannot refuse a
/// normally built transaction, since the wallet sets expiry at the chain tip plus a small delta.
/// Revisit this constant (or replace it with a tip-relative check once the tip can be supplied)
/// well before mainnet approaches it, around 2044.
const MAX_PLAUSIBLE_EXPIRY_HEIGHT: u32 = 25_000_000;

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
    // An expiry set absurdly far out keeps the signed tx valid for years; refuse as above.
    if a.summary.expiry_height > MAX_PLAUSIBLE_EXPIRY_HEIGHT {
        return Err(Error::PcztValidate(format!(
            "transaction expiry height ({}) is implausibly far in the future; it would stay \
             valid for years, refusing to sign",
            a.summary.expiry_height
        )));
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
        // A TEX (ZIP-320) address is paid as a transparent P2PKH output, so match it against
        // the transparent receiver exactly as the output encoder renders that output.
        Address::Tex(data) => (
            None,
            None,
            Some(TransparentAddress::PublicKeyHash(data).encode(&net)),
        ),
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

/// Decode an address that will be shown exactly as supplied. The decoder ignores surrounding
/// whitespace, which could push the address out of view in the dialog, so padding is refused.
fn decode_displayable(network: &Network, user_address: &str) -> Option<Address> {
    if user_address.trim() != user_address {
        return None;
    }
    Address::decode(network, user_address)
}

/// True iff `user_address` decodes to an address whose Orchard receiver is `recipient`.
fn user_address_pays_orchard(
    network: &Network,
    user_address: &str,
    recipient: &orchard::Address,
) -> bool {
    matches!(
        decode_displayable(network, user_address),
        Some(Address::Unified(ua)) if ua.orchard() == Some(recipient)
    )
}

/// True iff `user_address` decodes to an address whose Sapling receiver is `recipient`.
fn user_address_pays_sapling(
    network: &Network,
    user_address: &str,
    recipient: &sapling::PaymentAddress,
) -> bool {
    match decode_displayable(network, user_address) {
        Some(Address::Unified(ua)) => ua.sapling() == Some(recipient),
        Some(Address::Sapling(a)) => *a == *recipient,
        _ => false,
    }
}

/// Outcome of decoding a memo for the trusted display.
enum MemoDisplay {
    /// Empty memo: no row to show, not an error.
    None,
    /// The full memo text, with line breaks and hidden characters escaped.
    Text(String),
    /// Non-text or unreadable memo we cannot faithfully display, so the signer can't vet it.
    Unsupported,
}

/// True for characters that render as nothing, as an ambiguous blank, or that reorder the text
/// around them, so a signer could not tell from the dialog that they are there.
fn is_deceptive_char(c: char) -> bool {
    c.is_control()
        || (c.is_whitespace() && c != ' ')
        || matches!(c,
            '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}'..='\u{1160}'
            | '\u{17B4}'..='\u{17B5}' | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{2800}' | '\u{3164}'
            | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF0}'..='\u{FFFB}'
            | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}' | '\u{E0000}'..='\u{E0FFF}')
}

/// Render the whole memo on one line. Line breaks and other deceptive characters are written as
/// visible escapes, so a crafted memo can neither forge extra dialog rows nor hide or reorder text.
/// A literal backslash is doubled, so typed text can't pass for an escape. The dialog renders text
/// as markdown, so markdown metacharacters are backslash-escaped too: a memo cannot inject a masked
/// link, emphasis, code span, heading, list/rule, entity, or email autolink into the signing prompt
/// (the user still sees the literal characters, because markdown consumes the escaping backslash).
/// Bare `scheme://` / `www.` autolinks have no escapable metacharacter, so they are broken
/// separately by [`break_autolink_triggers`].
fn escape_memo_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '`' | '*' | '_' | '~' | '[' | ']' | '(' | ')' | '!' | '<' | '>' | '#' | '&' | '-'
            | '+' | '@' => {
                out.push('\\');
                out.push(c);
            }
            c if is_deceptive_char(c) => out.extend(c.escape_unicode()),
            c => out.push(c),
        }
    }
    break_autolink_triggers(&out)
}

/// A GFM markdown renderer turns a bare `scheme://…` or `www.…` run into a clickable link with no
/// markdown syntax at all, so neither is caught by the per-character escaping above. Break both
/// trigger sequences by inserting a backslash: the renderer consumes it, so the text still shows
/// the URL exactly as written, just not as a link. (Email autolinks are broken by escaping `@`.)
fn break_autolink_triggers(s: &str) -> String {
    // Break `://` (covers http/https and any scheme); `\/` renders as a literal `/`.
    let scheme_broken = s.replace("://", ":\\/\\/");
    // Break a `www.` prefix (any case) by escaping its dot; `\.` renders as a literal `.`.
    let chars: Vec<char> = scheme_broken.chars().collect();
    let mut out = String::with_capacity(scheme_broken.len() + 8);
    let mut i = 0;
    while i < chars.len() {
        if i + 3 < chars.len()
            && chars[i].eq_ignore_ascii_case(&'w')
            && chars[i + 1].eq_ignore_ascii_case(&'w')
            && chars[i + 2].eq_ignore_ascii_case(&'w')
            && chars[i + 3] == '.'
        {
            out.push(chars[i]);
            out.push(chars[i + 1]);
            out.push(chars[i + 2]);
            out.push_str("\\.");
            i += 4;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// Decode a memo for display. Text is always shown in full (a memo is at most 512 bytes); a non-text
/// or unreadable memo is `Unsupported` so the signer is never shown a hidden payload as "no memo".
fn decode_memo(memo: &[u8; 512]) -> MemoDisplay {
    match zcash_protocol::memo::Memo::from_bytes(&memo[..]) {
        Ok(zcash_protocol::memo::Memo::Empty) => MemoDisplay::None,
        Ok(zcash_protocol::memo::Memo::Text(text)) if text.is_empty() => MemoDisplay::None,
        Ok(zcash_protocol::memo::Memo::Text(text)) => MemoDisplay::Text(escape_memo_text(&text)),
        // Future/Arbitrary bytes, or a malformed text memo: not safely displayable.
        _ => MemoDisplay::Unsupported,
    }
}

/// Decrypt an output from the note it claims to create, exactly as its recipient would, and return
/// the memo. `None` means the recipient could not detect the note.
///
/// The key comes from the note's own `(recipient, rseed)`, not from one of our viewing keys, so this
/// works whichever pool's OVK the builder used (`OvkPolicy::Sender` picks it by the pool being spent
/// from, not the output's) and whether or not the output has one at all. Recovery also checks the
/// ephemeral key and the note commitment that will be signed.
fn recover_memo<D: Domain<Memo = [u8; 512]>>(
    domain: &D,
    note: &D::Note,
    output: &impl ShieldedOutput<D>,
) -> Option<[u8; 512]> {
    try_output_recovery_with_pkd_esk(domain, D::get_pk_d(note), D::derive_esk(note)?, output)
        .map(|(_note, _addr, memo)| memo)
}

fn recover_orchard_memo(action: &orchard::pczt::Action, pool: &str) -> Option<[u8; 512]> {
    let output = action.output();
    let note = orchard::Note::from_parts(
        (*output.recipient())?,
        (*output.value())?,
        orchard::note::Rho::from_bytes(&action.spend().nullifier().to_bytes()).into_option()?,
        (*output.rseed())?,
        *output.note_version(),
    )
    .into_option()?;
    // Each pool has its own note-encryption domain.
    if pool == pool::IRONWOOD {
        recover_memo(&IronwoodDomain::for_pczt_action(action), &note, action)
    } else {
        recover_memo(&OrchardDomain::for_pczt_action(action), &note, action)
    }
}

fn recover_sapling_memo(output: &sapling::pczt::Output) -> Option<[u8; 512]> {
    let note = sapling::Note::from_parts(
        (*output.recipient())?,
        (*output.value())?,
        sapling::Rseed::AfterZip212((*output.rseed())?),
    );
    // Recovery ignores the zk-proof, so a placeholder stands in for one not yet made.
    let desc = sapling::bundle::OutputDescription::from_parts(
        output.cv().clone(),
        *output.cmu(),
        output.ephemeral_key().clone(),
        *output.enc_ciphertext(),
        *output.out_ciphertext(),
        output.zkproof().unwrap_or([0u8; 192]),
    );
    let domain = sapling::note_encryption::SaplingDomain::new(
        sapling::note_encryption::Zip212Enforcement::On,
    );
    recover_memo(&domain, &note, &desc)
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
            Some(value) => {
                // Bind the displayed (recipient, value) to the signed cmx.
                let verified = output.verify_note_commitment(spend).is_ok();
                // The memo, once the ciphertext is proven to be the one its recipient can decrypt.
                let memo = recover_orchard_memo(action, pool).map(|m| decode_memo(&m));
                if value == 0 {
                    if !verified {
                        *output_commitment_mismatch = true;
                    }
                    // Padding carries no memo, and the builder randomizes some padding ciphertexts.
                    // A value-0 output that does carry one is a message to somebody, so it is shown.
                    if matches!(memo, None | Some(MemoDisplay::None)) {
                        continue;
                    }
                }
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
                let memo = match memo {
                    Some(MemoDisplay::None) => None,
                    Some(MemoDisplay::Text(s)) => Some(s),
                    Some(MemoDisplay::Unsupported) => {
                        *memo_unsupported = true;
                        None
                    }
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

/// Recognize a NU6.3 Path-A migration (ZIP 318 "Migrate Immediately"): the user moving their own
/// Orchard or Sapling funds into their own Ironwood balance.
///
/// Since NU6.3 every payment to an Orchard receiver is delivered as an Ironwood output, and change and
/// shielded coins land there too, so an Ironwood output alone says nothing about intent. It is a
/// migration only if value is spent from an older shielded pool, every output is ours, and value
/// reaches one of our own addresses other than as change. Anything else is described as the payment
/// or shield it is; the dialog discloses the public pool crossing either way.
///
/// This drives the wording only. It does **not** gate signing: [`pczt_validate_inner`] enforces the
/// safety invariants for migrations as for any PCZT.
fn detect_migration(
    outputs: &[PcztOutputSummary],
    orchard_in: u64,
    sapling_in: u64,
    transparent_in: u64,
    ironwood_in: u64,
) -> Option<MigrationSummary> {
    if !outputs.iter().all(|o| o.is_ours) || (orchard_in == 0 && sapling_in == 0) {
        return None;
    }
    let ironwood = || outputs.iter().filter(|o| o.pool == pool::IRONWOOD);
    let sum = |it: &mut dyn Iterator<Item = &PcztOutputSummary>| {
        it.map(|o| o.value).fold(0, u64::saturating_add)
    };
    // The migrated amount is the value landing in Ironwood, excluding change.
    let amount = sum(&mut ironwood().filter(|o| !o.is_change));
    if amount == 0 || sum(&mut ironwood()) <= ironwood_in {
        return None;
    }
    // Report the real source pool (the one mostly being spent), not an assumption.
    let source_pool = [
        (pool::ORCHARD, orchard_in),
        (pool::SAPLING, sapling_in),
        (pool::TRANSPARENT, transparent_in),
    ]
    .into_iter()
    .max_by_key(|(_, v)| *v)
    .map(|(name, _)| name)?
    .to_string();
    Some(MigrationSummary {
        amount,
        source_pool,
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
                    Some(value) => {
                        let verified = output.verify_note_commitment().is_ok();
                        // As for Orchard: padding is skipped, a value-0 output with a memo is shown.
                        let memo = recover_sapling_memo(output).map(|m| decode_memo(&m));
                        if value == 0 {
                            if !verified {
                                output_commitment_mismatch = true;
                            }
                            if matches!(memo, None | Some(MemoDisplay::None)) {
                                continue;
                            }
                        }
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
                        let is_ours = is_change
                            || addr.as_ref().is_some_and(|a| {
                                sdfvk.is_some_and(|dfvk| {
                                    dfvk.diversified_address(*a.diversifier()).as_ref() == Some(a)
                                })
                            });
                        // Surface the user's address only for a verified payment to someone else.
                        let user_address = if is_ours {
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
                        let memo = match memo {
                            Some(MemoDisplay::None) => None,
                            Some(MemoDisplay::Text(s)) => Some(s),
                            Some(MemoDisplay::Unsupported) => {
                                memo_unsupported = true;
                                None
                            }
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
                            is_ours,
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
                // Never reported as change, even when it pays one of our keys: the wallet always returns
                // change to a shielded pool, the check accepts any path under our account (including
                // addresses the wallet does not watch), and the amount is public. So it is shown as a
                // payment, with its address.
                let is_ours = addr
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
                    is_change: false,
                    is_ours,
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
    fn paying_someone_is_not_a_migration() {
        // An Orchard-funded payment to a unified address, delivered as an Ironwood output.
        let to_them = out(pool::IRONWOOD, 90_000, false, false);
        assert!(detect_migration(&[to_them], 100_000, 0, 0, 0).is_none());
        // Paying a transparent address, with the change going to Ironwood.
        let outputs = vec![
            out(pool::TRANSPARENT, 40_000, false, false),
            out(pool::IRONWOOD, 50_000, true, true),
        ];
        assert!(detect_migration(&outputs, 0, 100_000, 0, 0).is_none());
    }

    #[test]
    fn shielding_is_not_a_migration() {
        let outputs = vec![
            out(pool::IRONWOOD, 40_000, true, true),
            out(pool::IRONWOOD, 40_000, true, true),
        ];
        assert!(detect_migration(&outputs, 0, 0, 100_000, 0).is_none());
    }

    #[test]
    fn no_migration_without_ironwood_outputs() {
        let outputs = vec![out(pool::ORCHARD, 10_000, false, false)];
        assert!(detect_migration(&outputs, 20_000, 0, 0, 0).is_none());
    }

    fn shown(text: &str) -> String {
        let mut memo = [0u8; 512];
        memo[..text.len()].copy_from_slice(text.as_bytes());
        match decode_memo(&memo) {
            MemoDisplay::Text(s) => s,
            _ => panic!("expected a displayable text memo"),
        }
    }

    #[test]
    fn a_maximum_length_memo_is_shown_in_full() {
        let ascii = "x".repeat(512);
        assert_eq!(shown(&ascii), ascii);
        let multibyte = "é".repeat(256);
        assert_eq!(shown(&multibyte), multibyte);
    }

    #[test]
    fn hidden_and_reordering_characters_are_escaped() {
        assert_eq!(shown("a\nb\r\tc"), "a\\nb\\r\\tc");
        assert_eq!(shown("a\u{202E}b\u{200B}c"), "a\\u{202e}b\\u{200b}c");
        assert_eq!(shown("a\u{00A0}b"), "a\\u{a0}b");
        // Text typed to look like an escape stays distinguishable from a real one.
        assert_eq!(shown("a\\nb"), "a\\\\nb");
    }

    #[test]
    fn a_whitespace_only_memo_is_not_hidden() {
        assert_eq!(shown("  "), "  ");
        assert_eq!(shown("\n"), "\\n");
    }

    #[test]
    fn markdown_metacharacters_are_escaped() {
        // A masked link cannot be injected into the markdown-rendered dialog; the scheme
        // separator is broken too, so the link target is not even a bare autolink.
        assert_eq!(
            shown("see [here](http://evil.example)"),
            "see \\[here\\]\\(http:\\/\\/evil.example\\)"
        );
        // Emphasis, code and strikethrough are shown literally, not interpreted.
        assert_eq!(shown("*b* _i_ `c` ~s~"), "\\*b\\* \\_i\\_ \\`c\\` \\~s\\~");
        // Angle autolinks, images and headings cannot restyle or re-link the prompt.
        assert_eq!(
            shown("<http://evil.example>"),
            "\\<http:\\/\\/evil.example\\>"
        );
        assert_eq!(shown("# Big ![x](y)"), "\\# Big \\!\\[x\\]\\(y\\)");
    }

    #[test]
    fn bare_autolinks_cannot_become_clickable_links() {
        // A GFM renderer would turn a bare scheme URL, `www.` run or email into a clickable
        // link with no markdown syntax; each trigger is broken so it renders as inert text.
        assert_eq!(
            shown("pay https://evil.example now"),
            "pay https:\\/\\/evil.example now"
        );
        assert_eq!(shown("visit www.evil.example"), "visit www\\.evil.example");
        assert_eq!(shown("WwW.evil"), "WwW\\.evil");
        assert_eq!(shown("mail a@b.example"), "mail a\\@b.example");
    }

    #[test]
    fn entities_and_block_markers_are_escaped() {
        // `&` is escaped so an HTML entity cannot decode to a character the memo does not contain.
        assert_eq!(shown("A &amp; B"), "A \\&amp; B");
        // List and thematic-break markers cannot forge a rule or an authoritative bullet.
        assert_eq!(shown("--- - +"), "\\-\\-\\- \\- \\+");
    }

    #[test]
    fn multibyte_text_is_shown_faithfully() {
        // Non-ASCII scripts and emoji are not deceptive characters and are shown unchanged, so a
        // memo in any language is surfaced exactly as written.
        assert_eq!(shown("日本語のメモ"), "日本語のメモ");
        assert_eq!(shown("gm 😀 gm"), "gm 😀 gm");
        assert_eq!(shown("Привет, мир"), "Привет, мир");
    }
}
