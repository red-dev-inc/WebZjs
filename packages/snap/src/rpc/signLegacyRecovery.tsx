import {
  getActiveDerivationVersion,
  LEGACY_DERIVATION_VERSION,
  PORTABLE_DERIVATION_VERSION,
} from '../utils/getSeed';

import { signSweepToPortable } from './signMigration';

export type SignLegacyRecoveryParams = {
  pcztHexTring: string;
};

/**
 * Sign a post-switch sweep of leftover v1 (legacy) funds into the portable (v2) account. Pins the
 * signer to v1 regardless of the active version; destination is re-derived and enforced as v2.
 */
export async function signLegacyRecovery(
  { pcztHexTring }: SignLegacyRecoveryParams,
  origin: string,
): Promise<string> {
  // Only meaningful once migrated: before the switch the active key already is v1.
  if ((await getActiveDerivationVersion()) !== PORTABLE_DERIVATION_VERSION) {
    throw new Error(
      'Legacy recovery is only available after migrating to the portable account.',
    );
  }
  return signSweepToPortable(
    pcztHexTring,
    origin,
    LEGACY_DERIVATION_VERSION,
    'Recover legacy funds to your portable account',
  );
}
