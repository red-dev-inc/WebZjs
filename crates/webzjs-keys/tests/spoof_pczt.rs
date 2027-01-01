// Copyright 2024 ChainSafe Systems
// SPDX-License-Identifier: Apache-2.0, MIT

//! Behaviour tests for the dialog-spoofing fix AND the NU6.3 Ironwood migration.
//!
//! ─────────────────────────────────────────────────────────────────────────────
//! WHY THIS FILE EXISTS (read first)
//! ─────────────────────────────────────────────────────────────────────────────
//! A MetaMask Snap signs a PCZT (a half-built Zcash transaction) that a website
//! (dApp) hands it. The danger: the site can *say* one thing in its human-readable
//! claim (`signDetails` — "pay your bridge 1.0 ZEC") while the actual PCZT does
//! something else (pay an attacker, spend someone else's notes, hide value). The
//! old Snap signed what it was *given*, not what it *showed* — that is BLIND
//! SIGNING, and it is the bug these tests guard against.
//!
//! The fix is two layers, both derived from the PCZT itself + the user's viewing
//! key, NEVER from the site's claim:
//!   * Layer A — `pczt_describe`: reconstructs the REAL outputs and binds each one
//!     to the note commitment that will actually be signed (`verified`). This is
//!     what the Snap displays.
//!   * Layer B — `pczt_validate`: a hard gate that REFUSES to sign anything that
//!     spends a foreign input, fails to balance, carries an unprovable output, or
//!     has an out-of-band fee.
//!
//! NU6.3 adds the Ironwood pool; a "migration" moves funds Orchard→Ironwood. The
//! migration tests below check that such a transaction is described, recognised
//! (and told apart from a payment delivered in the Ironwood pool), and validated.
//!
//! ─────────────────────────────────────────────────────────────────────────────
//! HOW EACH TEST WORKS (the shape is always the same)
//! ─────────────────────────────────────────────────────────────────────────────
//!   1. `load_pczt("<name>")`         → read a pre-built transaction from
//!                                       tests/fixtures/<name>.pczt
//!   2. `pczt_describe_inner(...)`    → Layer A: what does it REALLY do? (for the
//!                                       tests that check the display), and/or
//!      `pczt_validate_inner(...)`    → Layer B: is it safe to sign? (Ok / Err)
//!   3. `assert!(...)`                → honest ⇒ Ok / true; malicious ⇒ Err / flagged.
//!
//! `*_inner` are the plain-Rust cores of the `#[wasm_bindgen]` entry points, so
//! these tests need no browser, WASM, or network. Expected addresses are RECOMPUTED
//! from the fixed seeds (see `attacker_addr` / `bridge_*_addr`), never hardcoded.
//!
//! Run all:  `cargo test -p webzjs-keys --test spoof_pczt`
//! The binary fixtures are (re)built by `tests/gen_fixtures.rs`:
//!   `cargo test -p webzjs-keys --test gen_fixtures -- --ignored`
//! See `TESTING_GUIDE.md` at the repo root for a full walkthrough.

use pczt::roles::redactor::Redactor;
use pczt::roles::signer::Signer;
use pczt::roles::verifier::Verifier;
use std::convert::Infallible;
use std::str::FromStr;
use webzjs_common::{Network, PcztSummary};
use webzjs_keys::{pczt_describe_inner, pczt_sign_inner, pczt_txid_inner, pczt_validate_inner};
use zcash_keys::address::UnifiedAddress;
use zcash_keys::encoding::AddressCodec;
use zcash_transparent::address::TransparentAddress;
use zcash_transparent::keys::{NonHardenedChildIndex, TransparentKeyScope};

/// Deterministic test seed → a stable UFVK we treat as "our" key.
/// Must match `OUR_SEED` in `gen_fixtures.rs`.
const TEST_SEED: &[u8; 32] = &[0x01; 32];
/// The seed behind the address `spoof_recipient.pczt` actually pays.
/// Must match `ATTACKER_SEED` in `gen_fixtures.rs`.
const ATTACKER_SEED: &[u8; 32] = &[0x02; 32];
/// The bridge / honest payee. Must match `BRIDGE_SEED` in `gen_fixtures.rs`.
const BRIDGE_SEED: &[u8; 32] = &[0x03; 32];

fn ufvk_for_seed(seed: &[u8; 32]) -> zcash_keys::keys::UnifiedFullViewingKey {
    let network = Network::from_str("test").expect("valid network");
    zcash_keys::keys::UnifiedSpendingKey::from_seed(
        &network,
        seed,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive USK from seed")
    .to_unified_full_viewing_key()
}

fn our_ufvk() -> zcash_keys::keys::UnifiedFullViewingKey {
    ufvk_for_seed(TEST_SEED)
}

/// The attacker's Orchard address, encoded exactly as `pczt_describe_inner`
/// encodes a recovered Orchard recipient (a UA with only an Orchard receiver),
/// so the expected display string is computed rather than hardcoded.
fn attacker_addr() -> String {
    let network = Network::from_str("test").expect("valid network");
    let ofvk = ufvk_for_seed(ATTACKER_SEED)
        .orchard()
        .expect("UFVK has an Orchard key")
        .clone();
    let addr = ofvk.address_at(0u32, orchard::keys::Scope::External);
    UnifiedAddress::from_receivers(Some(addr), None, None, None, None)
        .expect("orchard-only UA")
        .encode(&network)
}

/// Load a PCZT fixture (postcard bytes) from `tests/fixtures/<name>.pczt`.
fn load_pczt(name: &str) -> pczt::Pczt {
    let path = format!(
        "{}/tests/fixtures/{}.pczt",
        env!("CARGO_MANIFEST_DIR"),
        name
    );
    let bytes = std::fs::read(&path)
        .unwrap_or_else(|e| panic!("missing fixture {path}: {e}\nsee tests/fixtures/README.md"));
    pczt::Pczt::parse(&bytes).expect("parse PCZT fixture")
}

// ─────────────────────────────────────────────────────────────────────────────
// Human-readable narration. `cargo test` CAPTURES stdout, so these print nothing
// in a normal run; to read the story of each case, run with `--nocapture`:
//     cargo test -p webzjs-keys --test spoof_pczt -- --nocapture
// (add `--test-threads=1` to keep multiple cases from interleaving). The output
// is purely informational — the `assert!`s are still what pass/fail the test.
// ─────────────────────────────────────────────────────────────────────────────

/// One zatoshi-to-ZEC formatting (8 dp), for readable amounts in the narration.
fn zec(zats: u64) -> String {
    format!("{}.{:08}", zats / 100_000_000, zats % 100_000_000)
}

/// Abbreviate a long address so the narration stays on one line.
fn short(addr: Option<&str>) -> String {
    match addr {
        None => "(unrecoverable)".to_string(),
        Some(a) if a.len() > 24 => format!("{}…{}", &a[..14], &a[a.len() - 6..]),
        Some(a) => a.to_string(),
    }
}

/// Print the "CASE" banner + the plain-English scenario.
fn case(name: &str, scenario: &str) {
    println!("\n┌─ CASE  {name}");
    println!("│  what : {scenario}");
}

/// Print one indented narration line inside a case.
fn line(msg: &str) {
    println!("│  {msg}");
}

/// Print the closing verdict line for a case.
fn verdict(msg: &str) {
    println!("└─ ✓ {msg}\n");
}

/// Pretty-print everything `pczt_describe` recovered — the trusted display, as a
/// human would read it. This is the "what the transaction REALLY does" view.
fn narrate_describe(summary: &PcztSummary) {
    line(&format!(
        "describe → in {} ZEC, out {} ZEC, fee {} ZEC, {} output(s)",
        zec(summary.total_in),
        zec(summary.total_out),
        zec(summary.fee),
        summary.outputs.len()
    ));
    for (i, o) in summary.outputs.iter().enumerate() {
        line(&format!(
            "  output[{i}] {:>10} ZEC  pool={:<11} to {}  [{}{}{}]",
            zec(o.value),
            o.pool,
            short(o.recipient.as_deref()),
            if o.verified { "verified" } else { "UNVERIFIED" },
            if o.is_change { ", change" } else { "" },
            if o.is_ours && !o.is_change {
                ", self"
            } else {
                ""
            },
        ));
    }
    if let Some(m) = &summary.migration {
        line(&format!(
            "  ⇒ MIGRATION recognised: amount {} ZEC from {}",
            zec(m.amount),
            m.source_pool
        ));
    }
}

/// Narrate a Layer-B validate result in plain terms.
fn narrate_validate<E: std::fmt::Display>(result: &Result<(), E>) {
    match result {
        Ok(()) => line("validate → Ok  (Layer B would allow signing)"),
        Err(e) => line(&format!(
            "validate → REJECTED  (Layer B refuses to sign): {e}"
        )),
    }
}

/// A well-formed bridge deposit under our own key must validate cleanly.
#[test]
fn honest_pczt_is_accepted() {
    case(
        "honest_pczt_is_accepted",
        "spend our own notes to pay a bridge + change back to us — nothing malicious",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("honest_bridge_deposit");
    line(
        "fixture: honest_bridge_deposit.pczt (spend 100k ours → bridge 50k + change 40k, fee 10k)",
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "a well-formed PCZT spending only our notes must validate"
    );
    verdict("baseline: a safe, well-formed transaction is ACCEPTED (the gate doesn't over-block)");
}

/// The core spoof: the dApp's `signDetails` claim the bridge address, but the
/// PCZT pays an attacker. The PCZT is internally consistent (every output is
/// commitment-bound), so `describe` must REVEAL the true payee — that is what
/// lets the Snap (and the user) catch the lie. The inner validator accepts a
/// consistent transaction; the actual reject happens in the Snap glue layer,
/// which diffs `describe` output against the dApp-supplied `signDetails` (out of
/// scope for this inner-layer test).
#[test]
fn spoofed_recipient_is_surfaced() {
    case(
        "spoofed_recipient_is_surfaced",
        "the site CLAIMS it pays the bridge, but the PCZT really pays an attacker",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("spoof_recipient");
    line("fixture: spoof_recipient.pczt (a consistent PCZT that actually pays the attacker 90k)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed and surface the real outputs");
    narrate_describe(&summary);
    line(&format!(
        "expected true payee (attacker) = {}",
        short(Some(&attacker_addr()))
    ));

    assert!(
        summary
            .outputs
            .iter()
            .any(|o| o.recipient.as_deref() == Some(attacker_addr().as_str())),
        "describe must reveal the TRUE (attacker) recipient, not the spoofed signDetails"
    );
    assert!(
        summary.outputs.iter().all(|o| o.verified),
        "every displayed output must be commitment-bound (provable) or transparent-direct"
    );
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "a consistent PCZT validates; the describe-vs-signDetails diff lives in the Snap layer"
    );
    verdict("describe REVEALS the attacker as the true payee — the user/Snap can catch the lie");
}

/// A PCZT that spends a note NOT under our UFVK must never be co-signed.
#[test]
fn foreign_input_is_rejected() {
    case(
        "foreign_input_is_rejected",
        "the PCZT spends a shielded note that is NOT ours — signing would co-sign a stranger's spend",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("foreign_input");
    line("fixture: foreign_input.pczt (spends a note under the FOREIGN key)");

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_err(),
        "must refuse to sign inputs that are not under the user's UFVK"
    );
    verdict("a foreign shielded input is REJECTED (Err is the correct, safe outcome)");
}

/// An unprovable output (no OVK data and no note plaintext) must be refused
/// rather than displayed as if it were attested.
#[test]
fn unprovable_output_is_refused() {
    case(
        "unprovable_output_is_refused",
        "an output whose commitment can't be recomputed (its secret randomness was stripped)",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("unprovable_output");
    line("fixture: unprovable_output.pczt (honest-shaped, then the output's rseed is redacted)");

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_err(),
        "refusing is the safe failure mode when the Snap cannot attest to an output"
    );
    verdict("an output the Snap cannot PROVE is REJECTED (never shown as if attested)");
}

/// A genuine 0-value output must not be false-rejected.
#[test]
fn honest_zero_value_output_is_accepted() {
    case(
        "honest_zero_value_output_is_accepted",
        "a well-formed PCZT that carries a genuine 0-value output beside a real payment",
    );
    let ufvk = our_ufvk();
    let result = pczt_validate_inner(
        Network::from_str("test").unwrap(),
        load_pczt("honest_zero_value_output"),
        &ufvk,
    );
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "verifying value-0 outputs must not false-reject genuine zero-value/padding outputs"
    );
    verdict("a genuine zero-value output is ACCEPTED (no false reject)");
}

/// The "hidden output": a value-0 output whose signed commitment is for a nonzero note is now refused.
#[test]
fn hidden_zero_value_output_is_refused() {
    case(
        "hidden_zero_value_output_is_refused",
        "a 0-value output whose signed note commitment cannot be reproduced (the hidden-output trick)",
    );
    let ufvk = our_ufvk();
    let result = pczt_validate_inner(
        Network::from_str("test").unwrap(),
        load_pczt("hidden_zero_value_output"),
        &ufvk,
    );
    narrate_validate(&result);
    let err = result.expect_err("a value-0 output that fails its commitment check must be refused");
    assert!(
        err.to_string().contains("hidden output"),
        "must be refused specifically via the value-0 commitment check, got: {err}"
    );
    verdict("a value-0 output is no longer skipped — it is commitment-checked and REFUSED");
}

/// A spend whose value-commitment trapdoor (`rcv`) is stripped leaves the balance uncheckable.
/// Tolerating that would let a hidden value-0 spend move real funds into the fee past the display,
/// so a missing trapdoor must be refused — not only an outright value-commitment mismatch.
#[test]
fn cleared_value_commitment_trapdoor_is_refused() {
    case(
        "cleared_value_commitment_trapdoor_is_refused",
        "an honest PCZT whose value-commitment trapdoor (rcv) was stripped from an action",
    );
    let ufvk = our_ufvk();
    let tampered = Redactor::new(load_pczt("honest_zero_value_output"))
        .redact_orchard_with(|mut o| o.redact_action(0, |mut a| a.clear_rcv()))
        .finish();
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), tampered, &ufvk);
    narrate_validate(&result);
    let err = result.expect_err("a stripped value-commitment trapdoor must be refused");
    assert!(
        err.to_string().contains("value commitment"),
        "must be refused via the value-commitment check, got: {err}"
    );
    verdict("a missing value-commitment trapdoor is REFUSED (not tolerated as padding)");
}

/// The canonical txid is recoverable from a PCZT's effecting data alone, is well-formed in the same
/// 32-byte lowercase-hex shape the wallet reports, and does not change when the PCZT is signed —
/// across Orchard, Sapling and Ironwood. That sig-independence is what lets the signer bind an
/// approval to the exact id the untrusted page reports only after it has proved and broadcast.
#[test]
fn pczt_txid_is_well_formed_and_unchanged_by_signing() {
    for name in [
        "honest_bridge_deposit",
        "sapling_change",
        "turnstile_migration",
    ] {
        let before =
            pczt_txid_inner(load_pczt(name)).unwrap_or_else(|e| panic!("txid for {name}: {e}"));
        assert_eq!(before.len(), 64, "{name}: txid must be 32 bytes of hex");
        assert!(
            before
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
            "{name}: txid must be lowercase hex to match the wallet, got {before}"
        );
        // Deterministic for a given PCZT.
        assert_eq!(
            before,
            pczt_txid_inner(load_pczt(name)).unwrap(),
            "{name}: txid must be deterministic"
        );
        // Signing adds spend-auth signatures but changes no effecting data, so the id is identical.
        let signed = block_on(pczt_sign_inner(
            Network::from_str("test").unwrap(),
            load_pczt(name),
            our_usk(),
            our_seed_fp(),
        ))
        .unwrap_or_else(|e| panic!("sign {name}: {e}"));
        assert_eq!(
            before,
            pczt_txid_inner(signed).unwrap(),
            "{name}: signing must not change the txid"
        );
    }
}

/// Minimal executor: `pczt_sign_inner` is `async` but never `.await`s, so one poll completes it (the `Pending` arm panics if that ever changes).
fn block_on<F: std::future::Future>(fut: F) -> F::Output {
    use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
    const VTABLE: RawWakerVTable = RawWakerVTable::new(
        |_| RawWaker::new(std::ptr::null(), &VTABLE),
        |_| {},
        |_| {},
        |_| {},
    );
    let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
    let mut cx = Context::from_waker(&waker);
    let mut fut = std::pin::pin!(fut);
    match fut.as_mut().poll(&mut cx) {
        Poll::Ready(v) => v,
        Poll::Pending => {
            panic!("pczt_sign_inner unexpectedly awaited; this poller does not drive I/O")
        }
    }
}

fn our_usk() -> zcash_keys::keys::UnifiedSpendingKey {
    zcash_keys::keys::UnifiedSpendingKey::from_seed(
        &Network::TestNetwork,
        TEST_SEED,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive USK from TEST_SEED")
}

fn our_seed_fp() -> zip32::fingerprint::SeedFingerprint {
    zip32::fingerprint::SeedFingerprint::from_seed(TEST_SEED).expect("seed fingerprint")
}

/// `pczt_sign` is gated on the validator, so a caller skipping `pczt_validate` still can't sign a hidden output.
#[test]
fn sign_refuses_a_pczt_that_fails_validation() {
    case(
        "sign_refuses_a_pczt_that_fails_validation",
        "the signer is called directly (no prior pczt_validate) on a hidden-output PCZT",
    );
    let result = block_on(pczt_sign_inner(
        Network::TestNetwork,
        load_pczt("hidden_zero_value_output"),
        our_usk(),
        our_seed_fp(),
    ));
    let err = result.expect_err("pczt_sign must refuse a PCZT that fails validation");
    line(&format!("sign → REJECTED: {err}"));
    assert!(
        err.to_string().contains("hidden output"),
        "sign must refuse via the trusted validator, got: {err}"
    );
    verdict("signing is structurally gated on validation — it cannot sign a hidden output");
}

/// Every spend with a value carries a signature that verifies against this transaction. Without the
/// count, a PCZT whose spends the signer skipped would pass as "signed".
fn assert_real_spends_signed(pczt: pczt::Pczt) {
    let mut orchard = vec![];
    let mut ironwood = vec![];
    let mut sapling = vec![];
    let real = |v: &Option<orchard::value::NoteValue>| v.map(|v| v.inner()) != Some(0);
    Verifier::new(pczt.clone())
        .with_orchard::<Infallible, _>(|b| {
            for (i, a) in b.actions().iter().enumerate() {
                if real(a.spend().value()) {
                    orchard.push((i, a.spend().spend_auth_sig().clone()));
                }
            }
            Ok(())
        })
        .expect("orchard bundle")
        .with_ironwood::<Infallible, _>(|b| {
            for (i, a) in b.actions().iter().enumerate() {
                if real(a.spend().value()) {
                    ironwood.push((i, a.spend().spend_auth_sig().clone()));
                }
            }
            Ok(())
        })
        .expect("ironwood bundle")
        .with_sapling::<Infallible, _>(|b| {
            for (i, s) in b.spends().iter().enumerate() {
                if s.value().map(|v| v.inner()) != Some(0) {
                    sapling.push((i, *s.spend_auth_sig()));
                }
            }
            Ok(())
        })
        .expect("sapling bundle");
    assert!(
        !(orchard.is_empty() && ironwood.is_empty() && sapling.is_empty()),
        "expected a shielded spend"
    );
    // Applying a signature verifies it against the spend's `rk` and the transaction's sighash.
    let mut signer = Signer::new(pczt).expect("signer");
    for (i, sig) in orchard {
        signer
            .apply_orchard_signature(i, sig.expect("Orchard spend is signed"))
            .expect("Orchard signature verifies");
    }
    for (i, sig) in ironwood {
        signer
            .apply_ironwood_signature(i, sig.expect("Ironwood spend is signed"))
            .expect("Ironwood signature verifies");
    }
    for (i, sig) in sapling {
        signer
            .apply_sapling_signature(i, sig.expect("Sapling spend is signed"))
            .expect("Sapling signature verifies");
    }
}

/// The validation gate must not break honest signing.
#[test]
fn sign_accepts_an_honest_pczt() {
    case(
        "sign_accepts_an_honest_pczt",
        "the signer is called on a well-formed honest PCZT",
    );
    let signed = block_on(pczt_sign_inner(
        Network::TestNetwork,
        load_pczt("honest_bridge_deposit"),
        our_usk(),
        our_seed_fp(),
    ))
    .expect("the validation gate must not reject an honest PCZT");
    assert_real_spends_signed(signed);
    verdict("an honest PCZT still signs — the gate adds no false reject");
}

/// Sapling coverage: a 1-recipient payment is padded to a genuine value-0 dummy output, which must not be false-rejected.
#[test]
fn honest_sapling_sweep_is_accepted() {
    case(
        "honest_sapling_sweep_is_accepted",
        "a 1-recipient Sapling payment (builder-padded to a value-0 dummy output)",
    );
    let ufvk = our_ufvk();
    let result = pczt_validate_inner(
        Network::from_str("test").unwrap(),
        load_pczt("sapling_sweep"),
        &ufvk,
    );
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "a genuine Sapling value-0 padding output must not be false-rejected"
    );
    verdict("a builder-padded Sapling value-0 output is ACCEPTED (no false reject)");
}

/// The sign gate must not break Sapling signing (also exercises the PGK-attach path).
#[test]
fn sign_accepts_a_sapling_pczt() {
    case(
        "sign_accepts_a_sapling_pczt",
        "the signer is called on an honest Sapling PCZT (gate + PGK-attach path)",
    );
    let signed = block_on(pczt_sign_inner(
        Network::TestNetwork,
        load_pczt("sapling_change"),
        our_usk(),
        our_seed_fp(),
    ))
    .expect("the validation gate must not reject an honest Sapling PCZT");
    assert_real_spends_signed(signed);
    verdict("an honest Sapling PCZT still signs — the gate + PGK path is intact");
}

/// A Sapling change note is spent from the internal scope, which uses a different nullifier
/// key. describe must attribute it as ours (not foreign) so validate accepts the spend.
#[test]
fn sapling_internal_change_note_is_spendable() {
    case(
        "sapling_internal_change_note_is_spendable",
        "spend our INTERNAL (change) Sapling note → pay the bridge",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("sapling_internal_spend");
    line("fixture: sapling_internal_spend.pczt (spend our internal change note 100k → bridge 90k)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed on an internal-note spend");
    narrate_describe(&summary);

    // The internal change note is attributed as our input, not a foreign spend.
    assert_eq!(
        summary.total_in, 100_000,
        "the internal change note must count as our spend"
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "spending our own internal change note must validate, not be refused as foreign"
    );

    // The signer collects this spend (its stamped derivation marks it ours) and attaches the
    // internal proof-generation key — the one fixture that actually drives sign_sapling.
    let signed = block_on(pczt_sign_inner(
        Network::from_str("test").unwrap(),
        load_pczt("sapling_internal_spend"),
        our_usk(),
        our_seed_fp(),
    ))
    .expect("signing our own internal change note must succeed");
    assert_real_spends_signed(signed);
    verdict("internal (change) Sapling note recognised as ours, validated, and signed");
}

/// A payment whose `user_address` is absent cannot be shown as a verified recipient → refuse.
#[test]
fn recipient_missing_is_refused() {
    case(
        "recipient_missing_is_refused",
        "an external payment whose user_address field was stripped",
    );
    let result = pczt_validate_inner(
        Network::from_str("test").unwrap(),
        load_pczt("recipient_missing"),
        &our_ufvk(),
    );
    narrate_validate(&result);
    let err = result.expect_err("a payment with no verifiable recipient must be refused");
    assert!(
        err.to_string().contains("recipient"),
        "must be refused for an unverifiable recipient, got: {err}"
    );
    verdict("a payment with no user_address to verify is REFUSED");
}

/// A payment whose `user_address` names a different address than it actually pays → refuse.
#[test]
fn recipient_mismatch_is_refused() {
    case(
        "recipient_mismatch_is_refused",
        "an external output whose user_address does not pay the output's real receiver",
    );
    let result = pczt_validate_inner(
        Network::from_str("test").unwrap(),
        load_pczt("recipient_mismatch"),
        &our_ufvk(),
    );
    narrate_validate(&result);
    let err = result.expect_err("a user_address that doesn't pay the recipient must be refused");
    assert!(
        err.to_string().contains("recipient"),
        "must be refused for an unverifiable recipient, got: {err}"
    );
    verdict("a user_address bound to the wrong receiver is REFUSED");
}

/// An honest payment surfaces its verified `user_address` on the summary for the dialog.
#[test]
fn honest_payment_recipient_is_surfaced() {
    case(
        "honest_payment_recipient_is_surfaced",
        "an honest external payment carries a verified user_address for the Pays line",
    );
    let summary = pczt_describe_inner(
        Network::from_str("test").unwrap(),
        load_pczt("honest_bridge_deposit"),
        &our_ufvk(),
    )
    .expect("describe an honest PCZT");
    let payment = summary
        .outputs
        .iter()
        .find(|o| !o.is_change)
        .expect("a payment output");
    assert!(
        payment.user_address.is_some(),
        "the payment output must carry a verified user_address to display"
    );
    verdict("the verified recipient address is surfaced for the dialog to show");
}

/// The bridge's Orchard address, encoded as `pczt_describe_inner` encodes a
/// recovered Orchard/Ironwood recipient (a UA with only an Orchard receiver —
/// Ironwood reuses the Orchard UA receiver).
fn bridge_orchard_addr() -> String {
    let network = Network::from_str("test").expect("valid network");
    let ofvk = ufvk_for_seed(BRIDGE_SEED)
        .orchard()
        .expect("UFVK has an Orchard key")
        .clone();
    let addr = ofvk.address_at(0u32, orchard::keys::Scope::External);
    UnifiedAddress::from_receivers(Some(addr), None, None, None, None)
        .expect("orchard-only UA")
        .encode(&network)
}

/// NU6.3 Ironwood: an honest Ironwood-pool payment under our key must be
/// described as an `ironwood`-pool output (commitment-bound), surface the true
/// recipient, and validate. This exercises the `.with_ironwood()` describe arm —
/// the Ironwood analogue of `honest_pczt_is_accepted` — proving Ironwood is
/// walked by the same trusted-display path as Orchard.
#[test]
fn ironwood_payment_is_described_and_accepted() {
    case(
        "ironwood_payment_is_described_and_accepted",
        "NU6.3: value goes into the Ironwood pool, paying a FOREIGN address (the bridge)",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("honest_ironwood");
    line("fixture: honest_ironwood.pczt (spend our v3 note → pay bridge 90k, fee 10k)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed on an Ironwood PCZT");
    narrate_describe(&summary);

    let ironwood_outs: Vec<_> = summary
        .outputs
        .iter()
        .filter(|o| o.pool == "ironwood")
        .collect();
    assert_eq!(
        ironwood_outs.len(),
        1,
        "expected exactly one ironwood-pool output"
    );
    assert!(
        ironwood_outs
            .iter()
            .any(|o| o.recipient.as_deref() == Some(bridge_orchard_addr().as_str())),
        "describe must surface the true Ironwood recipient"
    );
    assert!(
        ironwood_outs.iter().all(|o| o.verified),
        "the Ironwood output must be commitment-bound (verified)"
    );

    // Spending an Ironwood note to pay within the Ironwood pool keeps value in one
    // pool, so it is NOT a migration (which moves value in from another pool). It is
    // shown as an ordinary payment — the bridge recipient above is surfaced and verified.
    assert!(
        summary.migration.is_none(),
        "an Ironwood-to-Ironwood payment must not be recognised as a migration"
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "a balanced Ironwood spend under our key must validate"
    );
    verdict("Ironwood-to-Ironwood payment is described + verified, and NOT misclassified as a migration");
}

/// Orchard funds paid to someone else's unified address are delivered as an Ironwood output. That is
/// an ordinary payment: calling it a migration would warn about an honest transaction.
#[test]
fn orchard_to_ironwood_payment_is_not_a_migration() {
    case(
        "orchard_to_ironwood_payment_is_not_a_migration",
        "Orchard funds pay a third party, delivered in the Ironwood pool",
    );
    let ufvk = our_ufvk();
    let summary = pczt_describe_inner(
        Network::TestNetwork,
        load_pczt("orchard_to_ironwood_payment"),
        &ufvk,
    )
    .expect("describe must succeed on a cross-pool payment");
    narrate_describe(&summary);
    assert!(summary.migration.is_none());
    let out = &summary.outputs[0];
    assert!(!out.is_ours);
    assert_eq!(out.recipient.as_deref(), Some(attacker_addr().as_str()));
    pczt_validate_inner(
        Network::TestNetwork,
        load_pczt("orchard_to_ironwood_payment"),
        &ufvk,
    )
    .expect("a cross-pool payment must validate");
    verdict("shown as a payment to its real recipient, not as a migration");
}

/// NU6.3 Path-A **turnstile** migration — the real cross-pool shape: an Orchard
/// bundle spending our note (value leaving Orchard) + an Ironwood bundle with one
/// output paying our own address (value entering Ironwood), netting a fee. This is
/// the closest faithful test to what the Snap sees for a live migration. `describe`
/// must count the Orchard spend as input and the Ironwood output as output, produce
/// the correct fee, recognise a clean self-migration, and `validate` must accept.
#[test]
fn turnstile_migration_end_to_end() {
    case(
        "turnstile_migration_end_to_end",
        "the REAL migration: an Orchard spend (out) + an Ironwood output (in), one v6 tx",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("turnstile_migration");
    line("fixture: turnstile_migration.pczt (Orchard spend 100k → Ironwood 90k to us, fee 10k)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed on a turnstile migration PCZT");
    narrate_describe(&summary);

    // Value crosses the turnstile: 100_000 spent from Orchard, 90_000 into Ironwood,
    // 10_000 fee. This IS the turnstile value identity the validator checks.
    assert_eq!(summary.total_in, 100_000, "the Orchard spend is our input");
    assert_eq!(
        summary.total_out, 90_000,
        "the Ironwood output is the migrated value"
    );
    assert_eq!(summary.fee, 10_000, "fee = Orchard out − Ironwood in");

    // Exactly one displayed output: the Ironwood note, to us, commitment-bound.
    assert_eq!(
        summary.outputs.len(),
        1,
        "only the Ironwood output is displayed"
    );
    let out = &summary.outputs[0];
    assert_eq!(out.pool, "ironwood");
    assert!(out.is_ours, "the migration output pays our own address");
    assert!(out.verified, "the Ironwood output must be commitment-bound");

    // Recognised as a clean Path-A self-migration.
    let m = summary
        .migration
        .as_ref()
        .expect("a cross-pool Orchard→Ironwood tx must be recognised as a migration");
    assert_eq!(m.amount, 90_000);
    assert_eq!(
        m.source_pool, "orchard",
        "the value is drawn from the Orchard pool that is spent"
    );

    // Layer B accepts the turnstile: spends ours, balances, verified, fee in band.
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "a well-formed turnstile migration under our key must validate"
    );
    verdict("full Orchard→Ironwood migration: in/out/fee correct, self-migration, ACCEPTED");
}

/// The sign gate must accept a well-formed migration: `pczt_sign_inner` collects and signs the
/// migration's Orchard spend (the Ironwood side is output-only, so there is no Ironwood spend).
#[test]
fn sign_accepts_a_turnstile_migration() {
    case(
        "sign_accepts_a_turnstile_migration",
        "the signer is called on a well-formed Orchard→Ironwood self-migration",
    );
    let signed = block_on(pczt_sign_inner(
        Network::TestNetwork,
        load_pczt("turnstile_migration"),
        our_usk(),
        our_seed_fp(),
    ))
    .expect("the validation gate must not reject a well-formed migration");
    assert_real_spends_signed(signed);
    verdict("a clean turnstile migration signs — its Orchard spend is signed");
}

/// An Ironwood-pool spend must sign: `pczt_sign_inner` collects the Ironwood action and drives
/// sign_ironwood — the Ironwood spend-authorization path.
#[test]
fn sign_accepts_an_ironwood_pczt() {
    case(
        "sign_accepts_an_ironwood_pczt",
        "the signer is called on an honest Ironwood-pool payment",
    );
    let signed = block_on(pczt_sign_inner(
        Network::TestNetwork,
        load_pczt("honest_ironwood"),
        our_usk(),
        our_seed_fp(),
    ))
    .expect("the signer must sign an honest Ironwood spend");
    assert_real_spends_signed(signed);
    verdict("an honest Ironwood payment signs — sign_ironwood exercised");
}

/// The bridge's transparent address (external/0), encoded exactly as
/// `pczt_describe_inner` encodes a recovered transparent recipient.
fn bridge_taddr() -> String {
    let network = Network::from_str("test").unwrap();
    let pk = ufvk_for_seed(BRIDGE_SEED)
        .transparent()
        .expect("UFVK has a transparent key")
        .derive_address_pubkey(
            TransparentKeyScope::EXTERNAL,
            NonHardenedChildIndex::from_index(0).unwrap(),
        )
        .expect("derive external/0 pubkey");
    TransparentAddress::from_pubkey(&pk).encode(&network)
}

/// A transparent spend of OUR own coin must be attributed (viewing-key-only, via
/// the transparent component of the UFVK) and accepted — and `describe` must
/// surface the true transparent recipient from the output script.
#[test]
fn transparent_input_under_our_key_is_accepted() {
    case(
        "transparent_input_under_our_key_is_accepted",
        "spend OUR OWN transparent coin (attributed viewing-key-only) and pay the bridge",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("honest_transparent");
    line("fixture: honest_transparent.pczt (spend our t-coin 100k → bridge 90k, fee 10k)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed on a transparent PCZT");
    narrate_describe(&summary);
    line(&format!(
        "expected bridge t-address = {}",
        short(Some(&bridge_taddr()))
    ));
    assert!(
        summary
            .outputs
            .iter()
            .any(|o| o.recipient.as_deref() == Some(bridge_taddr().as_str()) && !o.is_change),
        "describe must surface the true transparent recipient from the output script"
    );
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "a transparent input re-derivable from our UFVK must be attributed and accepted"
    );
    verdict("our own transparent coin is attributed + accepted, real recipient surfaced");
}

/// A transparent spend of a coin under a FOREIGN key must never be co-signed:
/// our UFVK cannot re-derive its pubkey, so the spend is unattributable.
#[test]
fn foreign_transparent_input_is_rejected() {
    case(
        "foreign_transparent_input_is_rejected",
        "the PCZT spends a transparent coin that is NOT ours (our key can't re-derive it)",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("foreign_transparent");
    line("fixture: foreign_transparent.pczt (spends a coin under the FOREIGN key)");

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_err(),
        "a transparent input not re-derivable from our UFVK must be refused"
    );
    verdict("a foreign transparent input is REJECTED (unattributable ⇒ unsafe to co-sign)");
}

/// A Sapling spend under our key with a payment + change output: `describe` must
/// distinguish the internal-scope change from the external payment, and the
/// balanced transaction must validate.
#[test]
fn sapling_change_is_detected() {
    case(
        "sapling_change_is_detected",
        "a Sapling spend with one payment out + one change output back to us",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("sapling_change");
    line("fixture: sapling_change.pczt (spend 100k → bridge 50k + internal change 40k, fee 10k)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed on a Sapling PCZT");
    narrate_describe(&summary);
    let sapling_outs: Vec<_> = summary
        .outputs
        .iter()
        .filter(|o| o.pool == "sapling")
        .collect();
    assert_eq!(
        sapling_outs.len(),
        2,
        "expected a payment and a change Sapling output"
    );
    assert!(
        sapling_outs.iter().any(|o| o.is_change),
        "the internal-scope output must be flagged as change"
    );
    assert!(
        sapling_outs.iter().any(|o| !o.is_change),
        "the external payment must NOT be flagged as change"
    );
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "a balanced Sapling spend under our key must validate"
    );
    verdict("change (internal scope) is told apart from the external payment; ACCEPTED");
}

/// A change-only consolidation with its `user_address` stripped must still validate
/// via the scope (is_ours) exemption — guarding that exemption against regressing.
#[test]
fn honest_change_only_is_accepted() {
    case(
        "honest_change_only_is_accepted",
        "a consolidation with a single change output and no user_address",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("honest_change_only");
    line("fixture: honest_change_only.pczt (spend 100k → internal change 90k, fee 10k, no user_address)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    let change = summary
        .outputs
        .iter()
        .find(|o| o.is_change)
        .expect("a change output");
    assert!(
        change.user_address.is_none(),
        "an exempted change output must never surface a user_address to display"
    );
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "change recognised by internal scope needs no user_address and must validate"
    );
    verdict("change is exempted by internal scope, not by a present user_address; ACCEPTED");
}

/// A payment to our own external address (is_ours) is exempt, so `describe` must
/// suppress its `user_address` rather than surface it, and it must still validate.
#[test]
fn external_self_send_suppresses_user_address() {
    case(
        "external_self_send_suppresses_user_address",
        "a payment to our own external address carrying a user_address",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("self_send_external");
    line("fixture: self_send_external.pczt (spend 100k → our own external addr 90k, fee 10k)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    let out = summary
        .outputs
        .iter()
        .find(|o| o.is_ours && !o.is_change)
        .expect("an external self-send output");
    assert!(
        out.user_address.is_none(),
        "an exempt (is_ours) output must never surface a possibly-unverified user_address"
    );
    assert!(
        out.verified,
        "the self-send output is bound to the signed cmx"
    );
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "an external self-send under our own key must validate"
    );
    verdict("an is_ours output is exempt and surfaces no unverified address; ACCEPTED");
}

/// A commitment-bound output whose `enc_ciphertext` was corrupted must be refused: the dialog
/// would show it `verified`, yet the recipient could never discover the payment. (Issue D.)
#[test]
fn tampered_ciphertext_is_refused() {
    case(
        "tampered_ciphertext_is_refused",
        "an output with a valid note commitment but a corrupted ciphertext the recipient can't decrypt",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("tampered_ciphertext");
    line(
        "fixture: tampered_ciphertext.pczt (honest payment, enc_ciphertext flipped after building)",
    );

    // The commitment still binds the displayed output, so Layer A alone would show it verified.
    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe still succeeds");
    narrate_describe(&summary);
    assert!(
        summary.outputs.iter().any(|o| o.verified),
        "the note commitment is intact, so the output is still commitment-bound"
    );

    // ...but the ciphertext cannot be recovered, so Layer B refuses to sign.
    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    let err = result.expect_err("a tampered ciphertext must be refused");
    assert!(
        format!("{err:?}").contains("ciphertext"),
        "refusal must cite the unverifiable ciphertext, got: {err:?}"
    );
    verdict("a commitment-bound but undiscoverable output is REJECTED (recipient-safety gate)");
}

/// An honest payment carrying a text memo must surface that memo in the trusted display. (Issue D.)
#[test]
fn payment_memo_is_surfaced() {
    case(
        "payment_memo_is_surfaced",
        "a real payment with a memo — the dialog must show the memo, not drop it",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("honest_memo");
    line("fixture: honest_memo.pczt (pay bridge 90k with memo \"Payment for invoice 42\")");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt, &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    let paid = summary
        .outputs
        .iter()
        .find(|o| o.value == 90_000)
        .expect("the payment output");
    assert_eq!(
        paid.memo.as_deref(),
        Some("Payment for invoice 42"),
        "the recovered memo must be surfaced for the dialog"
    );
    verdict("the payment memo is RECOVERED and surfaced for the user to see before approving");
}

/// Exactly what `OvkPolicy::Sender` produces: an external payment (external OVK) plus change with
/// NO OVK (its out_ciphertext is random). The ciphertext gate must accept both — the payment via
/// OVK recovery, the change via IVK trial-decryption. Guards against refusing real sends. (Issue D.)
#[test]
fn realistic_sender_policy_send_is_accepted() {
    case(
        "realistic_sender_policy_send_is_accepted",
        "a production-shaped send: external payment + change carrying no recoverable OVK",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("realistic_send");
    line("fixture: realistic_send.pczt (pay bridge 50k w/ external OVK + 40k change w/ NO OVK)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    assert!(
        summary.outputs.iter().any(|o| o.is_change),
        "the change output must be present"
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "change built with no OVK (as Sender produces) must still validate via IVK decryption"
    );
    verdict("a real Sender-policy send (change has no OVK) is ACCEPTED via the IVK path");
}

/// The audit's actual repro: a change output (no OVK, as Sender produces) with a corrupted
/// enc_ciphertext. cmx verifies, but IVK trial-decryption fails, so the gate refuses — the user's
/// own change must not be made silently undiscoverable. Proves the IVK path validates, not merely
/// accepts. (Issue D.)
#[test]
fn tampered_change_is_refused() {
    case(
        "tampered_change_is_refused",
        "our own change output with a valid commitment but a corrupted ciphertext we can't decrypt",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("tampered_change");
    line("fixture: tampered_change.pczt (change w/ no OVK, enc_ciphertext flipped after building)");

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    let err = result.expect_err("a tampered change ciphertext must be refused");
    assert!(
        format!("{err:?}").contains("ciphertext"),
        "refusal must cite the unverifiable ciphertext, got: {err:?}"
    );
    verdict("a tampered own-change output is REJECTED via the IVK path (not silently signed)");
}

/// A memo with embedded newlines (an attempt to forge extra dialog lines) must be flattened to a
/// single line before display. (Issue D hardening.)
#[test]
fn memo_control_chars_are_sanitized() {
    case(
        "memo_control_chars_are_sanitized",
        "a payment memo embeds newlines to mimic the dialog's own trusted lines",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("spoof_memo");
    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt, &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    let paid = summary
        .outputs
        .iter()
        .find(|o| o.value == 90_000)
        .expect("the payment output");
    let memo = paid.memo.as_deref().expect("memo present");
    assert!(
        !memo.contains('\n') && !memo.contains('\r'),
        "newlines must be folded so the memo cannot forge dialog lines, got: {memo:?}"
    );
    assert!(
        memo.contains("Pay bridge") && memo.contains("attacker"),
        "the (now single-line) text is preserved: {memo:?}"
    );
    verdict("a newline-laden memo is flattened to one line; no forged dialog rows");
}

/// A non-text (arbitrary-bytes) memo cannot be faithfully shown to the signer. It must be refused
/// rather than silently displayed as "no memo", so no hidden payload is signed unseen.
#[test]
fn binary_memo_is_refused() {
    case(
        "binary_memo_is_refused",
        "a payment whose memo is arbitrary non-text bytes the dialog cannot display",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("binary_memo");
    line("fixture: binary_memo.pczt (pay bridge 90k with a ZIP-302 arbitrary-bytes memo)");

    // describe does not refuse; it simply shows no memo row for the output.
    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    let paid = summary
        .outputs
        .iter()
        .find(|o| o.value == 90_000)
        .expect("the payment output");
    assert!(
        paid.memo.is_none(),
        "a non-text memo must not be surfaced as display text, got: {:?}",
        paid.memo
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    let err = result.expect_err("a non-text memo must be refused");
    assert!(
        format!("{err:?}").contains("memo"),
        "refusal must cite the undisplayable memo, got: {err:?}"
    );
    verdict("a non-text memo is REFUSED, never signed as a hidden payload");
}

/// A long text memo must be shown to the signer in full: a service can key credit to any part of it.
/// (Issue D.)
#[test]
fn long_memo_is_shown_in_full() {
    case("long_memo_is_shown_in_full", "a 300-character text memo");
    let ufvk = our_ufvk();
    let pczt = load_pczt("long_memo");
    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt, &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    let paid = summary
        .outputs
        .iter()
        .find(|o| o.value == 90_000)
        .expect("the payment output");
    assert_eq!(
        paid.memo.as_deref(),
        Some("A".repeat(300).as_str()),
        "the whole memo must be surfaced, with nothing cut or added"
    );
    verdict("a long memo is shown in full");
}

/// A zero expiry never expires: a signed copy could be withheld and broadcast later, so refuse.
#[test]
fn expiry_disabled_is_refused() {
    case(
        "expiry_disabled_is_refused",
        "a payment with expiry height 0 — the signed tx would never expire",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("expiry_disabled");
    line("fixture: expiry_disabled.pczt (honest payment, expiry_height = 0)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    assert_eq!(
        summary.expiry_height, 0,
        "the summary must surface the disabled expiry"
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    let err = result.expect_err("a zero expiry height must be refused");
    assert!(
        format!("{err:?}").contains("expiry"),
        "refusal must cite the disabled expiry, got: {err:?}"
    );
    verdict("a never-expiring transaction is REJECTED (bounded-lifetime gate)");
}

/// An expiry set absurdly far in the future keeps the signed tx valid for many years, so a copy
/// could be withheld and broadcast long after approval. The absolute ceiling must refuse it.
#[test]
fn far_future_expiry_is_refused() {
    case(
        "far_future_expiry_is_refused",
        "a payment whose expiry height is implausibly far in the future",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("expiry_far_future");
    line("fixture: expiry_far_future.pczt (honest payment, expiry_height = 30,000,000)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    assert_eq!(
        summary.expiry_height, 30_000_000,
        "the summary must surface the far-future expiry"
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    let err = result.expect_err("a far-future expiry height must be refused");
    assert!(
        format!("{err:?}").contains("expiry"),
        "refusal must cite the implausible expiry, got: {err:?}"
    );
    verdict("a transaction valid for many years is REJECTED (bounded-lifetime gate)");
}

/// A nonzero lock time could delay the tx; webzjs never sets one, so refuse.
#[test]
fn future_lock_time_is_refused() {
    case(
        "future_lock_time_is_refused",
        "a payment carrying a nonzero lock time — webzjs never builds one",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("future_lock_time");
    line("fixture: future_lock_time.pczt (honest payment, lock_time = 500_000)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    assert_eq!(
        summary.lock_time, 500_000,
        "the lock time must be computed in-core and surfaced"
    );

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    let err = result.expect_err("a nonzero lock time must be refused");
    assert!(
        format!("{err:?}").contains("lock time"),
        "refusal must cite the lock time, got: {err:?}"
    );
    verdict("a lock-timed transaction is REJECTED (bounded-lifetime gate)");
}

/// A real send carries a nonzero expiry and no lock time, and must still pass the gate.
#[test]
fn honest_send_has_bounded_lifetime() {
    case(
        "honest_send_has_bounded_lifetime",
        "a real send must carry a nonzero expiry and zero lock time, and still validate",
    );
    let ufvk = our_ufvk();
    let pczt = load_pczt("honest_bridge_deposit");
    line("fixture: honest_bridge_deposit.pczt (pay bridge 50k + 40k change)");

    let summary = pczt_describe_inner(Network::from_str("test").unwrap(), pczt.clone(), &ufvk)
        .expect("describe must succeed");
    narrate_describe(&summary);
    assert!(
        summary.expiry_height != 0,
        "an honest send must carry a bounded (nonzero) expiry"
    );
    assert_eq!(summary.lock_time, 0, "an honest send sets no lock time");

    let result = pczt_validate_inner(Network::from_str("test").unwrap(), pczt, &ufvk);
    narrate_validate(&result);
    assert!(
        result.is_ok(),
        "the lifetime gate must accept a normal bounded send"
    );
    verdict("a normal send (bounded expiry, no lock time) is ACCEPTED");
}

/// `OvkPolicy::Sender` encrypts an output under the OVK of the pool being SPENT. These are the
/// payments and the sweep the wallet builds whenever value changes pool, and all must be signable.
#[test]
fn cross_pool_transactions_are_accepted_and_signed() {
    let ufvk = our_ufvk();
    for (name, pool, is_migration) in [
        ("sapling_to_ironwood_payment", "ironwood", false),
        ("sapling_to_ironwood_sweep", "ironwood", true),
        ("orchard_to_sapling_payment", "sapling", false),
    ] {
        case(name, "value leaves one shielded pool for another");
        let summary = pczt_describe_inner(Network::TestNetwork, load_pczt(name), &ufvk)
            .expect("describe must succeed");
        narrate_describe(&summary);
        assert!(summary.outputs.iter().all(|o| o.verified && o.pool == pool));
        assert_eq!(summary.migration.is_some(), is_migration, "{name}");
        let signed = block_on(pczt_sign_inner(
            Network::TestNetwork,
            load_pczt(name),
            our_usk(),
            our_seed_fp(),
        ))
        .unwrap_or_else(|e| panic!("{name} must validate and sign: {e}"));
        assert_real_spends_signed(signed);
    }
}

/// Paying our own external Sapling address is a self-send: ours, but not change.
#[test]
fn sapling_self_send_is_ours_but_not_change() {
    let ufvk = our_ufvk();
    let summary = pczt_describe_inner(Network::TestNetwork, load_pczt("sapling_self_send"), &ufvk)
        .expect("describe must succeed");
    let out = &summary.outputs[0];
    assert!(out.is_ours && !out.is_change);
    pczt_validate_inner(Network::TestNetwork, load_pczt("sapling_self_send"), &ufvk)
        .expect("a Sapling self-send must validate");
}

/// A coin paid to one of our own transparent addresses is shown with its address, never as change:
/// the site picks the path, and the wallet may not watch it.
#[test]
fn own_transparent_output_is_never_change() {
    let summary = pczt_describe_inner(
        Network::TestNetwork,
        load_pczt("own_transparent_output"),
        &our_ufvk(),
    )
    .expect("describe must succeed");
    let out = &summary.outputs[0];
    assert!(out.is_ours && !out.is_change);
    assert!(out.recipient.is_some());
}

/// A value-0 output that carries a memo is a message to its recipient, so it must be shown.
#[test]
fn zero_value_output_with_a_memo_is_shown() {
    let summary = pczt_describe_inner(
        Network::TestNetwork,
        load_pczt("zero_value_memo"),
        &our_ufvk(),
    )
    .expect("describe must succeed");
    assert_eq!(summary.outputs.len(), 1);
    let out = &summary.outputs[0];
    assert_eq!(out.value, 0);
    assert_eq!(out.memo.as_deref(), Some("Payment for invoice 42"));
    assert_eq!(out.recipient.as_deref(), Some(attacker_addr().as_str()));
}

/// The raw recipient bytes, ciphertext and spend position of the real output/spend in a PCZT.
struct Raw {
    spend_recipient: Vec<u8>,
    ciphertext: Vec<u8>,
}

fn raw_parts(pczt: &pczt::Pczt) -> Raw {
    let mut spend_recipient = vec![];
    let mut ciphertext = vec![];
    macro_rules! walk {
        ($b:expr) => {
            for a in $b.actions() {
                if a.spend().value().map(|v| v.inner()) != Some(0) {
                    spend_recipient = a
                        .spend()
                        .recipient()
                        .unwrap()
                        .to_raw_address_bytes()
                        .to_vec();
                }
                if a.output().value().map(|v| v.inner()) != Some(0) {
                    ciphertext = a.output().encrypted_note().enc_ciphertext.0.to_vec();
                }
            }
        };
    }
    Verifier::new(pczt.clone())
        .with_orchard::<Infallible, _>(|b| {
            walk!(b);
            Ok(())
        })
        .unwrap()
        .with_ironwood::<Infallible, _>(|b| {
            walk!(b);
            Ok(())
        })
        .unwrap()
        .with_sapling::<Infallible, _>(|b| {
            for s in b.spends() {
                if s.value().map(|v| v.inner()) != Some(0) {
                    spend_recipient = s.recipient().unwrap().to_bytes().to_vec();
                }
            }
            for o in b.outputs() {
                if o.value().map(|v| v.inner()) != Some(0) {
                    ciphertext = o.enc_ciphertext().to_vec();
                }
            }
            Ok(())
        })
        .unwrap();
    Raw {
        spend_recipient,
        ciphertext,
    }
}

fn find(bytes: &[u8], needle: &[u8]) -> usize {
    bytes
        .windows(needle.len())
        .position(|w| w == needle)
        .expect("bytes present in the serialized PCZT")
}

/// One single-spend fixture per shielded pool.
const PER_POOL: [&str; 3] = ["realistic_send", "honest_ironwood", "sapling_sweep"];

/// A spend whose value is declared as 0 while its value commitment holds the real amount would move
/// that amount into the fee unseen. (Issue A.)
#[test]
fn a_spend_falsely_declared_as_zero_is_refused_in_every_pool() {
    for name in PER_POOL {
        let pczt = load_pczt(name);
        let mut bytes = pczt.clone().serialize().expect("serialize");
        // The spend's value follows its recipient: Some(100_000) as a varint. Declare Some(0).
        let mut needle = raw_parts(&pczt).spend_recipient;
        needle.extend([1, 0xA0, 0x8D, 0x06]);
        let end = find(&bytes, &needle) + needle.len();
        bytes.splice(end - 3..end, [0]);
        let forged = pczt::Pczt::parse(&bytes).expect("re-parse");
        let err = pczt_validate_inner(Network::TestNetwork, forged, &our_ufvk())
            .expect_err("a falsely declared spend must be refused");
        line(&format!("{name}: {err}"));
        assert!(
            err.to_string().contains("not under this key")
                || err.to_string().contains("value commitment"),
            "{name}: refused for another reason: {err}"
        );
    }
}

/// A corrupted ciphertext, or a missing or padded recipient address, is refused in every pool.
#[test]
fn tampering_is_refused_in_every_pool() {
    let refused = |name: &str, pczt: pczt::Pczt, why: &str| {
        let err = pczt_validate_inner(Network::TestNetwork, pczt, &our_ufvk())
            .expect_err("a tampered PCZT must be refused");
        assert!(err.to_string().contains(why), "{name}: {err}");
    };
    for name in PER_POOL {
        let pczt = load_pczt(name);
        pczt_validate_inner(Network::TestNetwork, pczt.clone(), &our_ufvk())
            .expect("the untampered fixture validates");

        let mut bytes = pczt.clone().serialize().expect("serialize");
        let at = find(&bytes, &raw_parts(&pczt).ciphertext);
        bytes[at] ^= 0xFF;
        refused(
            name,
            pczt::Pczt::parse(&bytes).expect("re-parse"),
            "ciphertext",
        );

        let no_address = Redactor::new(pczt.clone())
            .redact_orchard_with(|mut o| o.redact_actions(|mut a| a.clear_output_user_address()))
            .redact_ironwood_with(|mut o| o.redact_actions(|mut a| a.clear_output_user_address()))
            .redact_sapling_with(|mut s| s.redact_outputs(|mut o| o.clear_user_address()))
            .finish();
        refused(name, no_address, "recipient address");

        // The decoder tolerates a trailing space, but the dialog would show the padded text.
        let mut bytes = pczt.clone().serialize().expect("serialize");
        let at = find(&bytes, b"utest1");
        // The address is under 128 bytes, so its length prefix is the single byte before it.
        let len = usize::from(bytes[at - 1]);
        assert!(len < 127 && bytes[at..at + len].is_ascii());
        bytes.insert(at + len, b' ');
        bytes[at - 1] += 1;
        refused(
            name,
            pczt::Pczt::parse(&bytes).expect("re-parse"),
            "recipient address",
        );
    }
}
