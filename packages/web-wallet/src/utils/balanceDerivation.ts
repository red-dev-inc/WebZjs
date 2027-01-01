// Pure balance-derivation logic for the account summary, split out of useBalance so it
// can be unit-tested without React, the wallet, or the snap.

/** A single account's balance report as the wallet summary exposes it (snake_case from wasm). */
export interface AccountBalanceReport {
  sapling_balance?: number;
  orchard_balance?: number;
  ironwood_balance?: number;
  unshielded_balance?: number;
  /** Shielded notes too small to ever spend; counted in no other field. */
  shielded_dust?: number;
  pending_change?: number;
  pending_spendable?: number;
}

/** Last-known balance cached in snap state, used while the wallet reloads (e.g. page refresh). */
export interface CachedBalance {
  shielded: number;
  unshielded: number;
  timestamp: number;
}

export type BalanceType = {
  /** Confirmed shielded balance (sapling + orchard + ironwood) */
  shieldedBalance: number;
  /** Confirmed unshielded (transparent) balance */
  unshieldedBalance: number;
  /** Shielded notes too small to ever spend; in none of the other balances */
  shieldedDust: number;
  /** Total balance including pending (ZIP 315 "total balance") */
  totalBalance: number;
  /** Confirmed-only spendable balance (excludes pending) */
  spendableBalance: number;
  saplingBalance: number;
  orchardBalance: number;
  /** Change from sent transactions waiting for mining confirmation */
  pendingChange: number;
  /** Received notes waiting for required confirmations to become spendable */
  pendingSpendable: number;
  /** Total pending amount (change + pending spendable) */
  totalPending: number;
  /** True if there are any pending transactions */
  hasPending: boolean;
  loading: boolean;
  error: string | null;
  /** True if this balance is from snap cache (during recovery) */
  isCached: boolean;
  /** Age of cached balance in milliseconds (only set if isCached is true) */
  cacheAge: number | null;
};

// Derive the displayed balances from the account report and snap cache. Precedence:
// live-with-value -> non-empty cache -> live-zeros -> loading placeholder.
export function deriveBalances(
  report: AccountBalanceReport | undefined,
  cached: CachedBalance | null | undefined,
  hasWebWallet: boolean,
  now: number = Date.now(),
): BalanceType {
  const liveSapling = report?.sapling_balance || 0;
  const liveOrchard = report?.orchard_balance || 0;
  // Ironwood receives new shielded value since NU6.3; it must be counted or funds show as 0.
  const liveIronwood = report?.ironwood_balance || 0;
  const confirmedShielded = liveSapling + liveOrchard + liveIronwood;
  const confirmedUnshielded = report?.unshielded_balance || 0;
  const shieldedDust = report?.shielded_dust || 0;
  const livePendingChange = report?.pending_change || 0;
  const livePendingSpendable = report?.pending_spendable || 0;

  const confirmedTotal = confirmedShielded + confirmedUnshielded;
  const pendingTotal = livePendingChange + livePendingSpendable;
  // ZIP 315: total = confirmed + pending
  const liveTotal = confirmedTotal + pendingTotal;

  const cachedTotal = cached ? cached.shielded + cached.unshielded : 0;

  // 1. Live data available with any value — use live. Dust counts: it proves the wallet has loaded, so
  //    a balance made up only of dust is not mistaken for one still recovering.
  if (report && (liveTotal > 0 || shieldedDust > 0)) {
    return {
      shieldedBalance: confirmedShielded,
      unshieldedBalance: confirmedUnshielded,
      shieldedDust,
      totalBalance: liveTotal,
      spendableBalance: confirmedTotal,
      saplingBalance: liveSapling,
      orchardBalance: liveOrchard,
      pendingChange: livePendingChange,
      pendingSpendable: livePendingSpendable,
      totalPending: pendingTotal,
      hasPending: pendingTotal > 0,
      loading: false,
      error: null,
      isCached: false,
      cacheAge: null,
    };
  }

  // 2. Live is zero but cache has values — show cache (recovery protection).
  if (cached && cachedTotal > 0) {
    return {
      shieldedBalance: cached.shielded,
      unshieldedBalance: cached.unshielded,
      shieldedDust,
      totalBalance: cachedTotal,
      spendableBalance: cachedTotal, // cache is from last known state
      saplingBalance: 0,
      orchardBalance: 0,
      pendingChange: livePendingChange,
      pendingSpendable: livePendingSpendable,
      totalPending: pendingTotal,
      hasPending: pendingTotal > 0,
      loading: false,
      error: null,
      isCached: true,
      cacheAge: now - cached.timestamp,
    };
  }

  // 3. Live exists but is zero, no cache — show live zeros.
  if (report) {
    return {
      shieldedBalance: confirmedShielded,
      unshieldedBalance: confirmedUnshielded,
      shieldedDust,
      totalBalance: liveTotal,
      spendableBalance: confirmedTotal,
      saplingBalance: liveSapling,
      orchardBalance: liveOrchard,
      pendingChange: livePendingChange,
      pendingSpendable: livePendingSpendable,
      totalPending: pendingTotal,
      hasPending: pendingTotal > 0,
      loading: false,
      error: null,
      isCached: false,
      cacheAge: null,
    };
  }

  // 4. No data at all — loading if the wallet hasn't initialized yet.
  return {
    shieldedBalance: 0,
    unshieldedBalance: 0,
    shieldedDust: 0,
    totalBalance: 0,
    spendableBalance: 0,
    saplingBalance: 0,
    orchardBalance: 0,
    pendingChange: 0,
    pendingSpendable: 0,
    totalPending: 0,
    hasPending: false,
    loading: !hasWebWallet,
    error: null,
    isCached: false,
    cacheAge: null,
  };
}
