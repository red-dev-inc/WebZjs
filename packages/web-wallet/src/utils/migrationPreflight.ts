// Pure migration decision logic, split out of useMigration so the guard ordering and the
// sweep-mined classification can be unit-tested without the wallet, snap, or workers.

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
}

// Decide whether a v1 -> v2 sweep may proceed. Order matters: each earlier condition
// would otherwise strand funds or sweep against a moving balance.
export function evaluateMigrationPreflight(
  f: MigrationPreflightFacts,
): MigrationPreflightResult {
  if (f.balanceLoading || f.isCached) {
    return {
      allowed: false,
      error:
        'Still syncing. Wait for your balance to finish loading before migrating.',
    };
  }
  if (f.totalPending > 0) {
    return {
      allowed: false,
      error:
        'You have funds still confirming. Wait until nothing is pending, then ' +
        'migrate — otherwise those funds would be left behind.',
    };
  }
  if (f.unshieldedBalance > 0) {
    return {
      allowed: false,
      error:
        'You have transparent (unshielded) funds. Shield them first from the ' +
        'Account page, then migrate. The sweep moves shielded funds only, so ' +
        'transparent balance would otherwise stay in the legacy account.',
    };
  }
  if (f.shieldedBalance <= 0) {
    return { allowed: false, error: 'There is no shielded balance to migrate.' };
  }
  return { allowed: true, error: null };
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
