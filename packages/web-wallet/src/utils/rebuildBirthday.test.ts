import { describe, it, expect } from 'vitest';
import { resolveRebuildBirthday } from './rebuildBirthday';
import { NU5_ACTIVATION } from '../config/constants';

describe('resolveRebuildBirthday', () => {
  const latestBlock = 3_000_000;

  it('uses the earliest saved birthday when both are present', () => {
    expect(
      resolveRebuildBirthday({
        snapBirthday: 2_500_000,
        idbBirthday: 2_400_000,
        hasPriorActivity: true,
        latestBlock,
      }),
    ).toBe(2_400_000);
  });

  it('uses the one saved birthday that survived', () => {
    expect(
      resolveRebuildBirthday({
        snapBirthday: undefined,
        idbBirthday: 2_450_000,
        hasPriorActivity: false,
        latestBlock,
      }),
    ).toBe(2_450_000);
  });

  it('scans conservatively from NU5 for a returning wallet with no saved birthday', () => {
    expect(
      resolveRebuildBirthday({
        hasPriorActivity: true,
        latestBlock,
      }),
    ).toBe(NU5_ACTIVATION);
  });

  it('uses the tip for a genuinely new wallet (no history, no saved birthday)', () => {
    expect(
      resolveRebuildBirthday({
        hasPriorActivity: false,
        latestBlock,
      }),
    ).toBe(latestBlock);
  });

  it('never returns a birthday below NU5, even from a bogus saved value', () => {
    expect(
      resolveRebuildBirthday({
        snapBirthday: 1, // below NU5
        hasPriorActivity: true,
        latestBlock,
      }),
    ).toBe(NU5_ACTIVATION);
  });

  it('ignores non-positive / non-finite saved values', () => {
    expect(
      resolveRebuildBirthday({
        snapBirthday: 0,
        idbBirthday: Number.NaN,
        hasPriorActivity: false,
        latestBlock,
      }),
    ).toBe(latestBlock);
  });
});
