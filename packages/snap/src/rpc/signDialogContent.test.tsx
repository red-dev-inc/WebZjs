import { describe, it, expect } from '@jest/globals';

import {
  buildLegacyShieldContent,
  buildSignPcztContent,
  buildSweepContent,
} from './signDialogContent';

// The dialog builders are pure (no key material / Wasm), so we can assert the exact text a user
// sees for a given PCZT summary: memos in full, the amounts, and each substitution warning. The
// rendered content is a tree of plain objects, so JSON.stringify + substring is enough to inspect it.
type SignSummary = Parameters<typeof buildSignPcztContent>[0];
type Out = SignSummary['outputs'][number];

const text = (content: unknown): string => JSON.stringify(content);

const payment = (memo: string | null, value = 90_000): Out => ({
  pool: 'orchard',
  recipient: 'u1recipient',
  user_address: 'u1recipient',
  value,
  memo,
  is_change: false,
  is_ours: false,
  verified: true,
});

const summary = (outputs: Out[]): SignSummary => ({
  outputs,
  total_in: 100_000,
  fee: 10_000,
  sapling_in: 0,
  orchard_in: 100_000,
  ironwood_in: 0,
  transparent_in: 0,
  expiry_height: 3_000_040,
  lock_time: 0,
  migration: null,
});

describe('buildSignPcztContent', () => {
  it('shows a maximum-length memo in full', () => {
    const memo = 'A'.repeat(512);
    const content = buildSignPcztContent(
      summary([payment(memo)]),
      { amount: '0.0009' },
      'ab',
      'https://example.test',
      false,
    );
    expect(text(content)).toContain(memo);
  });

  it('shows a multibyte (non-ASCII) memo faithfully', () => {
    const memo = '日本語 😀 Привет';
    const content = buildSignPcztContent(
      summary([payment(memo)]),
      { amount: '0.0009' },
      'ab',
      'https://example.test',
      false,
    );
    const rendered = text(content);
    expect(rendered).toContain('日本語');
    expect(rendered).toContain('😀');
    expect(rendered).toContain('Привет');
  });

  it('shows the memo of every output when there are several', () => {
    const content = buildSignPcztContent(
      summary([payment('first-memo', 40_000), payment('second-memo', 50_000)]),
      { amount: '0.0009' },
      'ab',
      'https://example.test',
      false,
    );
    const rendered = text(content);
    expect(rendered).toContain('first-memo');
    expect(rendered).toContain('second-memo');
    // Two distinct recipients but a single-recipient claim must raise the split-payment warning.
    expect(rendered).toContain('separate payments');
  });

  it('warns when the claimed recipient is paid by no output', () => {
    const content = buildSignPcztContent(
      summary([payment(null)]),
      { amount: '0.0009' },
      'ab',
      'https://example.test',
      true,
    );
    expect(text(content)).toContain(
      'no payment in this transaction goes to that address',
    );
  });

  it('warns when the PCZT amount differs from the site claim', () => {
    const content = buildSignPcztContent(
      summary([payment(null)]),
      { amount: '5.0' },
      'ab',
      'https://example.test',
      false,
    );
    expect(text(content)).toContain('Do not approve unless you trust this');
  });

  it('shows the expiry height and the migration amount and source pool', () => {
    const migrationSummary: SignSummary = {
      outputs: [{ ...payment(null), pool: 'ironwood', value: 5_000_000_000 }],
      total_in: 5_000_010_000,
      fee: 10_000,
      sapling_in: 5_000_010_000,
      orchard_in: 0,
      ironwood_in: 0,
      transparent_in: 0,
      expiry_height: 3_000_040,
      lock_time: 0,
      migration: { amount: 5_000_000_000, source_pool: 'sapling' },
    };
    const content = buildSignPcztContent(
      migrationSummary,
      { amount: '50' },
      'ab',
      'https://example.test',
      false,
    );
    const rendered = text(content);
    expect(rendered).toContain('Migrate to Ironwood');
    expect(rendered).toContain('50.00000000 ZEC');
    expect(rendered).toContain('Sapling');
    expect(rendered).toContain('Expires at block');
    expect(rendered).toContain('3000040');
  });
});

describe('buildSweepContent', () => {
  const active = {
    outputs: [{ pool: 'orchard', value: 40_000, memo: 'migration note' }],
    total_in: 50_000,
    fee: 10_000,
    sapling_in: 50_000,
    orchard_in: 0,
    ironwood_in: 0,
    transparent_in: 0,
    expiry_height: 3_000_040,
  };

  it('shows the destination, swept amount, memo and expiry', () => {
    const content = buildSweepContent({
      active,
      origin: 'https://example.test',
      pcztHexTring: 'ab',
      heading: 'Move funds to your portable Zcash account',
      v2Address: 'u1portable',
      destinationPools: ['orchard'],
      sweptToPortable: 40_000,
    });
    const rendered = text(content);
    expect(rendered).toContain('Move funds to your portable Zcash account');
    expect(rendered).toContain('u1portable');
    expect(rendered).toContain('0.0004'); // 40,000 zats swept
    expect(rendered).toContain('migration note');
    expect(rendered).toContain('Expires at block');
  });
});

describe('buildLegacyShieldContent', () => {
  it('shows the shielded amount, memo and expiry', () => {
    const content = buildLegacyShieldContent(
      {
        outputs: [{ pool: 'orchard', value: 90_000, memo: 'shield memo' }],
        total_in: 100_000,
        fee: 10_000,
        sapling_in: 0,
        orchard_in: 0,
        ironwood_in: 0,
        transparent_in: 100_000,
        expiry_height: 3_000_040,
      },
      'https://example.test',
      'ab',
    );
    const rendered = text(content);
    expect(rendered).toContain('Shield legacy transparent funds');
    expect(rendered).toContain('0.0010'); // 100,000 transparent zats shielded
    expect(rendered).toContain('shield memo');
    expect(rendered).toContain('Expires at block');
  });
});
