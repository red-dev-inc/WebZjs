import { Box, Divider, Heading, Text } from '@metamask/snaps-sdk/jsx';
import { SeedFingerprint } from '@zcashcommunitygrants/webzjs-keys';

import { getSeed, getActiveDerivationVersion } from '../utils/getSeed';

/**
 * Return this account's seed fingerprint — a non-reversible per-seed identifier used to label the
 * account. The web wallet normally gets it from `getViewingKey` under that single consent; this
 * standalone path is gated too, so the identifier is never handed out silently.
 */
export async function getSeedFingerprint(origin: string): Promise<string> {
  const seed = await getSeed(await getActiveDerivationVersion());

  const seedFingerprintHexString = Array.from(
    new SeedFingerprint(seed).to_bytes(),
  )
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const dialogApproved = await snap.request({
    method: 'snap_dialog',
    params: {
      type: 'confirmation',
      content: (
        <Box>
          <Heading>Share account identifier with {origin}</Heading>
          <Divider />
          <Text>
            {origin} is requesting a non-reversible identifier for this account
            (its seed fingerprint). It is used only to label the account and
            cannot move funds or reveal your recovery phrase.
          </Text>
        </Box>
      ),
    },
  });

  if (!dialogApproved) {
    throw new Error('User rejected the account identifier request');
  }

  return seedFingerprintHexString;
}
