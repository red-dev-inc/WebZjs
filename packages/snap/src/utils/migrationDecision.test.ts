import { describe, it, expect } from '@jest/globals';

import {
  classifyMigration,
  assessMigrationSweep,
  type ActiveSweepOutput,
  type PortableSweepOutput,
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
  const active = (value: bigint, is_change: boolean): ActiveSweepOutput => ({
    value,
    is_change,
  });
  const v2 = (is_ours: boolean): PortableSweepOutput => ({ is_ours });

  it('sums payments to the portable account and skips change to self', () => {
    const { sweptToPortable } = assessMigrationSweep(
      [active(90_000n, false), active(10_000n, true)],
      [v2(true), v2(true)],
    );
    // The change output is skipped even though it is also owned by the signer.
    expect(sweptToPortable).toBe(90_000n);
  });

  it('sums multiple payments to the portable account', () => {
    const { sweptToPortable } = assessMigrationSweep(
      [active(90_000n, false), active(10_000n, false)],
      [v2(true), v2(true)],
    );
    expect(sweptToPortable).toBe(100_000n);
  });

  it('refuses an output that is neither change nor a payment to the portable account', () => {
    // A swapped destination: the origin routed value to an address the Snap does not own.
    expect(() =>
      assessMigrationSweep([active(90_000n, false)], [v2(false)]),
    ).toThrow(/NOT your/i);
  });

  it('refuses when the two descriptions are misaligned', () => {
    expect(() =>
      assessMigrationSweep(
        [active(90_000n, false), active(10_000n, false)],
        [v2(true)],
      ),
    ).toThrow(/inconsistent/i);
  });

  it('refuses when nothing is swept to the portable account', () => {
    expect(() =>
      assessMigrationSweep([active(50_000n, true)], [v2(true)]),
    ).toThrow(/moves nothing/i);
    expect(() => assessMigrationSweep([], [])).toThrow(/moves nothing/i);
  });
});
