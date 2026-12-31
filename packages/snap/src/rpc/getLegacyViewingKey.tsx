import { Bold, Box, Divider, Heading, Text } from '@metamask/snaps-sdk/jsx';
import {
  SeedFingerprint,
  UnifiedSpendingKey,
} from '@zcashcommunitygrants/webzjs-keys';

import { NETWORK } from '../config';
import {
  getSeed,
  getActiveDerivationVersion,
  LEGACY_DERIVATION_VERSION,
  PORTABLE_DERIVATION_VERSION,
} from '../utils/getSeed';

type Network = 'main' | 'test';

export type LegacyViewingKey = {
  viewingKey: string;
  seedFingerprint: string;
};

/**
 * Reveal the legacy (v1) viewing key + fingerprint so the web wallet can watch the old account for
 * funds that arrived after the portable switch. View-only: it cannot move funds. Only available
 * once migrated — before the switch the active viewing key already is v1.
 */
export async function getLegacyViewingKey(
  origin: string,
): Promise<LegacyViewingKey> {
  if ((await getActiveDerivationVersion()) !== PORTABLE_DERIVATION_VERSION) {
    throw new Error(
      'The legacy viewing key is only available after migrating to the portable account.',
    );
  }

  const network: Network = NETWORK;
  const accountIndex = 0;

  const seed = await getSeed(LEGACY_DERIVATION_VERSION);
  const spendingKey = new UnifiedSpendingKey(network, seed, accountIndex);
  const viewingKey = spendingKey.to_unified_full_viewing_key().encode(network);

  const seedFingerprint = Array.from(new SeedFingerprint(seed).to_bytes())
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const dialogApproved = await snap.request({
    method: 'snap_dialog',
    params: {
      type: 'confirmation',
      content: (
        <Box>
          <Heading>Check your legacy account for funds</Heading>
          <Divider />
          <Text>
            {origin} wants to watch your old (pre-migration) Zcash account so it
            can find and recover any funds sent there after you switched to your
            portable account.
          </Text>
          <Text>
            This shares the legacy <Bold>viewing</Bold> key only — a read-only
            window into that account. It cannot move your money.
          </Text>
        </Box>
      ),
    },
  });

  if (!dialogApproved) {
    throw new Error('User rejected the legacy viewing key request');
  }

  return { viewingKey, seedFingerprint };
}
