import {
  SeedFingerprint,
  UnifiedSpendingKey,
  pczt_describe,
  pczt_validate,
  pczt_sign,
  Pczt,
} from '@zcashcommunitygrants/webzjs-keys';

import { NETWORK } from '../config';
import {
  getSeed,
  getActiveDerivationVersion,
  LEGACY_DERIVATION_VERSION,
  PORTABLE_DERIVATION_VERSION,
} from '../utils/getSeed';

import { buildLegacyShieldContent } from './signDialogContent';

export type SignLegacyShieldParams = {
  pcztHexTring: string;
};

type PcztOutputSummary = {
  pool: string;
  value: number | bigint;
  is_change: boolean;
  is_ours: boolean;
  memo?: string | null;
};

type PcztSummary = {
  outputs: PcztOutputSummary[];
  fee: number | bigint;
  expiry_height: number;
  total_in: number | bigint;
  sapling_in: number | bigint;
  orchard_in: number | bigint;
  ironwood_in: number | bigint;
  transparent_in: number | bigint;
};

/**
 * Sign a shield of the legacy (v1) account's transparent funds into its own shielded pool. Pins the
 * signer to v1 and refuses unless every output stays within our own wallet (a self-shield) — the
 * first step of recovering transparent legacy funds, which must be shielded before they can be
 * swept to the portable (v2) account.
 */
export async function signLegacyShield(
  { pcztHexTring }: SignLegacyShieldParams,
  origin: string,
): Promise<string> {
  // Only meaningful once migrated: before the switch the active key already is v1.
  if ((await getActiveDerivationVersion()) !== PORTABLE_DERIVATION_VERSION) {
    throw new Error(
      'Legacy recovery is only available after migrating to the portable account.',
    );
  }

  // Odd-length hex would be silently truncated by Buffer.from.
  if (!/^[0-9a-fA-F]+$/.test(pcztHexTring) || pcztHexTring.length % 2 !== 0) {
    throw new Error('pcztHexTring must be valid, even-length hex');
  }
  const pczt = Pczt.from_bytes(
    new Uint8Array(Buffer.from(pcztHexTring, 'hex')),
  );

  // Signing key = the legacy (v1) account that owns the spent transparent coins.
  const seed = await getSeed(LEGACY_DERIVATION_VERSION);
  const usk = new UnifiedSpendingKey(NETWORK, seed, 0);
  const ufvk = usk.to_unified_full_viewing_key();
  const seedFp = new SeedFingerprint(seed);

  // --- Layer B: hard gate under the signing key (spends are ours, value balances, fee is sane).
  try {
    pczt_validate(NETWORK, pczt, ufvk);
  } catch (e) {
    throw new Error(
      `This shield failed safety validation and will not be signed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }

  let summary: PcztSummary;
  try {
    summary = pczt_describe(NETWORK, pczt, ufvk) as PcztSummary;
  } catch (e) {
    throw new Error(
      `Unable to read the shield transaction: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }

  // Enforce a transparent self-shield so the dialog cannot misdescribe the transaction: inputs must
  // be transparent only, and every output must stay within our own wallet and land in a shielded
  // pool. A shielded-input self-send, or any transparent/foreign output, would otherwise pass an
  // ownership-only check while the dialog claims "transparent shielding".
  const transparentIn = BigInt(summary.transparent_in);
  const shieldedIn = BigInt(summary.total_in) - transparentIn;
  const allOurs =
    summary.outputs.length > 0 && summary.outputs.every((o) => o.is_ours);
  const allOutputsShielded = summary.outputs.every(
    (o) => o.pool !== 'transparent',
  );
  const shieldedZats = summary.outputs
    .filter((o) => o.pool !== 'transparent')
    .reduce((acc, o) => acc + BigInt(o.value), 0n);
  if (
    transparentIn === 0n ||
    shieldedIn !== 0n ||
    !allOurs ||
    !allOutputsShielded ||
    shieldedZats === 0n
  ) {
    throw new Error(
      'This transaction is not a shield of your own transparent legacy funds and will not be signed.',
    );
  }

  const content = buildLegacyShieldContent(summary, origin, pcztHexTring);

  const approved = await snap.request({
    method: 'snap_dialog',
    params: { type: 'confirmation', content },
  });

  if (!approved) {
    throw new Error('User rejected');
  }

  const pcztSigned = await pczt_sign(NETWORK, pczt, usk, seedFp);
  return Buffer.from(pcztSigned.serialize()).toString('hex');
}
