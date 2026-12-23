import { describe, it, expect } from '@jest/globals';

import {
  zecToZats,
  zatsToZec,
  assessOutputs,
  type AssessableOutput,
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
    value,
    is_change: false,
    verified,
  });
  const change = (value: bigint): AssessableOutput => ({
    value,
    is_change: true,
    verified: true,
  });

  it('sums only recipient outputs (excludes change) and matches an honest claim', () => {
    const a = assessOutputs([recipient(50_000n), change(40_000n)], '0.0005');
    expect(a.verifiedOutgoing).toBe(50_000n);
    expect(a.claimedZats).toBe(50_000n);
    expect(a.amountMatches).toBe(true);
    expect(a.recipientCount).toBe(1);
    expect(a.multiplePayments).toBe(false);
    expect(a.hasUnverifiedRecipient).toBe(false);
  });

  it('flags a claim that does not match the verified outgoing total', () => {
    const a = assessOutputs([recipient(90_000n)], '0.0005');
    expect(a.verifiedOutgoing).toBe(90_000n);
    expect(a.claimedZats).toBe(50_000n);
    expect(a.amountMatches).toBe(false);
  });

  it('flags a split payment even when the aggregate matches the claim', () => {
    // 50k to one recipient + 40k to another sums to the 90k claim, but is two payments.
    const a = assessOutputs([recipient(50_000n), recipient(40_000n)], '0.0009');
    expect(a.amountMatches).toBe(true);
    expect(a.recipientCount).toBe(2);
    expect(a.multiplePayments).toBe(true);
  });

  it('flags an unverified recipient output (change verification does not count)', () => {
    const a = assessOutputs(
      [recipient(90_000n, false), change(10_000n)],
      '0.0009',
    );
    expect(a.hasUnverifiedRecipient).toBe(true);
  });

  it('treats an all-change transaction as zero outgoing', () => {
    const a = assessOutputs([change(90_000n)], '0');
    expect(a.verifiedOutgoing).toBe(0n);
    expect(a.recipientCount).toBe(0);
    expect(a.amountMatches).toBe(true);
  });
});
