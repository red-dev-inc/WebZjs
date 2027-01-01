import {
  SeedFingerprint,
  UnifiedSpendingKey,
  pczt_describe,
  pczt_validate,
  pczt_sign,
  pczt_txid,
  decode_address_receivers,
  Pczt,
} from '@zcashcommunitygrants/webzjs-keys';

import { NETWORK } from '../config';
import {
  getSeed,
  getActiveDerivationVersion,
  PORTABLE_DERIVATION_VERSION,
  type DerivationVersion,
} from '../utils/getSeed';
import {
  assessMigrationSweep,
  type PortableReceivers,
} from '../utils/migrationDecision';

import { armMigrationSweep } from './migrate';
import { buildSweepContent } from './signDialogContent';

export type SignMigrationParams = {
  pcztHexTring: string;
};

/** A single output recovered from a PCZT by `pczt_describe`. */
type PcztOutputSummary = {
  pool: string;
  recipient: string | null;
  value: number | bigint;
  memo: string | null;
  is_change: boolean;
  is_ours: boolean;
  verified: boolean;
};

type PcztSummary = {
  network: string;
  outputs: PcztOutputSummary[];
  total_in: number | bigint;
  total_out: number | bigint;
  fee: number | bigint;
  sapling_in: number | bigint;
  orchard_in: number | bigint;
  ironwood_in: number | bigint;
  transparent_in: number | bigint;
  expiry_height: number;
  lock_time: number;
  migration: unknown;
};

/**
 * Sign a sweep of `sourceVersion`'s notes into the Snap-derived portable (v2) account. The Snap
 * re-derives v2 itself and refuses unless every output is change or a payment to v2 — the dApp
 * cannot swap the destination. Shared by the migration sweep and post-switch legacy recovery.
 */
export async function signSweepToPortable(
  pcztHexTring: string,
  origin: string,
  sourceVersion: DerivationVersion,
  heading: string,
): Promise<string> {
  // Odd-length hex would be silently truncated by Buffer.from.
  if (!/^[0-9a-fA-F]+$/.test(pcztHexTring) || pcztHexTring.length % 2 !== 0) {
    throw new Error('pcztHexTring must be valid, even-length hex');
  }
  const pczt = Pczt.from_bytes(
    new Uint8Array(Buffer.from(pcztHexTring, 'hex')),
  );

  // Signing key = the account that owns the spent notes.
  const seedActive = await getSeed(sourceVersion);
  const uskActive = new UnifiedSpendingKey(NETWORK, seedActive, 0);
  const ufvkActive = uskActive.to_unified_full_viewing_key();
  const seedFp = new SeedFingerprint(seedActive);

  // Portable (v2) account — the only permitted destination for the sweep. The Snap
  // derives its address itself (the same one `getPortableAddress` hands the dApp), so the
  // sweep can be pinned to this account's own receivers rather than any v2-owned address.
  const seedV2 = await getSeed(PORTABLE_DERIVATION_VERSION);
  const ufvkV2 = new UnifiedSpendingKey(
    NETWORK,
    seedV2,
    0,
  ).to_unified_full_viewing_key();
  const v2Address = ufvkV2.get_unified_address(NETWORK);
  const v2Receivers = JSON.parse(
    decode_address_receivers(NETWORK, v2Address),
  ) as PortableReceivers;

  // --- Layer B: hard gate under the signing key (spends are ours, value
  // balances, fee is sane). Same protection the ordinary signing path applies.
  try {
    pczt_validate(NETWORK, pczt, ufvkActive);
  } catch (e) {
    throw new Error(
      `This migration failed safety validation and will not be signed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }

  // Describe the SAME PCZT under both keys; the deterministic walk lines up outputs by
  // index: `active` flags change to the signer, `v2` flags payments to the portable account.
  let active: PcztSummary;
  let v2: PcztSummary;
  try {
    active = pczt_describe(NETWORK, pczt, ufvkActive) as PcztSummary;
    v2 = pczt_describe(NETWORK, pczt, ufvkV2) as PcztSummary;
  } catch (e) {
    throw new Error(
      `Unable to read the migration transaction: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  // Enforce the destination: every output must be a shielded payment to the Snap-derived
  // portable (v2) address, with no change and no transparent output; anything else is a
  // swapped or unmonitored destination.
  const { sweptToPortable, destinationPools } = assessMigrationSweep(
    active.outputs,
    v2.outputs,
    v2Receivers,
  );

  const content = buildSweepContent({
    active,
    origin,
    pcztHexTring,
    heading,
    v2Address,
    destinationPools,
    sweptToPortable,
  });

  const approved = await snap.request({
    method: 'snap_dialog',
    params: { type: 'confirmation', content },
  });

  if (!approved) {
    throw new Error('User rejected');
  }

  const pcztSigned = await pczt_sign(NETWORK, pczt, uskActive, seedFp);
  return Buffer.from(pcztSigned.serialize()).toString('hex');
}

/**
 * Sign the one-time v1 → v2 migration sweep. Signs with the active version, which is still v1
 * while the switch is pending.
 */
export async function signMigration(
  { pcztHexTring }: SignMigrationParams,
  origin: string,
): Promise<string> {
  const activeVersion = await getActiveDerivationVersion();
  const signed = await signSweepToPortable(
    pcztHexTring,
    origin,
    activeVersion,
    'Move funds to your portable Zcash account',
  );
  // The sweep is approved and signed: compute the canonical txid from the signed PCZT (independent of
  // the still-pending proof) and arm the marker with it, so the dApp may record only THIS exact
  // transaction's txid. Legacy recovery goes through signSweepToPortable directly and never arms.
  const signedPczt = Pczt.from_bytes(
    new Uint8Array(Buffer.from(signed, 'hex')),
  );
  const expectedTxid = pczt_txid(signedPczt);
  await armMigrationSweep(expectedTxid);
  return signed;
}
