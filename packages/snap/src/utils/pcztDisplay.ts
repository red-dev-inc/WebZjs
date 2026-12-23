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

/** Format zatoshis as a ZEC string with 8 decimal places. */
export function zatsToZec(zats: number | bigint): string {
  const z = BigInt(zats);
  const frac = (z % ZATS_PER_ZEC).toString().padStart(8, '0');
  return `${z / ZATS_PER_ZEC}.${frac}`;
}

/** The output fields the assessment reads from a `PcztSummary`. */
export type AssessableOutput = {
  value: number | bigint;
  is_change: boolean;
  verified: boolean;
};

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
