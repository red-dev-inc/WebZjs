// Pure, wasm-free migration decision logic for the signing dialogs:
// destination enforcement and consent classification. Unit-testable in isolation.

/** The migration fields the signPczt dialog classifies. Mirrors `MigrationSummary`. */
export type MigrationFacts = {
  to_self: boolean;
  is_clean_path_a: boolean;
};

export type MigrationClass =
  | 'none' // not a migration
  | 'clean-self' // migrates only to the user's own wallet
  | 'not-self' // Ironwood funds leave to someone else — hard warning
  | 'self-with-extras'; // self-migration plus additional payments

/** Classify a PCZT's migration summary for the signPczt consent dialog. */
export function classifyMigration(
  migration: MigrationFacts | null | undefined,
): MigrationClass {
  if (!migration) {
    return 'none';
  }
  if (migration.to_self && migration.is_clean_path_a) {
    return 'clean-self';
  }
  if (!migration.to_self) {
    return 'not-self';
  }
  return 'self-with-extras';
}

/** An output as seen under the signing (active) key. */
export type ActiveSweepOutput = {
  value: number | bigint;
  is_change: boolean;
};

/** The same output as seen under the portable (v2) key. */
export type PortableSweepOutput = {
  is_ours: boolean;
};

// Enforce the migration destination: every output is change to us or a payment to the
// portable account. Returns the swept total; throws on a swapped/misaligned/empty sweep.
export function assessMigrationSweep(
  activeOutputs: readonly ActiveSweepOutput[],
  v2Outputs: readonly PortableSweepOutput[],
): { sweptToPortable: bigint } {
  if (activeOutputs.length !== v2Outputs.length) {
    throw new Error(
      'Migration PCZT inspection was inconsistent; refusing to sign.',
    );
  }
  let sweptToPortable = 0n;
  for (let i = 0; i < activeOutputs.length; i++) {
    const out = activeOutputs[i];
    const v2Out = v2Outputs[i];
    if (!out || !v2Out) {
      throw new Error(
        'Migration PCZT inspection was inconsistent; refusing to sign.',
      );
    }
    if (out.is_change) {
      continue;
    }
    if (v2Out.is_ours) {
      sweptToPortable += BigInt(out.value);
      continue;
    }
    throw new Error(
      'Refusing to sign: this migration pays an address that is NOT your ' +
        'portable account. The destination may have been tampered with.',
    );
  }
  if (sweptToPortable === 0n) {
    throw new Error(
      'Refusing to sign: this migration moves nothing to your portable account.',
    );
  }
  return { sweptToPortable };
}
