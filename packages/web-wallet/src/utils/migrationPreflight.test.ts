import { describe, it, expect } from 'vitest';
import {
  evaluateMigrationPreflight,
  classifySweepStatus,
  classifyPostSweep,
  MigrationPreflightFacts,
} from './migrationPreflight';
import { SHIELDING_THRESHOLD_ZATS } from '../config/constants';

// Smallest transparent-only balance that can pay for both the shield and the sweep.
const MOVABLE_TRANSPARENT = 25_001;

// A clean state that would pass every guard; tests flip one field at a time.
const ready: MigrationPreflightFacts = {
  balanceLoading: false,
  isCached: false,
  totalPending: 0,
  unshieldedBalance: 0,
  shieldedBalance: 100_000,
};

describe('evaluateMigrationPreflight', () => {
  it('allows a sweep when fully synced with only shielded funds', () => {
    const r = evaluateMigrationPreflight(ready);
    expect(r.allowed).toBe(true);
    expect(r.error).toBeNull();
  });

  it('blocks while the balance is still loading', () => {
    const r = evaluateMigrationPreflight({ ...ready, balanceLoading: true });
    expect(r.allowed).toBe(false);
    expect(r.error).toMatch(/still syncing/i);
  });

  it('blocks while showing a cached balance', () => {
    const r = evaluateMigrationPreflight({ ...ready, isCached: true });
    expect(r.allowed).toBe(false);
    expect(r.error).toMatch(/still syncing/i);
  });

  it('blocks while funds are pending (would be left behind)', () => {
    const r = evaluateMigrationPreflight({ ...ready, totalPending: 1 });
    expect(r.allowed).toBe(false);
    expect(r.error).toMatch(/still confirming/i);
  });

  it('allows but warns when a tiny (unshieldable) transparent residual exists', () => {
    const r = evaluateMigrationPreflight({ ...ready, unshieldedBalance: 1 });
    expect(r.allowed).toBe(true);
    expect(r.shieldFirst).toBe(false);
    expect(r.warning).toMatch(/transparent|legacy/i);
  });

  it('shields first when the transparent balance is above the shielding threshold', () => {
    const r = evaluateMigrationPreflight({
      ...ready,
      unshieldedBalance: 50_000,
    });
    expect(r.allowed).toBe(true);
    expect(r.shieldFirst).toBe(true);
    expect(r.warning).toBeNull();
  });

  it('shields first even when there is no shielded balance yet', () => {
    const r = evaluateMigrationPreflight({
      ...ready,
      unshieldedBalance: 50_000,
      shieldedBalance: 0,
    });
    expect(r.allowed).toBe(true);
    expect(r.shieldFirst).toBe(true);
  });

  it('allows an empty-switch (no sweep) when the account is exactly empty', () => {
    const r = evaluateMigrationPreflight({ ...ready, shieldedBalance: 0 });
    expect(r.allowed).toBe(true);
    expect(r.emptySwitch).toBe(true);
    expect(r.shieldFirst).toBe(false);
    expect(r.error).toBeNull();
    expect(r.warning).toBeNull();
  });

  it('does not empty-switch when there are funds to sweep', () => {
    const r = evaluateMigrationPreflight(ready);
    expect(r.allowed).toBe(true);
    expect(r.emptySwitch).toBe(false);
  });

  it('does not empty-switch when a shieldable transparent balance exists', () => {
    const r = evaluateMigrationPreflight({
      ...ready,
      shieldedBalance: 0,
      unshieldedBalance: MOVABLE_TRANSPARENT,
    });
    expect(r.allowed).toBe(true);
    expect(r.emptySwitch).toBe(false);
    expect(r.shieldFirst).toBe(true);
  });

  it('treats a negative shielded balance as nothing to migrate (no empty-switch)', () => {
    const r = evaluateMigrationPreflight({ ...ready, shieldedBalance: -5 });
    expect(r.allowed).toBe(false);
    expect(r.emptySwitch).toBe(false);
    expect(r.error).toMatch(/no shielded balance/i);
  });

  // LA Suggestion 10: an amount that can't pay to be moved must not block the switch.
  it.each([1, 9_999, 15_000, SHIELDING_THRESHOLD_ZATS, 20_001, 25_000])(
    'switches without a sweep and names the amount for %i transparent zats alone',
    (zats) => {
      const r = evaluateMigrationPreflight({
        ...ready,
        unshieldedBalance: zats,
        shieldedBalance: 0,
      });
      expect(r).toMatchObject({
        allowed: true,
        emptySwitch: true,
        shieldFirst: false,
        residualZats: zats,
      });
      expect(r.warning).toContain((zats / 1e8).toFixed(8));
    },
  );

  it('shields just above the threshold when shielded funds can pay for the sweep', () => {
    const at = (unshieldedBalance: number) =>
      evaluateMigrationPreflight({ ...ready, unshieldedBalance }).shieldFirst;
    expect(at(SHIELDING_THRESHOLD_ZATS)).toBe(false);
    expect(at(SHIELDING_THRESHOLD_ZATS + 1)).toBe(true);
  });

  it('counts shielded dust in the amount left behind, up to the sweep fee', () => {
    const dust = { ...ready, unshieldedBalance: 300 };
    expect(
      evaluateMigrationPreflight({ ...dust, shieldedBalance: 10_000 }),
    ).toMatchObject({ emptySwitch: true, residualZats: 10_300 });
    expect(
      evaluateMigrationPreflight({ ...dust, shieldedBalance: 10_001 }),
    ).toMatchObject({ emptySwitch: false, residualZats: 300 });
  });

  it('sweeps past unspendable shielded dust and names it, alone or with transparent dust', () => {
    expect(
      evaluateMigrationPreflight({ ...ready, shieldedDust: 5_000 }),
    ).toMatchObject({ allowed: true, emptySwitch: false, residualZats: 5_000 });
    const r = evaluateMigrationPreflight({
      ...ready,
      shieldedDust: 5_000,
      unshieldedBalance: 300,
    });
    expect(r.residualZats).toBe(5_300);
    expect(r.warning).toContain('0.00005300');
  });

  it('switches without a sweep when shielded dust is all there is', () => {
    expect(
      evaluateMigrationPreflight({
        ...ready,
        shieldedBalance: 0,
        shieldedDust: 9_000,
      }),
    ).toMatchObject({ emptySwitch: true, residualZats: 9_000 });
  });

  it('leaves behind a larger balance the wallet found too small for its inputs', () => {
    const many = { ...ready, unshieldedBalance: 60_000 };
    expect(
      evaluateMigrationPreflight({ ...many, transparentUneconomic: true }),
    ).toMatchObject({ shieldFirst: false, emptySwitch: false, residualZats: 60_000 });
    expect(
      evaluateMigrationPreflight({
        ...many,
        shieldedBalance: 0,
        transparentUneconomic: true,
      }),
    ).toMatchObject({ emptySwitch: true, residualZats: 60_000 });
  });

  it('never switches on dust while funds are pending or the balance is unreadable', () => {
    const dust = { ...ready, unshieldedBalance: 1, shieldedBalance: 0 };
    for (const bad of [
      { totalPending: 1 },
      { isCached: true },
      { unshieldedBalance: -1 },
      { unshieldedBalance: NaN },
    ]) {
      const r = evaluateMigrationPreflight({ ...dust, ...bad });
      expect(r).toMatchObject({ allowed: false, emptySwitch: false });
    }
  });

  // Ordering: the earlier guard must win so the message points at the first thing to fix.
  it('reports syncing before pending when both are true', () => {
    const r = evaluateMigrationPreflight({
      ...ready,
      balanceLoading: true,
      totalPending: 5,
    });
    expect(r.error).toMatch(/still syncing/i);
  });

  it('reports pending before transparent when both are true', () => {
    const r = evaluateMigrationPreflight({
      ...ready,
      totalPending: 5,
      unshieldedBalance: 5,
    });
    expect(r.error).toMatch(/still confirming/i);
  });

  it('shields first (above threshold) regardless of a zero shielded balance', () => {
    const r = evaluateMigrationPreflight({
      ...ready,
      unshieldedBalance: MOVABLE_TRANSPARENT,
      shieldedBalance: 0,
    });
    expect(r.allowed).toBe(true);
    expect(r.shieldFirst).toBe(true);
  });
});

describe('classifySweepStatus', () => {
  it('is pending when the tx has not been seen yet', () => {
    expect(classifySweepStatus(undefined)).toBe('pending');
  });

  it('is expired when the tx expired before mining', () => {
    expect(
      classifySweepStatus({ txid: 'a', status: 'Expired', confirmations: 0 }),
    ).toBe('expired');
  });

  it('is mined when the tx is Confirmed', () => {
    expect(
      classifySweepStatus({ txid: 'a', status: 'Confirmed', confirmations: 0 }),
    ).toBe('mined');
  });

  it('is mined once it has at least one confirmation', () => {
    expect(
      classifySweepStatus({ txid: 'a', status: 'Pending', confirmations: 1 }),
    ).toBe('mined');
  });

  it('is pending while in the mempool with zero confirmations', () => {
    expect(
      classifySweepStatus({ txid: 'a', status: 'Pending', confirmations: 0 }),
    ).toBe('pending');
  });
});

describe('classifyPostSweep', () => {
  const DUST = 5_000;

  it('commits when only dust remains', () => {
    expect(classifyPostSweep(0, DUST)).toBe('commit');
    expect(classifyPostSweep(DUST, DUST)).toBe('commit');
  });

  it('needs a follow-up sweep when spendable funds remain above the threshold', () => {
    expect(classifyPostSweep(DUST + 1, DUST)).toBe('partial-sweep');
    expect(classifyPostSweep(100_000, DUST)).toBe('partial-sweep');
  });

  it('is unverifiable (fail closed) when the balance could not be read', () => {
    expect(classifyPostSweep(null, DUST)).toBe('unverifiable');
  });
});
