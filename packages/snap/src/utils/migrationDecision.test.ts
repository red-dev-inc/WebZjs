import { describe, it, expect } from '@jest/globals';

import {
  classifyMigration,
  assessMigrationSweep,
  type ActiveSweepOutput,
  type PortableSweepOutput,
  type PortableReceivers,
} from './migrationDecision';

describe('classifyMigration', () => {
  it('returns "none" when there is no migration', () => {
    expect(classifyMigration(null)).toBe('none');
    expect(classifyMigration(undefined)).toBe('none');
  });

  it('returns "clean-self" only for a self-migration with no extras', () => {
    expect(classifyMigration({ to_self: true, is_clean_path_a: true })).toBe(
      'clean-self',
    );
  });

  it('returns "not-self" when the funds do not go to the user, regardless of path', () => {
    expect(classifyMigration({ to_self: false, is_clean_path_a: true })).toBe(
      'not-self',
    );
    expect(classifyMigration({ to_self: false, is_clean_path_a: false })).toBe(
      'not-self',
    );
  });

  it('returns "self-with-extras" for a self-migration carrying extra payments', () => {
    expect(classifyMigration({ to_self: true, is_clean_path_a: false })).toBe(
      'self-with-extras',
    );
  });
});

describe('assessMigrationSweep', () => {
  const V2: PortableReceivers = {
    orchard: 'u1orchardv2',
    sapling: 'u1saplingv2',
    transparent: null,
  };
  // A shielded payment to the portable account's own orchard receiver.
  const toV2 = (value: bigint): ActiveSweepOutput => ({
    pool: 'orchard',
    recipient: V2.orchard,
    value,
    is_change: false,
  });
  const v2 = (is_ours: boolean): PortableSweepOutput => ({ is_ours });

  it('sums shielded payments to the portable account and reports the pool', () => {
    const { sweptToPortable, destinationPools } = assessMigrationSweep(
      [toV2(90_000n), toV2(10_000n)],
      [v2(true), v2(true)],
      V2,
    );
    expect(sweptToPortable).toBe(100_000n);
    expect(destinationPools).toEqual(['orchard']);
  });

  it('accepts an Ironwood output against the portable Orchard receiver', () => {
    // Ironwood reuses the Orchard receiver, so a post-NU6.3 sweep must be accepted, not refused.
    const ironwoodOut: ActiveSweepOutput = {
      pool: 'ironwood',
      recipient: V2.orchard,
      value: 100_000n,
      is_change: false,
    };
    const { sweptToPortable, destinationPools } = assessMigrationSweep(
      [ironwoodOut],
      [v2(true)],
      V2,
    );
    expect(sweptToPortable).toBe(100_000n);
    expect(destinationPools).toEqual(['ironwood']);
  });

  it('rejects an Ironwood output paying a different address than the derived receiver', () => {
    const ironwoodOther: ActiveSweepOutput = {
      pool: 'ironwood',
      recipient: 'u1orchard-OTHER-diversifier',
      value: 100_000n,
      is_change: false,
    };
    expect(() => assessMigrationSweep([ironwoodOther], [v2(true)], V2)).toThrow(
      /NOT your portable/i,
    );
  });

  it('rejects a transparent output (receiver the portable wallet may not monitor)', () => {
    const transparentOut: ActiveSweepOutput = {
      pool: 'transparent',
      recipient: 't1something',
      value: 90_000n,
      is_change: false,
    };
    expect(() =>
      assessMigrationSweep([transparentOut], [v2(true)], V2),
    ).toThrow(/transparent/i);
  });

  it('rejects change back to the legacy account (an honest sweep has none)', () => {
    const changeOut: ActiveSweepOutput = {
      pool: 'orchard',
      recipient: null,
      value: 10_000n,
      is_change: true,
    };
    expect(() =>
      assessMigrationSweep(
        [toV2(90_000n), changeOut],
        [v2(true), v2(true)],
        V2,
      ),
    ).toThrow(/change/i);
  });

  it('rejects a foreign recipient not owned by the portable account', () => {
    expect(() =>
      assessMigrationSweep([toV2(90_000n)], [v2(false)], V2),
    ).toThrow(/NOT your/i);
  });

  it('rejects a payment to a different portable receiver than the derived one', () => {
    // Owned by v2 but a different diversified receiver than the Snap derived.
    const otherReceiver: ActiveSweepOutput = {
      pool: 'orchard',
      recipient: 'u1orchard-OTHER-diversifier',
      value: 90_000n,
      is_change: false,
    };
    expect(() => assessMigrationSweep([otherReceiver], [v2(true)], V2)).toThrow(
      /NOT your/i,
    );
  });

  it('refuses when the two descriptions are misaligned', () => {
    expect(() =>
      assessMigrationSweep([toV2(90_000n), toV2(10_000n)], [v2(true)], V2),
    ).toThrow(/inconsistent/i);
  });

  it('refuses when there is nothing to sweep', () => {
    expect(() => assessMigrationSweep([], [], V2)).toThrow(/moves nothing/i);
  });
});
