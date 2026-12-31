// Pure migration decision logic, split out of useMigration so the guard ordering and the
// sweep-mined classification can be unit-tested without the wallet, snap, or workers.

import { SHIELDING_THRESHOLD_ZATS } from '../config/constants';
import { zatsToZec } from './zatsToZec';

export interface MigrationPreflightFacts {
  /** Balance is still loading from the wallet. */
  balanceLoading: boolean;
  /** Displayed balance is from the snap cache, not live wallet data. */
  isCached: boolean;
  /** Total funds still confirming (change + incoming). */
  totalPending: number;
  /** Confirmed transparent (unshielded) balance. */
  unshieldedBalance: number;
  /** Confirmed shielded balance (what the sweep can move). */
  shieldedBalance: number;
}

export interface MigrationPreflightResult {
  /** True iff a sweep may proceed. */
  allowed: boolean;
  /** User-facing reason when not allowed; null when allowed. */
  error: string | null;
  /** True when the transparent balance can and should be shielded before the sweep. */
  shieldFirst: boolean;
  /** Advisory to show before proceeding (e.g. an unshieldable residual); null when none. */
  warning: string | null;
  /** True when the account is empty: switch straight to v2 with no sweep transaction. */
  emptySwitch: boolean;
}

// Decide whether a v1 -> v2 sweep may proceed. Order matters: each earlier condition
// would otherwise strand funds or sweep against a moving balance.
export function evaluateMigrationPreflight(
  f: MigrationPreflightFacts,
): MigrationPreflightResult {
  const base = { shieldFirst: false, warning: null, emptySwitch: false };
  if (f.balanceLoading || f.isCached) {
    return {
      ...base,
      allowed: false,
      error:
        'Still syncing. Wait for your balance to finish loading before migrating.',
    };
  }
  if (f.totalPending > 0) {
    return {
      ...base,
      allowed: false,
      error:
        'You have funds still confirming. Wait until nothing is pending, then ' +
        'migrate — otherwise those funds would be left behind.',
    };
  }

  // The sweep moves shielded funds only. Transparent funds above the shielding threshold
  // are shielded as part of the migration; a smaller residual cannot be shielded at all.
  const transparentShieldable = f.unshieldedBalance > SHIELDING_THRESHOLD_ZATS;
  const transparentResidual = f.unshieldedBalance > 0 && !transparentShieldable;

  if (f.shieldedBalance <= 0 && !transparentShieldable) {
    // Nothing shielded and nothing shieldable. If the account is exactly empty, flip straight to v2
    // with no sweep (a first-time user never has to receive-then-sweep just to get portable keys). A
    // sub-threshold transparent residual, or a negative/garbage reading, is not empty: refuse as before.
    if (f.shieldedBalance === 0 && f.unshieldedBalance === 0) {
      return {
        allowed: true,
        error: null,
        shieldFirst: false,
        warning: null,
        emptySwitch: true,
      };
    }
    return {
      ...base,
      allowed: false,
      error: 'There is no shielded balance to migrate.',
    };
  }

  if (transparentShieldable) {
    // Shielding runs first, then the sweep moves the now-shielded funds.
    return {
      allowed: true,
      error: null,
      shieldFirst: true,
      warning: null,
      emptySwitch: false,
    };
  }

  if (transparentResidual) {
    return {
      allowed: true,
      error: null,
      shieldFirst: false,
      emptySwitch: false,
      warning:
        `A small transparent balance (${zatsToZec(f.unshieldedBalance).toFixed(8)} ZEC) ` +
        'is below the amount that can be shielded, so it will remain in your legacy ' +
        'account and will not be visible after you switch.',
    };
  }

  return { allowed: true, error: null, ...base };
}

/**
 * What to do once the recorded sweep is mined, decided from the legacy account's remaining
 * confirmed shielded balance:
 *   - 'commit': nothing spendable left (only dust) — finish the one-way switch.
 *   - 'partial-sweep': spendable funds remain (a late deposit, or notes that weren't spendable
 *     when the sweep was built). The mined sweep is done; a fresh follow-up sweep is needed.
 *   - 'unverifiable': the balance could not be read. Never switch blind — refuse (fail closed).
 */
export type PostSweepDecision = 'commit' | 'partial-sweep' | 'unverifiable';

export function classifyPostSweep(
  remainingShieldedZats: number | null,
  dustThresholdZats: number,
): PostSweepDecision {
  if (remainingShieldedZats === null) return 'unverifiable';
  if (remainingShieldedZats > dustThresholdZats) return 'partial-sweep';
  return 'commit';
}

/** A transaction-history row as the wallet returns it, narrowed to what the sweep watches. */
export interface SweepHistoryEntry {
  txid: string;
  status: string;
  confirmations: number;
}

/** 'mined' → commit the switch; 'expired' → abort; 'pending' → keep waiting. */
export type SweepState = 'mined' | 'expired' | 'pending';

// Classify the sweep from its history entry. A missing entry is pending, not mined —
// the switch must never commit on an unmined sweep.
export function classifySweepStatus(
  entry: SweepHistoryEntry | undefined,
): SweepState {
  if (!entry) return 'pending';
  if (entry.status === 'Expired') return 'expired';
  if (entry.status === 'Confirmed' || entry.confirmations >= 1) return 'mined';
  return 'pending';
}
