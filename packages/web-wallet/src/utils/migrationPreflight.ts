// Pure migration decision logic, split out of useMigration so the guard ordering and the
// sweep-mined classification can be unit-tested without the wallet, snap, or workers.

import {
  MIN_SHIELDING_FEE_ZATS,
  MIN_SWEEP_FEE_ZATS,
  SHIELDING_THRESHOLD_ZATS,
} from '../config/constants';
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
  /** Shielded notes too small to ever spend, which the sweep leaves behind; not in shieldedBalance. */
  shieldedDust?: number;
  /** The wallet already found this transparent balance too small, for its inputs, to pay the fee. */
  transparentUneconomic?: boolean;
  /** The wallet already found this shielded balance too small, for its notes, to pay the fee. */
  shieldedUneconomic?: boolean;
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
  /** True when nothing can be moved (empty, or only dust): switch to v2 with no transaction. */
  emptySwitch: boolean;
  /** Zatoshis that will stay in the legacy account because they cannot pay the fee to move. */
  residualZats: number;
}

// Decide whether a v1 -> v2 sweep may proceed. Order matters: each earlier condition
// would otherwise strand funds or sweep against a moving balance.
export function evaluateMigrationPreflight(
  f: MigrationPreflightFacts,
): MigrationPreflightResult {
  const base = {
    shieldFirst: false,
    warning: null,
    emptySwitch: false,
    residualZats: 0,
  };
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

  const dust = f.shieldedDust ?? 0;

  // A negative or unreadable balance is not dust: never switch on it.
  if (!(f.shieldedBalance >= 0 && f.unshieldedBalance >= 0 && dust >= 0)) {
    return {
      ...base,
      allowed: false,
      error: 'There is no shielded balance to migrate.',
    };
  }

  // The sweep moves shielded funds only, so transparent funds are shielded first, but only if the
  // result could then pay for the sweep. Otherwise the fee would be spent and the rest still stuck.
  const shieldFirst =
    !f.transparentUneconomic &&
    f.unshieldedBalance > SHIELDING_THRESHOLD_ZATS &&
    f.shieldedBalance + f.unshieldedBalance - MIN_SHIELDING_FEE_ZATS >
      MIN_SWEEP_FEE_ZATS;
  const sweepable =
    !f.shieldedUneconomic && f.shieldedBalance > MIN_SWEEP_FEE_ZATS;

  if (!shieldFirst && !sweepable) {
    const residualZats = f.shieldedBalance + f.unshieldedBalance + dust;
    return {
      allowed: true,
      error: null,
      shieldFirst: false,
      emptySwitch: true,
      residualZats,
      warning: residualZats > 0 ? residualWarning(residualZats) : null,
    };
  }

  const residualZats = (shieldFirst ? 0 : f.unshieldedBalance) + dust;
  return {
    allowed: true,
    error: null,
    shieldFirst,
    emptySwitch: false,
    residualZats,
    warning: residualZats > 0 ? residualWarning(residualZats) : null,
  };
}

function residualWarning(zats: number): string {
  return (
    `${zatsToZec(zats).toFixed(8)} ZEC is too small to pay the network fee to move it, so it will ` +
    'stay in your legacy account and will not be part of your balance after you switch. If the ' +
    'legacy account later holds enough to cover the fees, you can recover it from this page.'
  );
}

/**
 * True if the wallet could not build a transaction because the balance does not cover its fee. Use it
 * only on errors from building: text from the server must never be able to select this path.
 */
export function isBelowFeeError(e: unknown): boolean {
  return String(e).includes('InsufficientFunds');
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
