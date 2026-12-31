// Copyright 2024 ChainSafe Systems
// SPDX-License-Identifier: Apache-2.0, MIT

//! Trusted-display types for the dialog-spoofing fix.
//!
//! A [`PcztSummary`] is a human-verifiable description of what a PCZT actually
//! does, recovered **from the PCZT itself** (plus the user's UFVK) — never from
//! caller-supplied `signDetails`. See
//! `Architecture/Snap Issue Resolution Plan - Dialog Spoofing & Key Derivation.md` §1.4.

use serde::{Deserialize, Serialize};

/// Pool an output belongs to (used as the `pool` string in [`PcztOutputSummary`]).
pub mod pool {
    pub const ORCHARD: &str = "orchard";
    pub const SAPLING: &str = "sapling";
    pub const TRANSPARENT: &str = "transparent";
    /// NU6.3 Ironwood pool. Reuses the Orchard action/key/receiver shape, so its
    /// outputs are described exactly like Orchard's but tagged with this pool.
    pub const IRONWOOD: &str = "ironwood";
}

/// A single output recovered from a PCZT, with its trust status.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PcztOutputSummary {
    /// `"orchard"`, `"sapling"`, or `"transparent"` (see [`pool`]).
    pub pool: String,
    /// Decoded recipient address, or `None` if it could not be recovered
    /// (e.g. `ovk = None` and no note plaintext carried in the PCZT).
    pub recipient: Option<String>,
    /// The user-entered address, verified to pay this output's real receiver and shown
    /// for comparison. `None` for change / our own outputs.
    pub user_address: Option<String>,
    /// Value in zatoshis.
    pub value: u64,
    /// UTF-8 memo if present and decodable.
    pub memo: Option<String>,
    /// `true` if this output is change / a self-send recognised via the IVK
    /// (internal scope specifically).
    pub is_change: bool,
    /// `true` if this output pays one of *our own* addresses in any scope
    /// (internal change OR an external self-send). Superset of [`Self::is_change`].
    /// Used by NU6.3 migration recognition to tell a self-migration from a
    /// migration that would send funds to someone else.
    pub is_ours: bool,
    /// `true` if the displayed `(recipient, value)` is cryptographically bound
    /// to the note commitment that will be signed (Layer A.3), or is a
    /// transparent output read directly. `false` means "shown but not provable"
    /// — the Snap MUST refuse to sign such a PCZT.
    pub verified: bool,
}

/// NU6.3 Path-A migration recognition (ZIP 318 "Migrate Immediately"). Present on
/// [`PcztSummary`] when a PCZT moves value into the Ironwood pool, so the Snap can
/// render a migration-specific consent dialog (with the ZIP-315 public-amount
/// warning) instead of the generic send view. All values in zatoshis.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MigrationSummary {
    /// Net value moving into the Ironwood pool (the migrated amount), excluding
    /// any Ironwood output that is change back to us.
    pub amount: u64,
    /// The pool the migrated value is drawn from (e.g. `"orchard"`), recovered from
    /// the spends rather than assumed, so the dialog can state the real source.
    pub source_pool: String,
    /// `true` iff every Ironwood output pays one of our own addresses
    /// (self-migration). `false` is a hard red flag: the "migration" would send
    /// funds to someone else — the dialog MUST warn loudly.
    pub to_self: bool,
    /// `true` iff this is a clean Path-A shape: exactly one Ironwood output and no
    /// payments to other parties (any non-Ironwood output is change back to us).
    /// The whole Orchard balance moving into a single Ironwood note.
    pub is_clean_path_a: bool,
}

/// Human-verifiable summary of what a PCZT does. All values in zatoshis.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PcztSummary {
    /// `"main"` or `"test"`.
    pub network: String,
    /// Every output the PCZT creates.
    pub outputs: Vec<PcztOutputSummary>,
    /// Sum of input note values spent under this user's key.
    pub total_in: u64,
    /// Sum of output values.
    pub total_out: u64,
    /// Fee = `total_in - total_out`.
    pub fee: u64,
    /// Value spent from each pool under this user's key — the per-source breakdown of
    /// `total_in`, so a consolidation can disclose exactly what is drawn from where. A pool not
    /// spent from is `0`. (Sapling/Orchard/Ironwood are shielded; transparent is already public.)
    pub sapling_in: u64,
    pub orchard_in: u64,
    pub ironwood_in: u64,
    pub transparent_in: u64,
    /// Block height the tx expires at; `0` (never expires) is refused, nonzero is displayed.
    pub expiry_height: u32,
    /// Committed nLockTime computed in-core from the PCZT; webzjs sets `0`, nonzero is refused.
    pub lock_time: u32,
    /// Present iff this PCZT moves value into the Ironwood pool (a NU6.3 Path-A
    /// migration). Drives the migration-specific consent dialog. `None` for
    /// ordinary transactions.
    pub migration: Option<MigrationSummary>,
}
