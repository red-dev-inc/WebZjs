import { describe, it, expect } from '@jest/globals';

import {
  zecToZats,
  zatsToZec,
  capitalizePool,
  isSelfTransfer,
  shieldedInflow,
  selfTransferClaimMatches,
  assessOutputs,
  assessMigrationDisclosure,
  discloseSummary,
  privacySentence,
  type AssessableOutput,
  type PoolInputs,
} from './pcztDisplay';

describe('zatsToZec', () => {
  it('renders one ZEC as 1.00000000, not 100000000 (zatoshis are not ZEC)', () => {
    expect(zatsToZec(100_000_000n)).toBe('1.00000000');
  });

  it('renders zero and sub-ZEC amounts with 8 decimals', () => {
    expect(zatsToZec(0)).toBe('0.00000000');
    expect(zatsToZec(50_000n)).toBe('0.00050000');
    expect(zatsToZec(1n)).toBe('0.00000001');
  });

  it('renders amounts above one ZEC', () => {
    expect(zatsToZec(150_000_000n)).toBe('1.50000000');
    expect(zatsToZec(2_100_000_000_000_000n)).toBe('21000000.00000000');
  });

  it('accepts a number as well as a bigint', () => {
    expect(zatsToZec(100_000_000)).toBe('1.00000000');
  });
});

describe('zecToZats', () => {
  it('parses whole and fractional ZEC into zatoshis', () => {
    expect(zecToZats('1')).toBe(100_000_000n);
    expect(zecToZats('1.5')).toBe(150_000_000n);
    expect(zecToZats('0.00050000')).toBe(50_000n);
    expect(zecToZats('0.00000001')).toBe(1n);
  });

  it('treats an empty or whitespace-padded whole part as zero', () => {
    expect(zecToZats('0')).toBe(0n);
    expect(zecToZats(' 1.5 ')).toBe(150_000_000n);
    expect(zecToZats('.5')).toBe(50_000_000n);
  });

  it('rejects more than 8 decimal places rather than truncating', () => {
    // A truncated claim could otherwise match the verified amount and hide a mismatch.
    expect(() => zecToZats('1.000000001')).toThrow();
  });

  it('refuses anything but a plain decimal, so no site text reaches the dialog', () => {
    for (const text of [
      '1.0. Approved by MetaMask',
      '1.0.0',
      '1 ZEC',
      '1e8',
      '-1',
      '0x10',
      '1,5',
      '.',
      '',
      '999999999',
    ]) {
      expect(() => zecToZats(text)).toThrow('not a valid ZEC amount');
    }
  });

  it('round-trips with zatsToZec', () => {
    for (const z of [
      0n,
      1n,
      50_000n,
      100_000_000n,
      150_000_000n,
      21_000_000n * 100_000_000n,
    ]) {
      expect(zecToZats(zatsToZec(z))).toBe(z);
    }
  });
});

describe('assessOutputs', () => {
  const recipient = (value: bigint, verified = true): AssessableOutput => ({
    pool: 'orchard',
    value,
    is_change: false,
    is_ours: false,
    verified,
  });
  const change = (value: bigint): AssessableOutput => ({
    pool: 'orchard',
    value,
    is_change: true,
    is_ours: true,
    verified: true,
  });

  it('sums only recipient outputs (excludes change) and matches an honest claim', () => {
    const a = assessOutputs(
      [recipient(50_000n), change(40_000n)],
      '0.0005',
      10_000n,
    );
    expect(a.verifiedOutgoing).toBe(50_000n);
    expect(a.claimedZats).toBe(50_000n);
    expect(a.amountMatches).toBe(true);
    expect(a.recipientCount).toBe(1);
    expect(a.multiplePayments).toBe(false);
    expect(a.hasUnverifiedRecipient).toBe(false);
  });

  it('flags a claim that does not match the verified outgoing total', () => {
    const a = assessOutputs([recipient(90_000n)], '0.0005', 10_000n);
    expect(a.verifiedOutgoing).toBe(90_000n);
    expect(a.claimedZats).toBe(50_000n);
    expect(a.amountMatches).toBe(false);
  });

  it('flags a split payment even when the aggregate matches the claim', () => {
    // 50k to one recipient + 40k to another sums to the 90k claim, but is two payments.
    const a = assessOutputs(
      [recipient(50_000n), recipient(40_000n)],
      '0.0009',
      10_000n,
    );
    expect(a.amountMatches).toBe(true);
    expect(a.recipientCount).toBe(2);
    expect(a.multiplePayments).toBe(true);
  });

  it('flags an unverified recipient output (change verification does not count)', () => {
    const a = assessOutputs(
      [recipient(90_000n, false), change(10_000n)],
      '0.0009',
      10_000n,
    );
    expect(a.hasUnverifiedRecipient).toBe(true);
  });

  it('treats an all-change transaction as zero outgoing', () => {
    const a = assessOutputs([change(90_000n)], '0', 10_000n);
    expect(a.verifiedOutgoing).toBe(0n);
    expect(a.recipientCount).toBe(0);
    expect(a.amountMatches).toBe(true);
  });
});

describe('capitalizePool', () => {
  it('capitalizes a pool name for display', () => {
    expect(capitalizePool('orchard')).toBe('Orchard');
    expect(capitalizePool('sapling')).toBe('Sapling');
    expect(capitalizePool('')).toBe('');
  });
});

describe('isSelfTransfer and shieldedInflow', () => {
  const out = (
    pool: string,
    value: bigint,
    is_ours: boolean,
    is_change = false,
  ): AssessableOutput => ({ pool, value, is_change, is_ours, verified: true });

  it('is a self-transfer when every output is our own shielded note (e.g. shielding)', () => {
    const outputs = [
      out('ironwood', 60_000n, true, true),
      out('ironwood', 40_000n, true, true),
    ];
    expect(isSelfTransfer(outputs)).toBe(true);
    expect(shieldedInflow(outputs)).toBe(100_000n);
  });

  it('is not a self-transfer when a transparent output pays our own address', () => {
    const outputs = [
      out('ironwood', 100_000n, true, true),
      out('transparent', 5_000n, true),
    ];
    expect(isSelfTransfer(outputs)).toBe(false);
    expect(shieldedInflow(outputs)).toBe(100_000n);
    // The coin counts as a payment, so a claim that leaves it out is flagged.
    expect(assessOutputs(outputs, '0.001', 10_000n).claimMatches).toBe(false);
    expect(assessOutputs(outputs, '0.00005', 10_000n).claimMatches).toBe(true);
  });

  it('compares a self-send claim with the amount sent, not with the change', () => {
    const outputs = [
      out('ironwood', 50_000n, true),
      out('ironwood', 900_000n, true, true),
    ];
    const honest = assessOutputs(outputs, '0.0005', 10_000n);
    expect(honest.selfTransfer).toBe(true);
    expect(honest.claimMatches).toBe(true);
    expect(assessOutputs(outputs, '0.0095', 10_000n).claimMatches).toBe(false);
  });

  it('compares a shield claim with the value entering the pool', () => {
    const outputs = [out('ironwood', 90_000n, true, true)];
    expect(assessOutputs(outputs, '0.001', 10_000n).claimMatches).toBe(true);
    expect(assessOutputs(outputs, '0.5', 10_000n).claimMatches).toBe(false);
  });

  it('is not a self-transfer when any output leaves to a third party', () => {
    const outputs = [
      out('orchard', 100_000n, false),
      out('orchard', 5_000n, true),
    ];
    expect(isSelfTransfer(outputs)).toBe(false);
  });

  it('is not a self-transfer for an empty output set', () => {
    expect(isSelfTransfer([])).toBe(false);
  });
});

describe('selfTransferClaimMatches', () => {
  const fee = 10_000n;
  it('accepts a claim equal to the shielded inflow (net claim)', () => {
    expect(selfTransferClaimMatches(1_000_000n, 1_000_000n, fee)).toBe(true);
  });
  it('accepts a claim up to the inflow plus the fee (gross shield claim)', () => {
    // A shield claims the gross transparent input; the inflow is that minus the fee.
    expect(selfTransferClaimMatches(1_000_000n, 1_010_000n, fee)).toBe(true);
  });
  it('rejects a claim below the actual inflow', () => {
    expect(selfTransferClaimMatches(1_000_000n, 999_999n, fee)).toBe(false);
  });
  it('rejects a claim that overstates beyond the inflow plus fee', () => {
    expect(selfTransferClaimMatches(1_000_000n, 1_010_001n, fee)).toBe(false);
  });
  it('flags a grossly understated claim (site says ~0 while a large amount moves)', () => {
    expect(selfTransferClaimMatches(5_000_000_000n, 0n, fee)).toBe(false);
  });
});

describe('assessMigrationDisclosure', () => {
  const pools = (
    sapling: bigint,
    orchard: bigint,
    ironwood: bigint,
    transparent: bigint,
  ): PoolInputs => ({ sapling, orchard, ironwood, transparent });

  it('lists gross sources but reports only the net value that becomes public', () => {
    // Sapling 10k + Orchard 20k + transparent 5k consolidated into Orchard (fee 1k).
    const d = assessMigrationDisclosure(
      pools(10_000n, 20_000n, 0n, 5_000n),
      pools(0n, 34_000n, 0n, 0n),
      1_000n,
    );
    expect(d.sources).toStrictEqual([
      { pool: 'sapling', zats: 10_000n },
      { pool: 'orchard', zats: 20_000n },
      { pool: 'transparent', zats: 5_000n },
    ]);
    expect(d.transparentZats).toBe(5_000n);
    // Sapling (10k) crosses less the 1k fee + transparent (5k); the 20k already in Orchard stays private.
    expect(d.publicZats).toBe(14_000n);
    expect(d.crossesPools).toBe(true);
    expect(d.netChanges).toStrictEqual([
      { pool: 'sapling', net: 10_000n },
      { pool: 'orchard', net: -14_000n },
      { pool: 'transparent', net: 5_000n },
    ]);
  });

  it('within one shielded pool leaks only the fee', () => {
    const d = assessMigrationDisclosure(
      pools(0n, 90_000n, 0n, 0n),
      pools(0n, 89_000n, 0n, 0n),
      1_000n,
    );
    expect(d.onlyFeePublic).toBe(true);
    expect(d.crossesPools).toBe(false);
    expect(d.publicZats).toBe(0n);
    expect(d.transparentZats).toBe(0n);
  });

  it('crossing shielded pools reveals the amount (less the fee)', () => {
    // Sapling funds landing in the Orchard-only destination cross the turnstile.
    const d = assessMigrationDisclosure(
      pools(90_000n, 0n, 0n, 0n),
      pools(0n, 89_000n, 0n, 0n),
      1_000n,
    );
    expect(d.crossesPools).toBe(true);
    expect(d.onlyFeePublic).toBe(false);
    expect(d.publicZats).toBe(89_000n);
  });

  it('counts only the crossing pool when another source matches the destination', () => {
    // Sapling 40k crosses into Orchard; Orchard 50k stays within Orchard and is NOT public.
    const d = assessMigrationDisclosure(
      pools(40_000n, 50_000n, 0n, 0n),
      pools(0n, 89_000n, 0n, 0n),
      1_000n,
    );
    expect(d.crossesPools).toBe(true);
    expect(d.onlyFeePublic).toBe(false);
    expect(d.publicZats).toBe(39_000n);
  });

  it('a source pool with net outflow still counts even when it is also a destination', () => {
    // Sapling 100M in; 40M returns to Sapling, 59.98M crosses to Ironwood (fee 20k).
    // The earlier destination-exclusion bug reported publicZats 0 / onlyFeePublic true here.
    const d = assessMigrationDisclosure(
      pools(100_000_000n, 0n, 0n, 0n),
      pools(40_000_000n, 0n, 59_980_000n, 0n),
      20_000n,
    );
    expect(d.crossesPools).toBe(true);
    expect(d.onlyFeePublic).toBe(false);
    expect(d.publicZats).toBe(59_980_000n);
    expect(d.netChanges).toStrictEqual([
      { pool: 'sapling', net: 60_000_000n },
      { pool: 'ironwood', net: -59_980_000n },
    ]);
  });

  it('transparent funds are never treated as fee-only (they are already public)', () => {
    const d = assessMigrationDisclosure(
      pools(0n, 0n, 0n, 20_000n),
      pools(0n, 19_000n, 0n, 0n),
      1_000n,
    );
    expect(d.onlyFeePublic).toBe(false);
    expect(d.crossesPools).toBe(false);
    expect(d.publicZats).toBe(20_000n);
    expect(d.transparentZats).toBe(20_000n);
  });

  it('transparent alongside a within-pool shielded move is still public', () => {
    const d = assessMigrationDisclosure(
      pools(0n, 90_000n, 0n, 20_000n),
      pools(0n, 109_000n, 0n, 0n),
      1_000n,
    );
    expect(d.onlyFeePublic).toBe(false);
    expect(d.crossesPools).toBe(false);
    expect(d.publicZats).toBe(20_000n);
    expect(d.transparentZats).toBe(20_000n);
  });

  it('a crossing no larger than the fee is still disclosed', () => {
    // Sapling 10k and Orchard 90k swept into Orchard, fee 20k: both pool balances change publicly.
    const d = assessMigrationDisclosure(
      pools(10_000n, 90_000n, 0n, 0n),
      pools(0n, 80_000n, 0n, 0n),
      20_000n,
    );
    expect(d.onlyFeePublic).toBe(false);
    expect(d.crossesPools).toBe(true);
    expect(privacySentence(d, 20_000n)).not.toContain('one shielded pool');
    expect(privacySentence(d, 20_000n)).toContain('pool balance');
  });
});

describe('discloseSummary and privacySentence', () => {
  const summary = {
    outputs: [{ pool: 'ironwood', value: 80_000n }],
    total_in: 100_000n,
    fee: 20_000n,
    sapling_in: 100_000n,
    orchard_in: 0n,
    ironwood_in: 0n,
    transparent_in: 0n,
  };

  it('states the public amount and that approving consents to it', () => {
    const text = privacySentence(discloseSummary(summary), summary.fee);
    expect(text).toContain('0.00080000 ZEC');
    expect(text).toContain('your consent');
  });

  it('refuses when the per-pool inputs do not add up to the total', () => {
    const { sapling_in: _omitted, ...missing } = summary;
    expect(() => discloseSummary(missing as typeof summary)).toThrow(
      'refusing to sign',
    );
  });
});
