import { Box, Copyable, Divider, Heading, Text } from '@metamask/snaps-sdk/jsx';
import {
  SeedFingerprint,
  UnifiedSpendingKey,
} from '@zcashcommunitygrants/webzjs-keys';

import { NETWORK } from '../config';
import { getSeed, getActiveDerivationVersion } from '../utils/getSeed';

type Network = 'main' | 'test';

export type ViewingKeyResult = {
  viewingKey: string;
  /** Non-reversible per-seed identifier (hex) used to label this account; cannot move funds. */
  seedFingerprint: string;
};

export async function getViewingKey(origin: string): Promise<ViewingKeyResult> {
  // Hardcoded, not caller-supplied: request.params must not choose network/account.
  const network: Network = NETWORK;
  const accountIndex = 0;

  // Retrieve the seed for this account's active derivation version
  const seed = await getSeed(await getActiveDerivationVersion());

  // Generate the UnifiedSpendingKey and obtain the Viewing Key
  const spendingKey = new UnifiedSpendingKey(network, seed, accountIndex);
  const viewingKey = spendingKey.to_unified_full_viewing_key().encode(network);

  // The account's seed fingerprint is disclosed under this same consent — it is part of the
  // watch-only credentials the web wallet needs, and a separate ungated call would leak it.
  const seedFingerprint = Array.from(new SeedFingerprint(seed).to_bytes())
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const dialogApproved = await snap.request({
    method: 'snap_dialog',
    params: {
      type: 'confirmation',
      content: (
        <Box>
          <Heading>Reveal Viewing Key to the {origin}</Heading>
          <Divider />
          <Text>
            Web wallet {origin} needs access to the Viewing Key, approve this
            dialog to give permission. The Web Wallet account is serialized and
            stored only locally in your browser.
          </Text>
          <Text>
            Approving gives {origin} your Zcash viewing key, a permanent window
            into this wallet. It cannot move your money, but whoever holds it
            can see everything this wallet receives and sends, forever. Do not
            approve unless you trust this site with this wallet's full financial
            history.
          </Text>
          <Text>
            This also shares a non-reversible identifier for this account (its
            seed fingerprint), used to label the account. It cannot move funds
            or reveal your recovery phrase.
          </Text>
          <Divider />
          <Copyable value={viewingKey} />
        </Box>
      ),
    },
  });

  // Surface the real outcome instead of masking a rejection as a generation failure.
  if (!dialogApproved) {
    throw new Error('User rejected the viewing key request');
  }

  return { viewingKey, seedFingerprint };
}
