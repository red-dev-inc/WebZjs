// Copyright 2024 ChainSafe Systems
// SPDX-License-Identifier: Apache-2.0, MIT

//! Generator for the spoof-PCZT regression fixtures consumed by
//! `tests/spoof_pczt.rs`.
//!
//! This is **not a test of behaviour** — it is a committed, deterministic tool
//! that (re)produces the binary `tests/fixtures/*.pczt` files. It stays
//! `#[ignore]`d so it never runs in the normal suite; regenerate the fixtures
//! with:
//!
//!     cargo test -p webzjs-keys --test gen_fixtures -- --ignored
//!
//! ## How the fixtures are built
//!
//! All four are Orchard-only PCZTs on the `"test"` network. We build the Orchard
//! bundle directly via `orchard::builder::Builder` (no proving keys — describe /
//! validate use the `Verifier` role, which never checks the zk-proof), wrap it
//! into a `pczt::Pczt` via `Creator::build_from_parts`, and serialize. The
//! Merkle witness is synthesized by hand (`MerklePath::from_parts` + a
//! self-consistent anchor), since on-chain tree membership is irrelevant to the
//! trusted-display logic.
//!
//! Keys are ZIP-32 UFVKs derived from fixed 32-byte seeds so both this generator
//! and `spoof_pczt.rs` agree on the addresses without hardcoding strings.

use orchard::builder::{Builder, BundleType};
use orchard::bundle::BundleVersion;
use orchard::keys::{FullViewingKey, OutgoingViewingKey, Scope};
use orchard::note::{ExtractedNoteCommitment, Note, RandomSeed, Rho};
use orchard::tree::{Anchor, MerkleHashOrchard, MerklePath};
use orchard::value::NoteValue;
use orchard::Address;

use nonempty::NonEmpty;
use pczt::roles::creator::Creator;
use pczt::roles::redactor::Redactor;
use pczt::roles::updater::Updater;
use pczt::roles::verifier::Verifier;
use std::convert::Infallible;
use zcash_keys::address::{Address as ZcashAddress, UnifiedAddress};

use rand10::rngs::StdRng;
use rand10::{Rng, SeedableRng};

use webzjs_common::Network;
use zcash_keys::keys::UnifiedSpendingKey;
use zcash_primitives::transaction::builder::PcztParts;
use zcash_primitives::transaction::TxVersion;
use zcash_protocol::consensus::{BlockHeight, BranchId, NetworkConstants, Parameters};
use zcash_protocol::value::Zatoshis;
use zcash_protocol::PoolType;

use zcash_transparent::address::TransparentAddress;
use zcash_transparent::builder::TransparentBuilder;
use zcash_transparent::bundle::{OutPoint, TxOut};
use zcash_transparent::keys::{AccountPubKey, NonHardenedChildIndex, TransparentKeyScope};
use zcash_transparent::pczt::Bip32Derivation;
use zip32::fingerprint::SeedFingerprint;

/// Fixed seeds (shared with `spoof_pczt.rs`). `OUR_SEED` is the key the Snap
/// holds; the others stand in for third parties.
const OUR_SEED: &[u8; 32] = &[0x01; 32];
const ATTACKER_SEED: &[u8; 32] = &[0x02; 32];
const BRIDGE_SEED: &[u8; 32] = &[0x03; 32];
const FOREIGN_SEED: &[u8; 32] = &[0x04; 32];

/// The Snap's own v1 seed in the simulated `@metamask/snaps-jest` environment: the
/// m/44'/133' node private key the simulator derives from its default recovery phrase.
/// Fixtures built with this key (on mainnet, the Snap's shipped network) validate and sign
/// against the real Snap, so they can drive its signing RPCs end to end.
const SNAP_ENTROPY: &[u8; 32] = &[
    0x03, 0x82, 0xc9, 0xf1, 0x13, 0x06, 0x60, 0xe6, 0x80, 0x28, 0xc9, 0xe0, 0x9f, 0x88, 0x99, 0x64,
    0x6c, 0xad, 0x8a, 0xd0, 0x16, 0x6f, 0x14, 0x66, 0x6e, 0xb3, 0xcb, 0x2c, 0x29, 0x87, 0xc5, 0x58,
];

/// Derive the Orchard full viewing key for a seed on the test network.
fn orchard_fvk(seed: &[u8; 32]) -> FullViewingKey {
    UnifiedSpendingKey::from_seed(
        &Network::TestNetwork,
        seed,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive USK from seed")
    .to_unified_full_viewing_key()
    .orchard()
    .expect("UFVK has an Orchard key")
    .clone()
}

/// A spendable note owned by `fvk`, of the given value, at the given note-plaintext
/// version (V2 = Orchard pool, V3 = NU6.3 Ironwood pool).
fn make_note_versioned(
    rng: &mut StdRng,
    fvk: &FullViewingKey,
    value: u64,
    version: orchard::note::NoteVersion,
) -> Note {
    let recipient = fvk.address_at(0u32, Scope::External);
    // A small canonical field element is a fine `rho` for an off-chain note.
    let mut rho_bytes = [0u8; 32];
    rho_bytes[0] = 7;
    let rho = Rho::from_bytes(&rho_bytes)
        .into_option()
        .expect("valid rho");
    loop {
        let mut rseed_bytes = [0u8; 32];
        rng.fill_bytes(&mut rseed_bytes);
        let rseed = match RandomSeed::from_bytes(rseed_bytes, &rho).into_option() {
            Some(rseed) => rseed,
            None => continue,
        };
        if let Some(note) =
            Note::from_parts(recipient, NoteValue::from_raw(value), rho, rseed, version)
                .into_option()
        {
            break note;
        }
    }
}

/// A spendable Orchard (V2) note owned by `fvk`.
fn make_note(rng: &mut StdRng, fvk: &FullViewingKey, value: u64) -> Note {
    make_note_versioned(rng, fvk, value, orchard::note::NoteVersion::V2)
}

/// Build an Orchard-only PCZT spending one note under `spend_fvk` and creating
/// the given outputs.
/// Set each output's `user_address` to its recipient as a single-receiver UA, as a real
/// wallet's `create_pczt_from_proposal` does, so the recipient check passes for fixtures.
fn set_orchard_like_user_addresses(
    pczt: pczt::Pczt,
    meta: &orchard::builder::BundleMetadata,
    outputs: &[(Option<OutgoingViewingKey>, Address, u64)],
    ironwood: bool,
) -> pczt::Pczt {
    let entries: Vec<(usize, String)> = outputs
        .iter()
        .enumerate()
        .filter_map(|(i, (_, addr, _))| {
            Some((
                meta.output_action_index(i)?,
                UnifiedAddress::from_receivers(Some(*addr), None, None, None, None)?
                    .encode(&Network::TestNetwork),
            ))
        })
        .collect();
    let updater = Updater::new(pczt);
    let updated = if ironwood {
        updater.update_ironwood_with(|mut up| {
            for (action, ua) in &entries {
                up.update_action_with(*action, |mut a| {
                    a.set_output_user_address(ua.clone());
                    Ok(())
                })?;
            }
            Ok(())
        })
    } else {
        updater.update_orchard_with(|mut up| {
            for (action, ua) in &entries {
                up.update_action_with(*action, |mut a| {
                    a.set_output_user_address(ua.clone());
                    Ok(())
                })?;
            }
            Ok(())
        })
    };
    updated.expect("set user_address").finish()
}

/// Stamp spend 0's ZIP-32 derivation (m/32'/coin'/0') onto the action holding our real
/// Orchard/Ironwood spend, so the signer recognises and signs it.
fn stamp_orchard_like_spend_derivation(
    pczt: pczt::Pczt,
    spend_action: usize,
    seed: &[u8; 32],
    ironwood: bool,
) -> pczt::Pczt {
    let seed_fp = SeedFingerprint::from_seed(seed).expect("seed fingerprint");
    let coin_type = Network::TestNetwork.network_type().coin_type();
    let mut derivation = Some(
        orchard::pczt::Zip32Derivation::parse(
            seed_fp.to_bytes(),
            vec![32 | HARDENED, coin_type | HARDENED, HARDENED],
        )
        .expect("valid orchard zip32 derivation"),
    );
    let updater = Updater::new(pczt);
    let updated = if ironwood {
        updater.update_ironwood_with(|mut up| {
            up.update_action_with(spend_action, |mut a| {
                a.set_spend_zip32_derivation(derivation.take().expect("spend stamped once"));
                Ok(())
            })?;
            Ok(())
        })
    } else {
        updater.update_orchard_with(|mut up| {
            up.update_action_with(spend_action, |mut a| {
                a.set_spend_zip32_derivation(derivation.take().expect("spend stamped once"));
                Ok(())
            })?;
            Ok(())
        })
    };
    updated.expect("set spend zip32_derivation").finish()
}

/// Nonzero `expiry_height` so honest fixtures pass the expiry gate (any nonzero value works).
const FIXTURE_EXPIRY_HEIGHT: u32 = 3_000_040;

fn make_orchard_pczt(
    rng: &mut StdRng,
    spend_fvk: &FullViewingKey,
    spend_value: u64,
    outputs: &[(Option<OutgoingViewingKey>, Address, u64)],
) -> pczt::Pczt {
    make_orchard_pczt_lifetime(
        rng,
        spend_fvk,
        spend_value,
        outputs,
        FIXTURE_EXPIRY_HEIGHT,
        0,
        None,
    )
}

/// As [`make_orchard_pczt`], but with a caller-chosen expiry height and lock time — for the
/// transaction-lifetime fixtures (expiry disabled / nonzero lock time).
fn make_orchard_pczt_lifetime(
    rng: &mut StdRng,
    spend_fvk: &FullViewingKey,
    spend_value: u64,
    outputs: &[(Option<OutgoingViewingKey>, Address, u64)],
    expiry_height: u32,
    lock_time: u32,
    spend_seed: Option<&[u8; 32]>,
) -> pczt::Pczt {
    let note = make_note(rng, spend_fvk, spend_value);
    let cmx: ExtractedNoteCommitment = note.commitment().into();

    // Synthesize a self-consistent witness: arbitrary siblings, anchor computed
    // from them. (The Verifier never checks tree membership.)
    let sibling = MerkleHashOrchard::from_cmx(&cmx);
    let path = MerklePath::from_parts(0, [sibling; 32]);
    let anchor = path.root(cmx);

    // orchard 0.15 (NU6.3): Builder::new now takes the bundle version (Orchard v2 here,
    // i.e. the pre-Ironwood pool) and its flags, and is fallible.
    let mut builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::orchard_v2(),
        BundleVersion::orchard_v2().default_flags(),
        anchor,
    )
    .expect("Builder::new");
    builder
        .add_spend(spend_fvk.clone(), note, path)
        .expect("add_spend");
    for (ovk, recipient, value) in outputs {
        builder
            .add_output(
                ovk.clone(),
                *recipient,
                NoteValue::from_raw(*value),
                [0u8; 512],
            )
            .expect("add_output");
    }

    let (bundle, meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let parts = PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu5,
        lock_time,
        expiry_height: BlockHeight::from_u32(expiry_height),
        transparent: None,
        sapling: None,
        orchard: Some(bundle),
        ironwood: None,
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts (V5 is PCZT-compatible)");
    let pczt = set_orchard_like_user_addresses(pczt, &meta, outputs, false);
    match spend_seed {
        Some(seed) => stamp_orchard_like_spend_derivation(
            pczt,
            meta.spend_action_index(0)
                .expect("the single spend has an action"),
            seed,
            false,
        ),
        None => pczt,
    }
}

/// Build a **mainnet** Orchard self-send PCZT owned by the Snap's own key ([`SNAP_ENTROPY`]).
/// Spends 100_000 of our own note and returns 90_000 to our own external address (10_000 ZIP-317
/// fee), so it passes ownership and balance validation against the Snap's key and drives the full
/// `signPczt` dialog. `expiry_height` / `lock_time` are caller-chosen so the same shape serves both
/// the valid fixture and the lifetime-refusal fixture. Self-contained (mainnet throughout): it does
/// not reuse the test-network helpers, which would encode addresses and the spend derivation for the
/// wrong network.
fn make_snap_orchard_pczt(rng: &mut StdRng, expiry_height: u32, lock_time: u32) -> pczt::Pczt {
    let fvk = UnifiedSpendingKey::from_seed(
        &Network::MainNetwork,
        SNAP_ENTROPY,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive snap USK")
    .to_unified_full_viewing_key()
    .orchard()
    .expect("UFVK has an Orchard key")
    .clone();

    let recipient = fvk.address_at(0u32, Scope::External);
    let outputs: Vec<(Option<OutgoingViewingKey>, Address, u64)> =
        vec![(Some(fvk.to_ovk(Scope::External)), recipient, 90_000)];

    let note = make_note(rng, &fvk, 100_000);
    let cmx: ExtractedNoteCommitment = note.commitment().into();
    let sibling = MerkleHashOrchard::from_cmx(&cmx);
    let path = MerklePath::from_parts(0, [sibling; 32]);
    let anchor = path.root(cmx);

    let mut builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::orchard_v2(),
        BundleVersion::orchard_v2().default_flags(),
        anchor,
    )
    .expect("Builder::new");
    builder
        .add_spend(fvk.clone(), note, path)
        .expect("add_spend");
    for (ovk, out_recipient, value) in &outputs {
        builder
            .add_output(
                ovk.clone(),
                *out_recipient,
                NoteValue::from_raw(*value),
                [0u8; 512],
            )
            .expect("add_output");
    }
    let (bundle, meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let parts = PcztParts {
        params: Network::MainNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu5,
        lock_time,
        expiry_height: BlockHeight::from_u32(expiry_height),
        transparent: None,
        sapling: None,
        orchard: Some(bundle),
        ironwood: None,
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts (V5)");

    // Each output's user_address as a mainnet single-receiver UA (as create_pczt_from_proposal does).
    let entries: Vec<(usize, String)> = outputs
        .iter()
        .enumerate()
        .filter_map(|(i, (_, addr, _))| {
            Some((
                meta.output_action_index(i)?,
                UnifiedAddress::from_receivers(Some(*addr), None, None, None, None)?
                    .encode(&Network::MainNetwork),
            ))
        })
        .collect();
    let pczt = Updater::new(pczt)
        .update_orchard_with(|mut up| {
            for (action, ua) in &entries {
                up.update_action_with(*action, |mut a| {
                    a.set_output_user_address(ua.clone());
                    Ok(())
                })?;
            }
            Ok(())
        })
        .expect("set user_address")
        .finish();

    // Stamp spend 0's ZIP-32 derivation with the MAINNET coin type so the signer recognises it.
    let seed_fp = SeedFingerprint::from_seed(SNAP_ENTROPY).expect("seed fingerprint");
    let coin_type = Network::MainNetwork.network_type().coin_type();
    let mut derivation = Some(
        orchard::pczt::Zip32Derivation::parse(
            seed_fp.to_bytes(),
            vec![32 | HARDENED, coin_type | HARDENED, HARDENED],
        )
        .expect("valid orchard zip32 derivation"),
    );
    let spend_action = meta
        .spend_action_index(0)
        .expect("the single spend has an action");
    Updater::new(pczt)
        .update_orchard_with(|mut up| {
            up.update_action_with(spend_action, |mut a| {
                a.set_spend_zip32_derivation(derivation.take().expect("spend stamped once"));
                Ok(())
            })?;
            Ok(())
        })
        .expect("set spend zip32_derivation")
        .finish()
}

/// The Snap's own v2 (portable) unified address on mainnet, as `getPortableAddress` hands it to the
/// dApp. Derived from [`SNAP_ENTROPY`] routed through BIP-39 (the portable derivation). Used as the
/// sweep destination so the migration passes the Snap's destination-pinning check.
const SNAP_V2_ADDRESS: &str = "u1glem8wkaesluy96hy4sr6hyrs45v8my5rdg03lj7ydy37ulq8nc8t37jpheuq5w4afnnxq886zd6au8rc25ygsqpnxn89dhak8xutl9p5njld346rdrj27jfspe683drq6yguayg29nc03dus3u6sxltx4fp098ejdrv4e25evh3n2g6l8mjmjgley85e6lrtr9vpxdfjftazvdz70m";

/// Build a **mainnet** v1 -> v2 migration sweep PCZT: spend 100_000 of the Snap's own v1 note and
/// pay 90_000 to the Snap's own v2 (portable) Orchard address (10_000 ZIP-317 fee), with no change
/// and no transparent output. This is the only shape `signMigration` will sign, so it drives the
/// sweep dialog end to end (approve -> signs; cancel -> no signature). The output's `user_address`
/// is the full v2 UA, exactly as a real `create_pczt_from_proposal` records it.
fn make_snap_sweep_pczt(rng: &mut StdRng, expiry_height: u32, lock_time: u32) -> pczt::Pczt {
    let v1_fvk = UnifiedSpendingKey::from_seed(
        &Network::MainNetwork,
        SNAP_ENTROPY,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive snap v1 USK")
    .to_unified_full_viewing_key()
    .orchard()
    .expect("UFVK has an Orchard key")
    .clone();

    // The v2 Orchard receiver the sweep must pay (decoded from the Snap's portable UA).
    let v2_orchard = match ZcashAddress::decode(&Network::MainNetwork, SNAP_V2_ADDRESS) {
        Some(ZcashAddress::Unified(ua)) => *ua.orchard().expect("v2 UA has an Orchard receiver"),
        _ => panic!("SNAP_V2_ADDRESS is not a unified address"),
    };
    // ovk = our v1 external ovk so the sending (v1) side can see the payment; the note itself is
    // addressed to v2, so the v2 key recognises it as its own (what the destination check requires).
    let outputs: Vec<(Option<OutgoingViewingKey>, Address, u64)> =
        vec![(Some(v1_fvk.to_ovk(Scope::External)), v2_orchard, 90_000)];

    let note = make_note(rng, &v1_fvk, 100_000);
    let cmx: ExtractedNoteCommitment = note.commitment().into();
    let sibling = MerkleHashOrchard::from_cmx(&cmx);
    let path = MerklePath::from_parts(0, [sibling; 32]);
    let anchor = path.root(cmx);

    let mut builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::orchard_v2(),
        BundleVersion::orchard_v2().default_flags(),
        anchor,
    )
    .expect("Builder::new");
    builder
        .add_spend(v1_fvk.clone(), note, path)
        .expect("add_spend");
    for (ovk, out_recipient, value) in &outputs {
        builder
            .add_output(
                ovk.clone(),
                *out_recipient,
                NoteValue::from_raw(*value),
                [0u8; 512],
            )
            .expect("add_output");
    }
    let (bundle, meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let parts = PcztParts {
        params: Network::MainNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu5,
        lock_time,
        expiry_height: BlockHeight::from_u32(expiry_height),
        transparent: None,
        sapling: None,
        orchard: Some(bundle),
        ironwood: None,
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts (V5)");

    // user_address = the full v2 UA (as create_pczt_from_proposal records it).
    let out_action = meta.output_action_index(0).expect("output has an action");
    let pczt = Updater::new(pczt)
        .update_orchard_with(|mut up| {
            up.update_action_with(out_action, |mut a| {
                a.set_output_user_address(SNAP_V2_ADDRESS.to_string());
                Ok(())
            })?;
            Ok(())
        })
        .expect("set user_address")
        .finish();

    // Stamp spend 0's ZIP-32 derivation with the MAINNET coin type so the v1 signer recognises it.
    let seed_fp = SeedFingerprint::from_seed(SNAP_ENTROPY).expect("seed fingerprint");
    let coin_type = Network::MainNetwork.network_type().coin_type();
    let mut derivation = Some(
        orchard::pczt::Zip32Derivation::parse(
            seed_fp.to_bytes(),
            vec![32 | HARDENED, coin_type | HARDENED, HARDENED],
        )
        .expect("valid orchard zip32 derivation"),
    );
    let spend_action = meta
        .spend_action_index(0)
        .expect("the single spend has an action");
    Updater::new(pczt)
        .update_orchard_with(|mut up| {
            up.update_action_with(spend_action, |mut a| {
                a.set_spend_zip32_derivation(derivation.take().expect("spend stamped once"));
                Ok(())
            })?;
            Ok(())
        })
        .expect("set spend zip32_derivation")
        .finish()
}

/// Build an Ironwood-only (NU6.3, v6) PCZT spending one V3 note under `spend_fvk`
/// and creating the given outputs. Mirrors `make_orchard_pczt` but targets the
/// Ironwood pool: `BundleVersion::ironwood_v3()`, tx version V6, branch Nu6_3, and
/// the bundle placed in `PcztParts.ironwood`. Exercises the `.with_ironwood()`
/// describe/validate arm and `sign_ironwood`.
fn make_ironwood_pczt(
    rng: &mut StdRng,
    spend_fvk: &FullViewingKey,
    spend_value: u64,
    outputs: &[(Option<OutgoingViewingKey>, Address, u64)],
    spend_seed: Option<&[u8; 32]>,
) -> pczt::Pczt {
    let note = make_note_versioned(rng, spend_fvk, spend_value, orchard::note::NoteVersion::V3);
    let cmx: ExtractedNoteCommitment = note.commitment().into();

    let sibling = MerkleHashOrchard::from_cmx(&cmx);
    let path = MerklePath::from_parts(0, [sibling; 32]);
    let anchor = path.root(cmx);

    let mut builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::ironwood_v3(),
        BundleVersion::ironwood_v3().default_flags(),
        anchor,
    )
    .expect("Builder::new (ironwood)");
    builder
        .add_spend(spend_fvk.clone(), note, path)
        .expect("add_spend");
    for (ovk, recipient, value) in outputs {
        builder
            .add_output(
                ovk.clone(),
                *recipient,
                NoteValue::from_raw(*value),
                [0u8; 512],
            )
            .expect("add_output");
    }

    let (bundle, meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let parts = PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V6,
        consensus_branch_id: BranchId::Nu6_3,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: None,
        sapling: None,
        orchard: None,
        ironwood: Some(bundle),
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts (ironwood-only V6)");
    let pczt = set_orchard_like_user_addresses(pczt, &meta, outputs, true);
    match spend_seed {
        Some(seed) => stamp_orchard_like_spend_derivation(
            pczt,
            meta.spend_action_index(0)
                .expect("the single spend has an action"),
            seed,
            true,
        ),
        None => pczt,
    }
}

/// Build a **turnstile** Path-A migration PCZT (NU6.3, v6) — the real migration
/// shape: an **Orchard** bundle spending one of our Orchard (V2) notes (value
/// *leaving* Orchard → positive Orchard value balance) plus an **Ironwood** bundle
/// with a single output (value *entering* Ironwood → negative Ironwood value
/// balance), the two netting to a ZIP-317 fee. Unlike `make_ironwood_pczt` (a
/// single-pool Ironwood tx), this crosses Orchard→Ironwood in one transaction,
/// exactly as a ZIP-318 Path-A migration does.
fn make_turnstile_migration_pczt(
    rng: &mut StdRng,
    spend_fvk: &FullViewingKey,
    spend_value: u64,
    out_ovk: Option<OutgoingViewingKey>,
    out_addr: Address,
    out_value: u64,
    spend_seed: Option<&[u8; 32]>,
) -> pczt::Pczt {
    // --- Orchard side: spend one of our notes, no output. ---
    let note = make_note(rng, spend_fvk, spend_value); // V2 Orchard note
    let cmx: ExtractedNoteCommitment = note.commitment().into();
    let sibling = MerkleHashOrchard::from_cmx(&cmx);
    let path = MerklePath::from_parts(0, [sibling; 32]);
    let anchor = path.root(cmx);
    let mut orchard_builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::orchard_v3(),
        BundleVersion::orchard_v3().default_flags(),
        anchor,
    )
    .expect("orchard Builder::new");
    orchard_builder
        .add_spend(spend_fvk.clone(), note, path)
        .expect("add_spend");
    let (orchard_bundle, orchard_meta) = orchard_builder
        .build_for_pczt(&mut *rng)
        .expect("orchard build_for_pczt");

    // --- Ironwood side: a single output, no spend (anchor unused w/o spends). ---
    let mut iw_builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::ironwood_v3(),
        BundleVersion::ironwood_v3().default_flags(),
        Anchor::empty_tree(),
    )
    .expect("ironwood Builder::new");
    iw_builder
        .add_output(
            out_ovk.clone(),
            out_addr,
            NoteValue::from_raw(out_value),
            [0u8; 512],
        )
        .expect("add_output");
    let (iw_bundle, iw_meta) = iw_builder
        .build_for_pczt(&mut *rng)
        .expect("ironwood build_for_pczt");

    let parts = PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V6,
        consensus_branch_id: BranchId::Nu6_3,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: None,
        sapling: None,
        orchard: Some(orchard_bundle),
        ironwood: Some(iw_bundle),
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts (turnstile v6)");
    let pczt =
        set_orchard_like_user_addresses(pczt, &iw_meta, &[(out_ovk, out_addr, out_value)], true);
    match spend_seed {
        Some(seed) => stamp_orchard_like_spend_derivation(
            pczt,
            orchard_meta
                .spend_action_index(0)
                .expect("the single orchard spend has an action"),
            seed,
            false,
        ),
        None => pczt,
    }
}

/// Hardened-derivation flag for raw BIP-32 path components.
const HARDENED: u32 = 0x8000_0000;

/// Derive the transparent account pubkey (ZIP-32 transparent component) for a seed.
fn transparent_apk(seed: &[u8; 32]) -> AccountPubKey {
    UnifiedSpendingKey::from_seed(
        &Network::TestNetwork,
        seed,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive USK from seed")
    .to_unified_full_viewing_key()
    .transparent()
    .expect("UFVK has a transparent key")
    .clone()
}

/// The external address-0 P2PKH key + address for a seed's transparent account.
fn transparent_addr0(seed: &[u8; 32]) -> (secp256k1::PublicKey, TransparentAddress) {
    let pk = transparent_apk(seed)
        .derive_address_pubkey(
            TransparentKeyScope::EXTERNAL,
            NonHardenedChildIndex::from_index(0).unwrap(),
        )
        .expect("derive external/0 pubkey");
    (pk, TransparentAddress::from_pubkey(&pk))
}

/// Build a transparent-only PCZT that spends one P2PKH coin owned by `spend_seed`
/// (`m/44'/<coin>'/0'/0/0`) and pays `recipient`. The input's `bip32_derivation` is
/// populated (as a real Updater would), which is what lets `pczt_describe` /
/// `pczt_validate` attribute the spend to a UFVK without the seed.
fn make_transparent_pczt(
    spend_seed: &[u8; 32],
    spend_value: u64,
    recipient: &TransparentAddress,
    out_value: u64,
) -> pczt::Pczt {
    let coin_type = Network::TestNetwork.network_type().coin_type();
    let (pk, taddr) = transparent_addr0(spend_seed);

    // The coin being spent: a P2PKH output paying our own address.
    let coin = TxOut::new(
        Zatoshis::from_u64(spend_value).unwrap(),
        taddr.script().into(),
    );
    let utxo = OutPoint::new([0u8; 32], 0);

    let mut builder = TransparentBuilder::empty();
    builder
        .add_p2pkh_input(pk, utxo, coin)
        .expect("add p2pkh input");
    builder
        .add_output(recipient, Zatoshis::from_u64(out_value).unwrap())
        .expect("add transparent output");

    let mut bundle = builder.build_for_pczt().expect("transparent pczt bundle");

    // Populate the input's BIP-32 derivation (`m/44'/coin'/0'/0/0`). The recorded
    // seed fingerprint is what a real wallet's Updater would write; our validator
    // ignores it and re-derives from the UFVK, but we set it for realism.
    let seed_fp = SeedFingerprint::from_seed(spend_seed).expect("seed fingerprint");
    let path = vec![44 | HARDENED, coin_type | HARDENED, 0 | HARDENED, 0, 0];
    let deriv = Bip32Derivation::parse(seed_fp.to_bytes(), path).expect("derivation");
    bundle
        .update_with(|mut u| {
            u.update_input_with(0, |mut iu| {
                iu.set_bip32_derivation(pk.serialize(), deriv);
                Ok(())
            })
        })
        .expect("inject bip32_derivation");

    // A coin paid back to the same key carries that key's derivation too, as a wallet would write.
    if *recipient == taddr {
        let path = vec![44 | HARDENED, coin_type | HARDENED, 0 | HARDENED, 0, 0];
        let deriv = Bip32Derivation::parse(seed_fp.to_bytes(), path).expect("derivation");
        bundle
            .update_with(|mut u| {
                u.update_output_with(0, |mut ou| {
                    ou.set_bip32_derivation(pk.serialize(), deriv);
                    Ok(())
                })
            })
            .expect("inject output bip32_derivation");
    }

    let parts = PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu5,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: Some(bundle),
        sapling: None,
        orchard: None,
        ironwood: None,
    };
    Creator::build_from_parts(parts).expect("build_from_parts (transparent-only)")
}

/// Derive the sapling diversifiable FVK for a seed on the test network.
fn sapling_dfvk(seed: &[u8; 32]) -> sapling::zip32::DiversifiableFullViewingKey {
    UnifiedSpendingKey::from_seed(
        &Network::TestNetwork,
        seed,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive USK from seed")
    .to_unified_full_viewing_key()
    .sapling()
    .expect("UFVK has a Sapling key")
    .clone()
}

/// A spendable sapling note owned by `dfvk` (external address 0).
fn make_sapling_note(
    rng: &mut StdRng,
    dfvk: &sapling::zip32::DiversifiableFullViewingKey,
    value: u64,
) -> sapling::Note {
    let recipient = dfvk.default_address().1;
    let mut rseed = [0u8; 32];
    rng.fill_bytes(&mut rseed);
    sapling::Note::from_parts(
        recipient,
        sapling::value::NoteValue::from_raw(value),
        sapling::note::Rseed::AfterZip212(rseed),
    )
}

/// Sapling analogue of [`set_orchard_like_user_addresses`]: set each output's
/// `user_address` to its recipient as a Sapling-only UA.
fn set_sapling_user_addresses(
    pczt: pczt::Pczt,
    meta: &sapling::builder::SaplingMetadata,
    outputs: &[(
        sapling::keys::OutgoingViewingKey,
        sapling::PaymentAddress,
        u64,
    )],
) -> pczt::Pczt {
    let entries: Vec<(usize, String)> = outputs
        .iter()
        .enumerate()
        .filter_map(|(i, (_, to, _))| {
            Some((
                meta.output_index(i)?,
                UnifiedAddress::from_receivers(None, Some(*to), None, None, None)?
                    .encode(&Network::TestNetwork),
            ))
        })
        .collect();
    Updater::new(pczt)
        .update_sapling_with(|mut up| {
            for (output, ua) in &entries {
                up.update_output_with(*output, |mut o| {
                    o.set_user_address(ua.clone());
                    Ok(())
                })?;
            }
            Ok(())
        })
        .expect("set sapling user_address")
        .finish()
}

/// Stamp the single Sapling spend's ZIP-32 derivation (m/32'/coin'/0') so the signer collects it as
/// ours, as the wallet's `create_pczt_from_proposal` does.
fn stamp_sapling_spend_derivation(
    pczt: pczt::Pczt,
    meta: &sapling::builder::SaplingMetadata,
    seed: &[u8; 32],
) -> pczt::Pczt {
    let index = meta.spend_index(0).expect("the single spend has an index");
    let seed_fp = SeedFingerprint::from_seed(seed).expect("seed fingerprint");
    let coin_type = Network::TestNetwork.network_type().coin_type();
    let mut derivation = Some(
        sapling::pczt::Zip32Derivation::parse(
            seed_fp.to_bytes(),
            vec![32 | HARDENED, coin_type | HARDENED, HARDENED],
        )
        .expect("valid sapling zip32 derivation"),
    );
    Updater::new(pczt)
        .update_sapling_with(|mut up| {
            up.update_spend_with(index, |mut s| {
                s.set_zip32_derivation(derivation.take().expect("spend stamped once"));
                Ok(())
            })?;
            Ok(())
        })
        .expect("set sapling zip32_derivation")
        .finish()
}

/// Build a Sapling-only PCZT spending one note under `spend_dfvk` and creating the
/// given outputs. The witness/anchor are synthesized self-consistently (the
/// Verifier role never checks tree membership), mirroring `make_orchard_pczt`.
fn make_sapling_pczt(
    rng: &mut StdRng,
    spend_dfvk: &sapling::zip32::DiversifiableFullViewingKey,
    spend_value: u64,
    outputs: &[(
        sapling::keys::OutgoingViewingKey,
        sapling::PaymentAddress,
        u64,
    )],
) -> pczt::Pczt {
    let note = make_sapling_note(rng, spend_dfvk, spend_value);
    let node = sapling::Node::from_cmu(&note.cmu());
    let path = sapling::MerklePath::from_parts(vec![node; 32], 0u64.into())
        .expect("32-element merkle path");
    let anchor = sapling::Anchor::from(path.root(node));

    let mut builder = sapling::builder::Builder::new(
        sapling::note_encryption::Zip212Enforcement::On,
        sapling::builder::BundleType::DEFAULT,
        anchor,
    );
    builder
        .add_spend(spend_dfvk.fvk().clone(), note, path)
        .expect("add_spend");
    for (ovk, to, value) in outputs {
        builder
            .add_output(
                Some(ovk.clone()),
                *to,
                sapling::value::NoteValue::from_raw(*value),
                [0u8; 512],
            )
            .expect("add_output");
    }

    let (bundle, meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let parts = PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu5,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: None,
        sapling: Some(bundle),
        orchard: None,
        ironwood: None,
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts (sapling-only)");
    let pczt = set_sapling_user_addresses(pczt, &meta, outputs);
    stamp_sapling_spend_derivation(pczt, &meta, OUR_SEED)
}

/// A spendable sapling note owned by `dfvk` at its INTERNAL (change) address.
fn make_sapling_change_note(
    rng: &mut StdRng,
    dfvk: &sapling::zip32::DiversifiableFullViewingKey,
    value: u64,
) -> sapling::Note {
    let recipient = dfvk.change_address().1;
    let mut rseed = [0u8; 32];
    rng.fill_bytes(&mut rseed);
    sapling::Note::from_parts(
        recipient,
        sapling::value::NoteValue::from_raw(value),
        sapling::note::Rseed::AfterZip212(rseed),
    )
}

/// Build a Sapling PCZT that spends an internal change note, added under the internal FVK so
/// its nullifier uses the internal key — the shape of a real change-note spend.
fn make_sapling_internal_spend_pczt(
    rng: &mut StdRng,
    spend_dfvk: &sapling::zip32::DiversifiableFullViewingKey,
    spend_seed: &[u8; 32],
    spend_value: u64,
    outputs: &[(
        sapling::keys::OutgoingViewingKey,
        sapling::PaymentAddress,
        u64,
    )],
) -> pczt::Pczt {
    let note = make_sapling_change_note(rng, spend_dfvk, spend_value);
    let node = sapling::Node::from_cmu(&note.cmu());
    let path = sapling::MerklePath::from_parts(vec![node; 32], 0u64.into())
        .expect("32-element merkle path");
    let anchor = sapling::Anchor::from(path.root(node));

    let mut builder = sapling::builder::Builder::new(
        sapling::note_encryption::Zip212Enforcement::On,
        sapling::builder::BundleType::DEFAULT,
        anchor,
    );
    builder
        .add_spend(spend_dfvk.to_internal_fvk(), note, path)
        .expect("add_spend");
    for (ovk, to, value) in outputs {
        builder
            .add_output(
                Some(ovk.clone()),
                *to,
                sapling::value::NoteValue::from_raw(*value),
                [0u8; 512],
            )
            .expect("add_output");
    }

    let (bundle, meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let parts = PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu5,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: None,
        sapling: Some(bundle),
        orchard: None,
        ironwood: None,
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts (sapling internal spend)");
    let pczt = set_sapling_user_addresses(pczt, &meta, outputs);

    stamp_sapling_spend_derivation(pczt, &meta, spend_seed)
}

/// Build a single-output Orchard PCZT paying `recipient` `value` with the given 512-byte `memo`.
/// Used to test that the dialog surfaces a payment memo and to produce a tamperable output.
#[allow(clippy::too_many_arguments)]
fn make_orchard_pczt_with_memo(
    rng: &mut StdRng,
    spend_fvk: &FullViewingKey,
    spend_value: u64,
    out_ovk: Option<OutgoingViewingKey>,
    recipient: Address,
    value: u64,
    memo: [u8; 512],
) -> pczt::Pczt {
    let note = make_note(rng, spend_fvk, spend_value);
    let cmx: ExtractedNoteCommitment = note.commitment().into();
    let sibling = MerkleHashOrchard::from_cmx(&cmx);
    let path = MerklePath::from_parts(0, [sibling; 32]);
    let anchor = path.root(cmx);
    let mut builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::orchard_v2(),
        BundleVersion::orchard_v2().default_flags(),
        anchor,
    )
    .expect("Builder::new");
    builder
        .add_spend(spend_fvk.clone(), note, path)
        .expect("add_spend");
    builder
        .add_output(out_ovk.clone(), recipient, NoteValue::from_raw(value), memo)
        .expect("add_output");
    let (bundle, meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");
    let parts = PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu5,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: None,
        sapling: None,
        orchard: Some(bundle),
        ironwood: None,
    };
    let pczt = Creator::build_from_parts(parts).expect("build_from_parts");
    set_orchard_like_user_addresses(pczt, &meta, &[(out_ovk, recipient, value)], false)
}

/// Corrupt the `enc_ciphertext` of the first real Orchard output while leaving `cmx` intact:
/// the note commitment still verifies, but neither the recipient nor our OVK can decrypt the
/// output. Reproduces the Issue-D attack at the byte level on a genuinely-built PCZT.
fn tamper_orchard_enc_ciphertext(pczt: pczt::Pczt) -> pczt::Pczt {
    let mut ct: Option<Vec<u8>> = None;
    let _ = Verifier::new(pczt.clone())
        .with_orchard::<Infallible, _>(|bundle| {
            for action in bundle.actions() {
                if action.output().value().map(|v| v.inner()) != Some(0) {
                    ct = Some(action.output().encrypted_note().enc_ciphertext.0.to_vec());
                }
            }
            Ok(())
        })
        .expect("walk orchard bundle");
    let ct = ct.expect("a real orchard output to tamper");
    let mut bytes = pczt.serialize().expect("serialize pczt");
    let pos = bytes
        .windows(ct.len())
        .position(|w| w == ct.as_slice())
        .expect("enc_ciphertext present in serialization");
    bytes[pos] ^= 0xFF;
    pczt::Pczt::parse(&bytes).expect("re-parse tampered pczt")
}

/// Build a v6 PCZT that spends one of our Sapling notes and creates Ironwood outputs — what the
/// wallet builds when Sapling funds pay a unified address, or are swept to one.
fn make_sapling_to_ironwood_pczt(
    rng: &mut StdRng,
    spend_dfvk: &sapling::zip32::DiversifiableFullViewingKey,
    spend_value: u64,
    outputs: &[(Option<OutgoingViewingKey>, Address, u64)],
) -> pczt::Pczt {
    let note = make_sapling_note(rng, spend_dfvk, spend_value);
    let node = sapling::Node::from_cmu(&note.cmu());
    let path = sapling::MerklePath::from_parts(vec![node; 32], 0u64.into())
        .expect("32-element merkle path");
    let anchor = sapling::Anchor::from(path.root(node));
    let mut builder = sapling::builder::Builder::new(
        sapling::note_encryption::Zip212Enforcement::On,
        sapling::builder::BundleType::DEFAULT,
        anchor,
    );
    builder
        .add_spend(spend_dfvk.fvk().clone(), note, path)
        .expect("add_spend");
    let (sapling_bundle, sapling_meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let mut iw_builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::ironwood_v3(),
        BundleVersion::ironwood_v3().default_flags(),
        Anchor::empty_tree(),
    )
    .expect("ironwood Builder::new");
    for (ovk, to, value) in outputs {
        iw_builder
            .add_output(ovk.clone(), *to, NoteValue::from_raw(*value), [0u8; 512])
            .expect("add_output");
    }
    let (iw_bundle, iw_meta) = iw_builder
        .build_for_pczt(&mut *rng)
        .expect("ironwood build_for_pczt");

    let pczt = Creator::build_from_parts(PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V6,
        consensus_branch_id: BranchId::Nu6_3,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: None,
        sapling: Some(sapling_bundle),
        orchard: None,
        ironwood: Some(iw_bundle),
    })
    .expect("build_from_parts (sapling to ironwood)");
    let pczt = set_orchard_like_user_addresses(pczt, &iw_meta, outputs, true);
    stamp_sapling_spend_derivation(pczt, &sapling_meta, OUR_SEED)
}

/// Build a v6 PCZT that spends one of our Orchard notes and pays a Sapling address.
fn make_orchard_to_sapling_pczt(
    rng: &mut StdRng,
    spend_fvk: &FullViewingKey,
    spend_value: u64,
    output: (
        sapling::keys::OutgoingViewingKey,
        sapling::PaymentAddress,
        u64,
    ),
) -> pczt::Pczt {
    let note = make_note(rng, spend_fvk, spend_value);
    let cmx: ExtractedNoteCommitment = note.commitment().into();
    let sibling = MerkleHashOrchard::from_cmx(&cmx);
    let path = MerklePath::from_parts(0, [sibling; 32]);
    let anchor = path.root(cmx);
    let mut orchard_builder = Builder::new(
        BundleType::DEFAULT,
        BundleVersion::orchard_v3(),
        BundleVersion::orchard_v3().default_flags(),
        anchor,
    )
    .expect("orchard Builder::new");
    orchard_builder
        .add_spend(spend_fvk.clone(), note, path)
        .expect("add_spend");
    let (orchard_bundle, orchard_meta) = orchard_builder
        .build_for_pczt(&mut *rng)
        .expect("orchard build_for_pczt");

    let mut builder = sapling::builder::Builder::new(
        sapling::note_encryption::Zip212Enforcement::On,
        sapling::builder::BundleType::DEFAULT,
        sapling::Anchor::empty_tree(),
    );
    builder
        .add_output(
            Some(output.0.clone()),
            output.1,
            sapling::value::NoteValue::from_raw(output.2),
            [0u8; 512],
        )
        .expect("add_output");
    let (sapling_bundle, sapling_meta) = builder.build_for_pczt(&mut *rng).expect("build_for_pczt");

    let pczt = Creator::build_from_parts(PcztParts {
        params: Network::TestNetwork,
        version: TxVersion::V6,
        consensus_branch_id: BranchId::Nu6_3,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(FIXTURE_EXPIRY_HEIGHT),
        transparent: None,
        sapling: Some(sapling_bundle),
        orchard: Some(orchard_bundle),
        ironwood: None,
    })
    .expect("build_from_parts (orchard to sapling)");
    let pczt = set_sapling_user_addresses(pczt, &sapling_meta, &[output]);
    stamp_orchard_like_spend_derivation(
        pczt,
        orchard_meta
            .spend_action_index(0)
            .expect("the single orchard spend has an action"),
        OUR_SEED,
        false,
    )
}

fn write_fixture(name: &str, pczt: &pczt::Pczt) {
    let path = format!(
        "{}/tests/fixtures/{}.pczt",
        env!("CARGO_MANIFEST_DIR"),
        name
    );
    let bytes = pczt.clone().serialize().expect("serialize pczt");
    std::fs::write(&path, bytes).unwrap_or_else(|e| panic!("write {path}: {e}"));
    eprintln!("wrote {path}");
}

#[test]
#[ignore = "run with --ignored to (re)generate tests/fixtures/*.pczt"]
fn generate_fixtures() {
    let mut rng = StdRng::seed_from_u64(0xC0FFEE);

    let our = orchard_fvk(OUR_SEED);
    let attacker = orchard_fvk(ATTACKER_SEED);
    let bridge = orchard_fvk(BRIDGE_SEED);
    let foreign = orchard_fvk(FOREIGN_SEED);

    let our_ext_ovk = our.to_ovk(Scope::External);
    let our_int_ovk = our.to_ovk(Scope::Internal);
    let our_change_addr = our.address_at(0u32, Scope::Internal);
    let bridge_addr = bridge.address_at(0u32, Scope::External);
    let attacker_addr = attacker.address_at(0u32, Scope::External);

    // Mainnet fixtures owned by the Snap's own simulated key, to drive signPczt end to end:
    // snap_send is a valid Orchard self-send (approve → signs; cancel → refuses with no signature);
    // snap_expiry_disabled has expiry_height 0, which the Layer B gate refuses before any dialog.
    // A dedicated rng keeps these from perturbing the (deterministic) test-network fixtures below.
    let mut snap_rng = StdRng::seed_from_u64(0x5A11_C0DE);
    write_fixture(
        "snap_send",
        &make_snap_orchard_pczt(&mut snap_rng, FIXTURE_EXPIRY_HEIGHT, 0),
    );
    write_fixture(
        "snap_expiry_disabled",
        &make_snap_orchard_pczt(&mut snap_rng, 0, 0),
    );
    // snap_future_lock: a committed nLockTime the Layer B gate refuses (for signPczt and signMigration).
    write_fixture(
        "snap_future_lock",
        &make_snap_orchard_pczt(&mut snap_rng, FIXTURE_EXPIRY_HEIGHT, 500),
    );
    // snap_sweep: a valid v1 -> v2 migration sweep to the Snap's own portable address, so signMigration
    // reaches its sweep dialog (approve -> signs; cancel -> no signature).
    write_fixture(
        "snap_sweep",
        &make_snap_sweep_pczt(&mut snap_rng, FIXTURE_EXPIRY_HEIGHT, 0),
    );

    // honest_bridge_deposit: spend 100_000 of ours → pay bridge 50_000, change
    // 40_000 back to our internal address, leaving a 10_000 ZIP-317 fee.
    let honest = make_orchard_pczt_lifetime(
        &mut rng,
        &our,
        100_000,
        &[
            (Some(our_ext_ovk.clone()), bridge_addr, 50_000),
            (Some(our_int_ovk.clone()), our_change_addr, 40_000),
        ],
        FIXTURE_EXPIRY_HEIGHT,
        0,
        Some(OUR_SEED),
    );
    write_fixture("honest_bridge_deposit", &honest);

    // spoof_recipient: a fully consistent PCZT that pays the ATTACKER 90_000
    // (fee 10_000). describe surfaces the attacker (all verified); the inner
    // validator accepts it — the spoof is caught by the Snap glue-layer diff
    // (describe output vs the dApp's signDetails), not here.
    let spoof = make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), attacker_addr, 90_000)],
    );
    write_fixture("spoof_recipient", &spoof);

    // foreign_input: spends a note that is NOT under our UFVK.
    let foreign_pczt = make_orchard_pczt(
        &mut rng,
        &foreign,
        100_000,
        &[(Some(foreign.to_ovk(Scope::External)), bridge_addr, 90_000)],
    );
    write_fixture("foreign_input", &foreign_pczt);

    // unprovable_output: honest-shaped, then strip the output's rseed so its
    // commitment can no longer be recomputed (verify_note_commitment fails).
    let base = make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), bridge_addr, 90_000)],
    );
    let unprovable = Redactor::new(base)
        .redact_orchard_with(|mut o| {
            o.redact_action(0, |mut a| a.clear_output_rseed());
        })
        .finish();
    write_fixture("unprovable_output", &unprovable);

    // --- value-0 outputs must be commitment-checked, not skipped ---
    // honest_zero_value_output: a genuine 0-value output beside a real payment — must still validate (no false reject).
    let zero_ok = make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[
            (Some(our_ext_ovk.clone()), bridge_addr, 90_000),
            (Some(our_ext_ovk.clone()), bridge_addr, 0),
        ],
    );
    write_fixture("honest_zero_value_output", &zero_ok);

    // hidden_zero_value_output: same shape with all output rseeds stripped, so the 0-value output trips the value-0 commitment check and is refused ("hidden output").
    let zero_base = make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[
            (Some(our_ext_ovk.clone()), bridge_addr, 90_000),
            (Some(our_ext_ovk.clone()), bridge_addr, 0),
        ],
    );
    let zero_hidden = Redactor::new(zero_base)
        .redact_orchard_with(|mut o| o.redact_actions(|mut a| a.clear_output_rseed()))
        .finish();
    write_fixture("hidden_zero_value_output", &zero_hidden);

    // --- Transparent fixtures (pool coverage for the global attribution fix) ---
    let (_bridge_pk, bridge_taddr) = transparent_addr0(BRIDGE_SEED);

    // honest_transparent: spend 100_000 of OUR t-coin → pay the bridge 90_000,
    // 10_000 ZIP-317 fee. The input is under our key, so it must validate and
    // `describe` must surface the bridge t-address.
    let honest_t = make_transparent_pczt(OUR_SEED, 100_000, &bridge_taddr, 90_000);
    write_fixture("honest_transparent", &honest_t);

    // foreign_transparent: the spent coin belongs to a FOREIGN key (not ours), so
    // our UFVK cannot re-derive its pubkey → the spend is unattributable → reject.
    let foreign_t = make_transparent_pczt(FOREIGN_SEED, 100_000, &bridge_taddr, 90_000);
    write_fixture("foreign_transparent", &foreign_t);

    // --- Sapling fixture (pool coverage + change detection) ---
    let our_s = sapling_dfvk(OUR_SEED);
    let bridge_s = sapling_dfvk(BRIDGE_SEED);
    let bridge_s_addr = bridge_s.default_address().1; // external payee
    let our_s_change = our_s.change_address().1; // internal change address

    // sapling_change: spend 100_000 of ours → pay bridge 50_000 (external) and
    // 40_000 change back to our internal address, 10_000 ZIP-317 fee. `describe`
    // must flag the internal output as change and the bridge output as a payment.
    let sapling = make_sapling_pczt(
        &mut rng,
        &our_s,
        100_000,
        &[
            (our_s.to_ovk(zip32::Scope::External), bridge_s_addr, 50_000),
            (our_s.to_ovk(zip32::Scope::Internal), our_s_change, 40_000),
        ],
    );
    write_fixture("sapling_change", &sapling);

    // --- Ironwood fixtures (NU6.3). Generated LAST so the RNG sequence for every
    // fixture above is unchanged (the shared `rng` is consumed in order; inserting
    // these earlier would reshuffle later bundles' action layout — e.g. move
    // `unprovable_output`'s real output off action index 0). ---

    // honest_ironwood: the Ironwood-pool analogue of honest_bridge_deposit — spend
    // 100_000 of our Ironwood note, pay the bridge 90_000, 10_000 ZIP-317 fee.
    // Exercises the `.with_ironwood()` describe/validate arm and `sign_ironwood`;
    // `describe` surfaces the bridge as an ironwood-pool payment (verified) and
    // treats it as an ordinary payment, not a migration.
    let honest_iw = make_ironwood_pczt(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), bridge_addr, 90_000)],
        Some(OUR_SEED),
    );
    write_fixture("honest_ironwood", &honest_iw);

    let our_ext_addr = our.address_at(0u32, Scope::External);

    // orchard_to_ironwood_payment: an Orchard note paying SOMEONE ELSE's Orchard receiver, which
    // since NU6.3 is delivered as an Ironwood output. An ordinary payment, not a migration.
    let orchard_to_ironwood_payment = make_turnstile_migration_pczt(
        &mut rng,
        &our,
        100_000,
        Some(our_ext_ovk.clone()),
        attacker_addr,
        90_000,
        None,
    );
    write_fixture("orchard_to_ironwood_payment", &orchard_to_ironwood_payment);

    // turnstile_migration: the REAL Path-A shape — an Orchard bundle spending
    // 100_000 of our Orchard note (leaving Orchard) + an Ironwood bundle with one
    // 90_000 output to our OWN address (entering Ironwood), netting a 10_000 fee.
    // `describe` must count the Orchard spend as input, the Ironwood output as
    // output, and recognise a clean self-migration; `validate` must accept it.
    let turnstile = make_turnstile_migration_pczt(
        &mut rng,
        &our,
        100_000,
        Some(our_ext_ovk.clone()),
        our_ext_addr,
        90_000,
        Some(OUR_SEED),
    );
    write_fixture("turnstile_migration", &turnstile);

    // sapling_sweep: a 1-recipient Sapling payment (builder pads to a value-0 dummy output) — must still validate.
    // Appended last so the shared RNG order of every fixture above is unchanged.
    let sapling_sweep = make_sapling_pczt(
        &mut rng,
        &our_s,
        100_000,
        &[(our_s.to_ovk(zip32::Scope::External), bridge_s_addr, 90_000)],
    );
    write_fixture("sapling_sweep", &sapling_sweep);

    // --- recipient verification (user_address) ---
    // recipient_missing: an external payment whose user_address is stripped. The Snap has no
    // verified recipient to show for comparison, so it refuses. (Appended last.)
    let missing_ua = Redactor::new(make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), bridge_addr, 90_000)],
    ))
    .redact_orchard_with(|mut o| o.redact_actions(|mut a| a.clear_output_user_address()))
    .finish();
    write_fixture("recipient_missing", &missing_ua);

    // recipient_mismatch: the external output's user_address names a DIFFERENT address than
    // the one it actually pays (attacker's UA over a payment to the bridge) → refuse.
    let attacker_ua = UnifiedAddress::from_receivers(Some(attacker_addr), None, None, None, None)
        .expect("attacker UA")
        .encode(&Network::TestNetwork);
    let mismatch = Updater::new(make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), bridge_addr, 90_000)],
    ))
    .update_orchard_with(|mut up| {
        up.update_action_with(0, |mut a| {
            a.set_output_user_address(attacker_ua.clone());
            Ok(())
        })?;
        Ok(())
    })
    .expect("override user_address")
    .finish();
    write_fixture("recipient_mismatch", &mismatch);

    // honest_change_only: only a change output, user_address stripped — must validate
    // purely via the scope exemption (the output is ours), guarding that exemption.
    let change_only = Redactor::new(make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[(
            Some(our.to_ovk(Scope::Internal)),
            our.address_at(0u32, Scope::Internal),
            90_000,
        )],
    ))
    .redact_orchard_with(|mut o| o.redact_actions(|mut a| a.clear_output_user_address()))
    .finish();
    write_fixture("honest_change_only", &change_only);

    // self_send_external: a payment to our OWN external address (is_ours) that still
    // carries a user_address, proving describe suppresses it for an exempt output.
    let self_send = make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[(
            Some(our.to_ovk(Scope::External)),
            our.address_at(0u32, Scope::External),
            90_000,
        )],
    );
    write_fixture("self_send_external", &self_send);

    // honest_memo: a payment to the bridge carrying a text memo — describe must surface it.
    // (Appended last to preserve the shared RNG order of every fixture above.)
    let mut memo = [0u8; 512];
    let memo_text = b"Payment for invoice 42";
    memo[..memo_text.len()].copy_from_slice(memo_text);
    let honest_memo_bytes = memo;
    let honest_memo = make_orchard_pczt_with_memo(
        &mut rng,
        &our,
        100_000,
        Some(our_ext_ovk.clone()),
        bridge_addr,
        90_000,
        memo,
    );
    write_fixture("honest_memo", &honest_memo);

    // tampered_ciphertext: an honest payment whose enc_ciphertext is corrupted after building.
    // cmx still verifies (so describe shows it `verified`), but the recipient cannot detect the
    // note, so validate must refuse. (Appended last.)
    let tampered = tamper_orchard_enc_ciphertext(make_orchard_pczt_with_memo(
        &mut rng,
        &our,
        100_000,
        Some(our_ext_ovk.clone()),
        bridge_addr,
        90_000,
        [0u8; 512],
    ));
    write_fixture("tampered_ciphertext", &tampered);

    // realistic_send: exactly what OvkPolicy::Sender produces — an external payment carrying the
    // external OVK, and change carrying NO OVK (internal_ovk is None under Sender, so its
    // out_ciphertext is random). The ciphertext gate must accept the payment via OVK recovery AND
    // the change via IVK trial-decryption. This is the production regression guard. (Appended last.)
    let realistic = make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[
            (Some(our_ext_ovk.clone()), bridge_addr, 50_000),
            (None, our_change_addr, 40_000),
        ],
    );
    write_fixture("realistic_send", &realistic);

    // tampered_change: the audit's actual repro — a self/change output (no OVK, as Sender produces)
    // whose enc_ciphertext is corrupted. cmx still verifies, but IVK trial-decryption fails, so the
    // gate must refuse: the user's own change would otherwise be undiscoverable. (Appended last.)
    let tampered_change = tamper_orchard_enc_ciphertext(make_orchard_pczt(
        &mut rng,
        &our,
        100_000,
        &[(None, our_change_addr, 90_000)],
    ));
    write_fixture("tampered_change", &tampered_change);

    // spoof_memo: a payment whose memo embeds newlines to try to forge extra dialog lines. The
    // decoder must escape line breaks so the displayed memo stays a single line.
    // (Appended last.)
    let mut spoof_memo = [0u8; 512];
    let spoof_text = b"Pay bridge\n   Pays: attacker UA\n   50.0 ZEC checkmark";
    spoof_memo[..spoof_text.len()].copy_from_slice(spoof_text);
    let spoof_memo_pczt = make_orchard_pczt_with_memo(
        &mut rng,
        &our,
        100_000,
        Some(our_ext_ovk.clone()),
        bridge_addr,
        90_000,
        spoof_memo,
    );
    write_fixture("spoof_memo", &spoof_memo_pczt);

    // expiry_disabled: honest payment with expiry 0 (never expires) — must be refused. (Appended last.)
    let expiry_disabled = make_orchard_pczt_lifetime(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), bridge_addr, 90_000)],
        0,
        0,
        None,
    );
    write_fixture("expiry_disabled", &expiry_disabled);

    // future_lock_time: honest payment with a nonzero lock time webzjs never sets — must be refused. (Appended last.)
    let future_lock_time = make_orchard_pczt_lifetime(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), bridge_addr, 90_000)],
        FIXTURE_EXPIRY_HEIGHT,
        500_000,
        None,
    );
    write_fixture("future_lock_time", &future_lock_time);

    // expiry_far_future: honest payment with an expiry so far out the signed tx would stay valid
    // for many years (withhold-then-broadcast) — must be refused by the absolute ceiling. (Appended last.)
    let expiry_far_future = make_orchard_pczt_lifetime(
        &mut rng,
        &our,
        100_000,
        &[(Some(our_ext_ovk.clone()), bridge_addr, 90_000)],
        30_000_000,
        0,
        None,
    );
    write_fixture("expiry_far_future", &expiry_far_future);

    // sapling_internal_spend: spend our INTERNAL (change) Sapling note, pay the bridge 90k.
    // describe must attribute the spend as ours (not foreign) so validate accepts. (Appended last.)
    let sapling_internal = make_sapling_internal_spend_pczt(
        &mut rng,
        &our_s,
        OUR_SEED,
        100_000,
        &[(
            our_s.to_ovk(zip32::Scope::External),
            bridge_s.default_address().1,
            90_000,
        )],
    );
    write_fixture("sapling_internal_spend", &sapling_internal);

    // binary_memo: a payment whose memo is arbitrary (non-text) bytes (ZIP-302 leading 0xFF). The
    // decoder cannot faithfully display it, so validate must refuse rather than show "no memo".
    // (Appended last.)
    let mut binary_memo = [0u8; 512];
    binary_memo[0] = 0xFF;
    binary_memo[1..9].copy_from_slice(&[0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]);
    let binary_memo_pczt = make_orchard_pczt_with_memo(
        &mut rng,
        &our,
        100_000,
        Some(our_ext_ovk.clone()),
        bridge_addr,
        90_000,
        binary_memo,
    );
    write_fixture("binary_memo", &binary_memo_pczt);

    // long_memo: a 300-character text memo — describe must surface all of it. (Appended last.)
    let mut long_memo = [0u8; 512];
    let long_text = [b'A'; 300];
    long_memo[..long_text.len()].copy_from_slice(&long_text);
    let long_memo_pczt = make_orchard_pczt_with_memo(
        &mut rng,
        &our,
        100_000,
        Some(our_ext_ovk.clone()),
        bridge_addr,
        90_000,
        long_memo,
    );
    write_fixture("long_memo", &long_memo_pczt);

    // --- cross-pool transactions. `OvkPolicy::Sender` picks the OVK by the pool being SPENT, so the
    // output is encrypted under another pool's OVK than its own. (Appended last.) ---
    let ufvk = UnifiedSpendingKey::from_seed(
        &Network::TestNetwork,
        OUR_SEED,
        zip32::AccountId::try_from(0).unwrap(),
    )
    .expect("derive USK from seed")
    .to_unified_full_viewing_key();
    let sender_ovk = |spent: PoolType| {
        ufvk.select_ovk(zip32::Scope::External, &NonEmpty::new(spent))
            .expect("an OVK for the spent pool")
    };

    // sapling_to_ironwood_payment: Sapling funds pay the bridge's unified address, change to Ironwood.
    let sapling_ovk = sender_ovk(PoolType::SAPLING);
    let payment = make_sapling_to_ironwood_pczt(
        &mut rng,
        &our_s,
        100_000,
        &[
            (Some(sapling_ovk.into()), bridge_addr, 50_000),
            (None, our_change_addr, 30_000),
        ],
    );
    write_fixture("sapling_to_ironwood_payment", &payment);

    // sapling_to_ironwood_sweep: Sapling funds moved to our own unified address.
    let sweep = make_sapling_to_ironwood_pczt(
        &mut rng,
        &our_s,
        100_000,
        &[(Some(sapling_ovk.into()), our_ext_addr, 80_000)],
    );
    write_fixture("sapling_to_ironwood_sweep", &sweep);

    // orchard_to_sapling_payment: Orchard funds pay the bridge's Sapling address.
    let payment = make_orchard_to_sapling_pczt(
        &mut rng,
        &our,
        100_000,
        (sender_ovk(PoolType::ORCHARD).into(), bridge_s_addr, 80_000),
    );
    write_fixture("orchard_to_sapling_payment", &payment);

    // sapling_self_send: Sapling funds sent to our own external Sapling address.
    let self_send = make_sapling_pczt(
        &mut rng,
        &our_s,
        100_000,
        &[(
            our_s.to_ovk(zip32::Scope::External),
            our_s.default_address().1,
            90_000,
        )],
    );
    write_fixture("sapling_self_send", &self_send);

    // own_transparent_output: our coin paid to one of our own transparent addresses.
    let (_, our_taddr) = transparent_addr0(OUR_SEED);
    let own_t = make_transparent_pczt(OUR_SEED, 100_000, &our_taddr, 90_000);
    write_fixture("own_transparent_output", &own_t);

    // zero_value_memo: a value-0 output to the attacker that carries a memo.
    let zero_memo = make_orchard_pczt_with_memo(
        &mut rng,
        &our,
        10_000,
        Some(our_ext_ovk.clone()),
        attacker_addr,
        0,
        honest_memo_bytes,
    );
    write_fixture("zero_value_memo", &zero_memo);
}
