import { describe, it, expect } from 'vitest';
import {
  deriveBalances,
  AccountBalanceReport,
  CachedBalance,
} from './balanceDerivation';

describe('deriveBalances', () => {
  it('sums sapling + orchard + ironwood into the confirmed shielded balance', () => {
    const report: AccountBalanceReport = {
      sapling_balance: 100,
      orchard_balance: 200,
      ironwood_balance: 50,
      unshielded_balance: 10,
    };
    const b = deriveBalances(report, undefined, true);
    expect(b.saplingBalance).toBe(100);
    expect(b.orchardBalance).toBe(200);
    expect(b.shieldedBalance).toBe(350); // 100 + 200 + 50
    expect(b.unshieldedBalance).toBe(10);
    expect(b.spendableBalance).toBe(360); // confirmed shielded + unshielded
    expect(b.totalBalance).toBe(360); // no pending
    expect(b.isCached).toBe(false);
    expect(b.loading).toBe(false);
  });

  it('counts an Ironwood-only balance (NU6.3 regression guard)', () => {
    // After NU6.3 new shielded value lands in Ironwood; dropping it would show 0 funds.
    const report: AccountBalanceReport = { ironwood_balance: 90_000 };
    const b = deriveBalances(report, undefined, true);
    expect(b.shieldedBalance).toBe(90_000);
    expect(b.totalBalance).toBe(90_000);
    expect(b.spendableBalance).toBe(90_000);
  });

  it('applies ZIP-315: total = confirmed + pending, spendable excludes pending', () => {
    const report: AccountBalanceReport = {
      orchard_balance: 1_000,
      pending_change: 300,
      pending_spendable: 200,
    };
    const b = deriveBalances(report, undefined, true);
    expect(b.spendableBalance).toBe(1_000); // confirmed only
    expect(b.pendingChange).toBe(300);
    expect(b.pendingSpendable).toBe(200);
    expect(b.totalPending).toBe(500);
    expect(b.hasPending).toBe(true);
    expect(b.totalBalance).toBe(1_500); // confirmed + pending
  });

  it('keeps shielded dust out of every spendable or total figure', () => {
    const b = deriveBalances(
      { orchard_balance: 1_000, shielded_dust: 7 },
      undefined,
      true,
    );
    expect(b.shieldedDust).toBe(7);
    expect(b.shieldedBalance).toBe(1_000);
    expect(b.totalBalance).toBe(1_000);
  });

  it('uses live data, not an old cache, when only dust is left', () => {
    const b = deriveBalances(
      { shielded_dust: 5_000 },
      { shielded: 5_000, unshielded: 0, timestamp: 0 },
      true,
    );
    expect(b.isCached).toBe(false);
    expect(b.shieldedDust).toBe(5_000);
  });

  it('treats missing report fields as 0', () => {
    const b = deriveBalances({ orchard_balance: 5 }, undefined, true);
    expect(b.saplingBalance).toBe(0);
    expect(b.unshieldedBalance).toBe(0);
    expect(b.pendingChange).toBe(0);
    expect(b.hasPending).toBe(false);
    expect(b.totalBalance).toBe(5);
  });

  it('falls back to the snap cache when live total is zero but cache has value', () => {
    const report: AccountBalanceReport = {}; // all zero
    const cached: CachedBalance = {
      shielded: 7_000,
      unshielded: 3_000,
      timestamp: 1_000,
    };
    const b = deriveBalances(report, cached, true, 5_000);
    expect(b.isCached).toBe(true);
    expect(b.shieldedBalance).toBe(7_000);
    expect(b.unshieldedBalance).toBe(3_000);
    expect(b.totalBalance).toBe(10_000);
    expect(b.spendableBalance).toBe(10_000);
    expect(b.cacheAge).toBe(4_000); // now - timestamp
  });

  it('prefers live data over cache when live has a non-zero total', () => {
    const report: AccountBalanceReport = { orchard_balance: 42 };
    const cached: CachedBalance = {
      shielded: 7_000,
      unshielded: 3_000,
      timestamp: 1_000,
    };
    const b = deriveBalances(report, cached, true);
    expect(b.isCached).toBe(false);
    expect(b.totalBalance).toBe(42);
    expect(b.cacheAge).toBeNull();
  });

  it('shows live zeros when a report exists, total is zero, and there is no cache', () => {
    const b = deriveBalances({}, undefined, true);
    expect(b.isCached).toBe(false);
    expect(b.loading).toBe(false);
    expect(b.totalBalance).toBe(0);
    expect(b.cacheAge).toBeNull();
  });

  it('is loading when there is no report, no cache, and the wallet is not ready', () => {
    const b = deriveBalances(undefined, undefined, false);
    expect(b.loading).toBe(true);
    expect(b.totalBalance).toBe(0);
    expect(b.isCached).toBe(false);
  });

  it('is not loading once the wallet is ready even with no report or cache', () => {
    const b = deriveBalances(undefined, undefined, true);
    expect(b.loading).toBe(false);
    expect(b.totalBalance).toBe(0);
  });

  it('ignores an empty cache (zero total) and falls through to the loading placeholder', () => {
    const cached: CachedBalance = { shielded: 0, unshielded: 0, timestamp: 1 };
    const b = deriveBalances(undefined, cached, false);
    expect(b.isCached).toBe(false);
    expect(b.loading).toBe(true);
  });
});
