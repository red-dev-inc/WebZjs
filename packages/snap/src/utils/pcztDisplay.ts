// Pure, wasm-free helpers for the signing dialogs: amount conversion and the
// output assessment the trusted display relies on. Unit-testable in isolation.

export const ZATS_PER_ZEC = 100_000_000n;

/** Parse a ZEC decimal string into zatoshis, without floating-point error. */
export function zecToZats(zec: string): bigint {
  const [whole, fracRaw = ''] = zec.trim().split('.');
  // ZEC has 8 decimal places; reject extra precision rather than truncating it
  // (a truncated claim could match the verified amount and hide a mismatch).
  if (fracRaw.length > 8) {
    throw new Error(`amount has more than 8 decimal places: ${zec}`);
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
 * True iff every output pays one of the user's own addresses — a self-transfer
 * (e.g. shielding), where nothing leaves the wallet, so the external-payment
 * amount comparison does not apply and must not raise a mismatch warning.
 */
export function isSelfTransfer(outputs: readonly AssessableOutput[]): boolean {
  return outputs.length > 0 && outputs.every((o) => o.is_ours);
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
  /** Whole sweep stays within shielded pools with no transparent funds, so only the fee leaks. */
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
  const crossesPools = shieldedCrossing > 0n;
  const hasShieldedValue = SHIELDED_POOLS.some((p) => poolInputs[p] > 0n);
  const onlyFeePublic = publicZats === 0n && hasShieldedValue;

  return {
    sources,
    netChanges,
    transparentZats,
    publicZats,
    crossesPools,
    onlyFeePublic,
  };
}

/** Facts the signing dialog derives from the verified outputs and the site's claim. */
export type OutputAssessment = {
  /** Sum of non-change (recipient) outputs — what actually leaves the wallet. */
  verifiedOutgoing: bigint;
  /** The site's claimed amount, in zatoshis. */
  claimedZats: bigint;
  /** Whether the claim matches the verified outgoing total exactly. */
  amountMatches: boolean;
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
): OutputAssessment {
  const recipientOutputs = outputs.filter((o) => !o.is_change);
  const verifiedOutgoing = recipientOutputs.reduce(
    (acc, o) => acc + BigInt(o.value),
    0n,
  );
  const claimedZats = zecToZats(claimedAmountZec);
  return {
    verifiedOutgoing,
    claimedZats,
    amountMatches: claimedZats === verifiedOutgoing,
    recipientCount: recipientOutputs.length,
    multiplePayments: recipientOutputs.length > 1,
    hasUnverifiedRecipient: recipientOutputs.some((o) => !o.verified),
  };
}
