// Pure, wasm-free migration decision logic for the signing dialogs:
// destination enforcement. Unit-testable in isolation.

/** An output as seen under the signing (active) key. */
export type ActiveSweepOutput = {
  pool: string;
  recipient: string | null;
  value: number | bigint;
  is_change: boolean;
};

/** The same output as seen under the portable (v2) key. */
export type PortableSweepOutput = {
  is_ours: boolean;
};

/** The portable account's per-pool receivers, as `decode_address_receivers` encodes them. */
export type PortableReceivers = {
  orchard: string | null;
  sapling: string | null;
  transparent: string | null;
};

// Enforce the migration destination. An honest sweep is shielded, returns no change, and
// every output pays the portable account's own derived address. We therefore reject
// transparent outputs (whose receiver the portable wallet may not monitor), change back to
// the legacy account, foreign recipients, and any output paying a different portable receiver
// than the one the Snap derived. Returns the swept total and the destination pool(s).
export function assessMigrationSweep(
  activeOutputs: readonly ActiveSweepOutput[],
  v2Outputs: readonly PortableSweepOutput[],
  v2Receivers: PortableReceivers,
): { sweptToPortable: bigint; destinationPools: string[] } {
  if (activeOutputs.length !== v2Outputs.length) {
    throw new Error(
      'Migration PCZT inspection was inconsistent; refusing to sign.',
    );
  }
  let sweptToPortable = 0n;
  const destinationPools = new Set<string>();
  for (let i = 0; i < activeOutputs.length; i++) {
    const out = activeOutputs[i];
    const v2Out = v2Outputs[i];
    if (!out || !v2Out) {
      throw new Error(
        'Migration PCZT inspection was inconsistent; refusing to sign.',
      );
    }
    if (out.pool === 'transparent') {
      throw new Error(
        'Refusing to sign: this migration has a transparent output. The sweep must ' +
          "move funds into your portable account's shielded pool.",
      );
    }
    if (out.is_change) {
      throw new Error(
        'Refusing to sign: this migration returns change to your legacy account. An ' +
          'honest sweep moves the whole balance with no change.',
      );
    }
    // Ironwood (post-NU6.3) reuses the account's Orchard receiver, so it resolves against the
    // same portable address; ownership and the exact-address check below are unchanged.
    const expected =
      out.pool === 'orchard' || out.pool === 'ironwood'
        ? v2Receivers.orchard
        : out.pool === 'sapling'
          ? v2Receivers.sapling
          : null;
    if (!v2Out.is_ours || !expected || out.recipient !== expected) {
      throw new Error(
        'Refusing to sign: this migration pays an address that is NOT your portable ' +
          'account. The destination may have been tampered with.',
      );
    }
    sweptToPortable += BigInt(out.value);
    destinationPools.add(out.pool);
  }
  if (sweptToPortable === 0n) {
    throw new Error(
      'Refusing to sign: this migration moves nothing to your portable account.',
    );
  }
  return { sweptToPortable, destinationPools: [...destinationPools] };
}
