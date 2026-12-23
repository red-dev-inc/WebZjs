import { describe, it, expect } from 'vitest';
import {
  evaluateMigrationPreflight,
  classifySweepStatus,
  MigrationPreflightFacts,
} from './migrationPreflight';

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

  it('blocks when transparent funds exist (would stay in the legacy account)', () => {
    const r = evaluateMigrationPreflight({ ...ready, unshieldedBalance: 1 });
    expect(r.allowed).toBe(false);
    expect(r.error).toMatch(/transparent/i);
  });

  it('blocks when there is no shielded balance to move', () => {
    const r = evaluateMigrationPreflight({ ...ready, shieldedBalance: 0 });
    expect(r.allowed).toBe(false);
    expect(r.error).toMatch(/no shielded balance/i);
  });

  it('treats a negative shielded balance as nothing to migrate', () => {
    const r = evaluateMigrationPreflight({ ...ready, shieldedBalance: -5 });
    expect(r.allowed).toBe(false);
    expect(r.error).toMatch(/no shielded balance/i);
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

  it('reports transparent funds before the no-shielded-balance guard', () => {
    const r = evaluateMigrationPreflight({
      ...ready,
      unshieldedBalance: 5,
      shieldedBalance: 0,
    });
    expect(r.error).toMatch(/transparent/i);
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
