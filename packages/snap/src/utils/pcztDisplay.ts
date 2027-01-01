// Pure, wasm-free helpers for the signing dialogs: amount conversion and the
// output assessment the trusted display relies on. Unit-testable in isolation.

export const ZATS_PER_ZEC = 100_000_000n;

/**
 * Parse a ZEC decimal string into zatoshis, without floating-point error. The amount is the site's
 * claim, so anything but a plain decimal is refused: text after a second dot, for example, must not
 * be ignored here and then shown in the dialog. More than 8 decimal places is refused rather than
 * truncated, since a truncated claim could match the verified amount and hide a mismatch.
 */
export function zecToZats(zec: string): bigint {
  const match = /^(\d{0,8})(?:\.(\d{0,8}))?$/.exec(zec.trim());
  const [, whole = '', fracRaw = ''] = match ?? [];
  if (whole + fracRaw === '') {
    throw new Error('The requested amount is not a valid ZEC amount.');
  }
  const frac = (fracRaw + '00000000').slice(0, 8);
  return BigInt(whole || '0') * ZATS_PER_ZEC + BigInt(frac || '0');
}

/** Capitalize a pool name (e.g. `"orchard"` → `"Orchard"`) for display. */
export function capitalizePool(pool: string): string {
  return pool ? pool.charAt(0).toUpperCase() + pool.slice(1) : pool;
}

/** Format zatoshis as a ZEC string with 8 decimal places. */
export function zatsToZec(zats: number | bigint): string {
  const z = BigInt(zats);
  const frac = (z % ZATS_PER_ZEC).toString().padStart(8, '0');
  return `${z / ZATS_PER_ZEC}.${frac}`;
}

/** The output fields the assessment reads from a `PcztSummary`. */
export type AssessableOutput = {
  pool: string;
  value: number | bigint;
  is_change: boolean;
  is_ours: boolean;
  verified: boolean;
};

/**
 * True iff every output stays in the user's own shielded balance — a self-transfer
 * (e.g. shielding), where nothing leaves the wallet. A transparent output never counts, even to one
 * of the user's own addresses: the site picks the address, the wallet may not watch it, and it is
 * public. It is treated as a payment instead.
 */
export function isSelfTransfer(outputs: readonly AssessableOutput[]): boolean {
  return (
    outputs.length > 0 &&
    outputs.every((o) => o.is_ours && o.pool !== 'transparent')
  );
}

/** Value entering the user's shielded pool: our own non-transparent outputs. */
export function shieldedInflow(outputs: readonly AssessableOutput[]): bigint {
  return outputs
    .filter((o) => o.is_ours && o.pool !== 'transparent')
    .reduce((acc, o) => acc + BigInt(o.value), 0n);
}

/** Zatoshis spent from each pool (the per-source breakdown of a sweep's inputs). */
export type PoolInputs = {
  sapling: bigint;
  orchard: bigint;
  ironwood: bigint;
  transparent: bigint;
};

/** A single nonzero source of a consolidation, for per-source display. */
export type MigrationSource = { pool: string; zats: bigint };

/** Signed per-pool value balance: positive = value left the pool (public), negative = entered it. */
export type PoolNetChange = { pool: string; net: bigint };

/** What a migration sweep discloses on the public chain, derived from validated per-pool inputs. */
export type MigrationDisclosure = {
  /** Nonzero per-source amounts (gross, where the funds are), in display order. */
  sources: MigrationSource[];
  /** Signed per-pool net balances (nonzero) — the values the turnstiles reveal on-chain. */
  netChanges: PoolNetChange[];
  /** Transparent portion — already public on-chain regardless of the move. */
  transparentZats: bigint;
  /**
   * Net amount actually revealed on-chain: transparent funds plus shielded value whose net lands in
   * a different pool (beyond the fee). Value that stays within its pool leaks only the fee and is NOT
   * counted here — so this is the exact public figure, not the gross inputs.
   */
  publicZats: bigint;
  /** Shielded value lands in a pool it did not start in (a turnstile crossing reveals the amount). */
  crossesPools: boolean;
  /** Everything stays within one shielded pool, so only the fee leaks. */
  onlyFeePublic: boolean;
};

const SHIELDED_POOLS = ['sapling', 'orchard', 'ironwood'] as const;
const ALL_POOLS = ['sapling', 'orchard', 'ironwood', 'transparent'] as const;

/**
 * Assess what a migration/consolidation reveals publicly, from the PCZT-derived per-pool input AND
 * output amounts plus the fee. The public figure is the NET value balance: transparent funds
 * (already public) plus shielded value that actually crosses into another pool. A pool's signed net
 * (inputs − outputs) is what its turnstile reveals; a pool can be both a source and a destination,
 * so destinations are NOT excluded. The fee is the sum of all nets, so shielded outflow up to the
 * fee is just the fee and does not count as a crossing.
 */
export function assessMigrationDisclosure(
  poolInputs: PoolInputs,
  poolOutputs: PoolInputs,
  feeZats: bigint,
): MigrationDisclosure {
  const net = (p: keyof PoolInputs): bigint => poolInputs[p] - poolOutputs[p];

  // "Moving from" shows gross per-source, so the user sees where their funds actually are.
  const sources: MigrationSource[] = ALL_POOLS.map((pool) => ({
    pool,
    zats: poolInputs[pool],
  })).filter((s) => s.zats > 0n);

  // Signed per-pool balances the chain reveals; + left the pool, − entered it.
  const netChanges: PoolNetChange[] = ALL_POOLS.map((pool) => ({
    pool,
    net: net(pool),
  })).filter((c) => c.net !== 0n);

  // Shielded value that left its pool (gross); value up to the fee is just the fee, the rest crosses.
  const shieldedOutflow = SHIELDED_POOLS.reduce((acc, p) => {
    const n = net(p);
    return acc + (n > 0n ? n : 0n);
  }, 0n);
  const shieldedCrossing =
    shieldedOutflow > feeZats ? shieldedOutflow - feeZats : 0n;

  const transparentZats = poolInputs.transparent;
  const publicZats = transparentZats + shieldedCrossing;
  // Only the fee leaks when a single shielded pool's balance changes. If two do, both changes are
  // public, even when together they are no larger than the fee.
  const onlyFeePublic =
    netChanges.length === 1 &&
    netChanges[0]?.pool !== 'transparent' &&
    netChanges[0]?.net === feeZats;
  const crossesPools = shieldedOutflow > 0n && !onlyFeePublic;

  return {
    sources,
    netChanges,
    transparentZats,
    publicZats,
    crossesPools,
    onlyFeePublic,
  };
}

/** The summary fields the disclosure is computed from. Mirrors `PcztSummary`. */
export type DisclosableSummary = {
  outputs: readonly { pool: string; value: number | bigint }[];
  total_in: number | bigint;
  fee: number | bigint;
  sapling_in: number | bigint;
  orchard_in: number | bigint;
  ironwood_in: number | bigint;
  transparent_in: number | bigint;
};

/**
 * Assess what a described PCZT reveals on-chain. Throws if the per-pool inputs do not add up to the
 * total, so a missing figure can never be shown to the user as zero.
 */
export function discloseSummary(
  summary: DisclosableSummary,
): MigrationDisclosure {
  const inputs: PoolInputs = {
    sapling: BigInt(summary.sapling_in ?? 0),
    orchard: BigInt(summary.orchard_in ?? 0),
    ironwood: BigInt(summary.ironwood_in ?? 0),
    transparent: BigInt(summary.transparent_in ?? 0),
  };
  const outputs: PoolInputs = {
    sapling: 0n,
    orchard: 0n,
    ironwood: 0n,
    transparent: 0n,
  };
  for (const o of summary.outputs) {
    if (!(o.pool in outputs)) {
      throw new Error(`Unknown pool in the transaction: ${o.pool}`);
    }
    outputs[o.pool as keyof PoolInputs] += BigInt(o.value);
  }
  const totalIn = ALL_POOLS.reduce((acc, p) => acc + inputs[p], 0n);
  if (totalIn !== BigInt(summary.total_in)) {
    throw new Error(
      'The transaction inputs could not be broken down by pool; refusing to sign.',
    );
  }
  return assessMigrationDisclosure(inputs, outputs, BigInt(summary.fee));
}

/** Plain-language statement of what a transaction reveals on-chain, for the signing dialogs. */
export function privacySentence(
  disclosure: MigrationDisclosure,
  feeZats: number | bigint,
): string {
  if (disclosure.onlyFeePublic) {
    return `this stays within one shielded pool, so only the network fee (${zatsToZec(feeZats)} ZEC) is revealed on-chain — the amount moved stays shielded.`;
  }
  const parts = [
    disclosure.publicZats > 0n
      ? `about ${zatsToZec(disclosure.publicZats)} ZEC of this transaction is visible on the public blockchain (beyond the ${zatsToZec(feeZats)} ZEC fee).`
      : 'the change in each pool balance listed here is visible on the public blockchain.',
  ];
  if (disclosure.transparentZats > 0n) {
    parts.push(
      `The transparent funds being spent (${zatsToZec(disclosure.transparentZats)} ZEC) are already public.`,
    );
  }
  if (disclosure.crossesPools) {
    parts.push(
      'Moving shielded funds between pools reveals the amount crossing on-chain.',
    );
  }
  parts.push('Approving is your consent to make this public.');
  return parts.join(' ');
}

/** Facts the signing dialog derives from the verified outputs and the site's claim. */
export type OutputAssessment = {
  /** Sum of non-change (recipient) outputs — what actually leaves the wallet. */
  verifiedOutgoing: bigint;
  /** The site's claimed amount, in zatoshis. */
  claimedZats: bigint;
  /** Whether the claim matches the verified outgoing total exactly. */
  amountMatches: boolean;
  /** Every output stays in the user's own shielded balance. */
  selfTransfer: boolean;
  /**
   * Whether the claim is consistent with what the transaction does: for a payment, or a transfer to
   * one of the user's own addresses, the sum of the non-change outputs; for a shield, whose outputs
   * are all change, the value entering the shielded pool (see `selfTransferClaimMatches`).
   */
  claimMatches: boolean;
  /** Number of recipient (non-change) outputs. */
  recipientCount: number;
  /** More than one recipient output — a split payment the single total can mask. */
  multiplePayments: boolean;
  /** Any recipient output that is not commitment-verified. */
  hasUnverifiedRecipient: boolean;
};

/**
 * Does the site's claimed amount plausibly match a self-transfer's verified shielded inflow? A
 * self-transfer (e.g. shielding) moves funds only within the wallet, so the external-payment amount
 * check does not apply — but the claim should still be consistent with what actually enters the
 * shielded pool, so a grossly wrong claim is still flagged. The legitimate range is the inflow itself
 * (a claim of the net amount) up to the inflow plus the fee (a shield usually claims the gross input,
 * of which the fee is then deducted). Anything outside that band is a material mismatch.
 */
export function selfTransferClaimMatches(
  shieldedInflowZats: bigint,
  claimedZats: bigint,
  feeZats: bigint,
): boolean {
  return (
    claimedZats >= shieldedInflowZats &&
    claimedZats <= shieldedInflowZats + feeZats
  );
}

/** Derive the signing dialog's decision facts from the verified outputs and the site's claim. */
export function assessOutputs(
  outputs: readonly AssessableOutput[],
  claimedAmountZec: string,
  feeZats: bigint,
): OutputAssessment {
  const recipientOutputs = outputs.filter((o) => !o.is_change);
  const verifiedOutgoing = recipientOutputs.reduce(
    (acc, o) => acc + BigInt(o.value),
    0n,
  );
  const claimedZats = zecToZats(claimedAmountZec);
  const amountMatches = claimedZats === verifiedOutgoing;
  const selfTransfer = isSelfTransfer(outputs);
  return {
    verifiedOutgoing,
    claimedZats,
    amountMatches,
    selfTransfer,
    claimMatches:
      selfTransfer && recipientOutputs.length === 0
        ? selfTransferClaimMatches(
            shieldedInflow(outputs),
            claimedZats,
            feeZats,
          )
        : amountMatches,
    recipientCount: recipientOutputs.length,
    multiplePayments: recipientOutputs.length > 1,
    hasUnverifiedRecipient: recipientOutputs.some((o) => !o.verified),
  };
}
