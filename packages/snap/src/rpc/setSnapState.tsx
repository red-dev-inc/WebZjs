import type { Json } from '@metamask/snaps-sdk';
import { Box, Bold, Divider, Heading, Text } from '@metamask/snaps-sdk/jsx';
import type { SnapState } from 'src/types';

import { mutateSnapState } from '../utils/snapStateLock';

import { getSnapState } from './getSnapState';

// A sync-start height must be a plain non-negative block number. The cap only rejects absurd values
// (Zcash is ~2.8M blocks); the web wallet separately floors the value it scans from to NU5.
const MAX_PLAUSIBLE_HEIGHT = 20_000_000;

/**
 * Update Snap state on behalf of the dApp.
 *
 * Migration-critical fields are NOT writable through this general path — whatever the caller sends
 * for them is discarded and the stored value preserved:
 *  - `derivationVersion`: the one-way v1 → v2 switch gate; changes only via completeMigration.
 *  - `pendingMigrationTxid` / `migrationSweepApproved`: the in-flight-sweep marker; changes only via
 *    the dedicated setPendingMigration op, which binds it to a sweep the user approved.
 * This keeps the migration trust boundary in the Snap, not the dApp. The sync-start height is
 * validated, and moving it FORWARD from the trusted baseline (which skips earlier blocks) needs
 * explicit consent — including the first move up from an unset/zero baseline. Runs under the shared
 * state lock, which also re-verifies the move so a concurrent write can't slip past the approval.
 */
export async function setSnapState(
  newSnapState: SnapState,
  origin: string,
): Promise<Json> {
  // Trusted baseline: unset/empty/non-numeric counts as 0 (scan from the earliest point), the safest
  // floor — so a later positive value is treated as a forward move, not a silent first write.
  const baselineOf = (s: unknown): number => {
    const v = Number(
      (s as { webWalletSyncStartBlock?: string } | null)
        ?.webWalletSyncStartBlock,
    );
    return Number.isSafeInteger(v) && v > 0 ? v : 0;
  };

  // Empty string = "unset" (a legitimate value the web wallet writes, a lowering to the floor);
  // otherwise require a plain non-negative block height, so a rogue value can't stall a later scan.
  const height = newSnapState.webWalletSyncStartBlock;
  let requested: number | null = null;
  if (height !== '') {
    const n = Number(height);
    if (
      !/^\d+$/.test(height) ||
      !Number.isSafeInteger(n) ||
      n > MAX_PLAUSIBLE_HEIGHT
    ) {
      throw new Error(
        'webWalletSyncStartBlock must be a plausible block height',
      );
    }
    requested = n;
  }

  // Moving the scan start forward skips the blocks in between, which could hide funds or miss
  // transactions. Prompt off a pre-read when the move is forward; lowering or leaving it (a safe,
  // more thorough rescan) proceeds silently.
  let approvedForward = false;
  if (requested !== null) {
    const prev = baselineOf(await getSnapState());
    if (requested > prev) {
      const approved = await snap.request({
        method: 'snap_dialog',
        params: {
          type: 'confirmation',
          content: (
            <Box>
              <Heading>Skip ahead in your Zcash scan?</Heading>
              <Divider />
              {prev > 0 ? (
                <Text>
                  <Bold>{origin}</Bold> wants to move your wallet&apos;s scan
                  start from block <Bold>{String(prev)}</Bold> to{' '}
                  <Bold>{String(requested)}</Bold>.
                </Text>
              ) : (
                <Text>
                  <Bold>{origin}</Bold> wants to set your wallet&apos;s scan
                  start to block <Bold>{String(requested)}</Bold>.
                </Text>
              )}
              <Text>
                Blocks before the new start will not be scanned, so funds or
                transactions in that range may stop appearing. Only approve if
                you changed your wallet&apos;s birthday on purpose.
              </Text>
            </Box>
          ),
        },
      });
      if (!approved) {
        throw new Error('User rejected the sync-start change');
      }
      approvedForward = true;
    }
  }

  const state = await mutateSnapState((existing) => {
    // Re-verify under the lock: a forward move from the baseline now in state only commits if it was
    // approved above, closing the gap between the pre-read/consent and this write.
    if (
      requested !== null &&
      requested > baselineOf(existing) &&
      !approvedForward
    ) {
      throw new Error('User rejected the sync-start change');
    }
    const preserved: SnapState = { ...newSnapState };
    delete preserved.derivationVersion;
    delete preserved.pendingMigrationTxid;
    delete preserved.migrationSweepApproved;
    delete preserved.migratedFromFingerprint;
    if (typeof existing.derivationVersion === 'number') {
      preserved.derivationVersion = existing.derivationVersion;
    }
    if (typeof existing.pendingMigrationTxid === 'string') {
      preserved.pendingMigrationTxid = existing.pendingMigrationTxid;
    }
    if (typeof existing.migrationSweepApproved === 'string') {
      preserved.migrationSweepApproved = existing.migrationSweepApproved;
    }
    // Set only by completeMigration; the general state path must never forge or clear it.
    if (typeof existing.migratedFromFingerprint === 'string') {
      preserved.migratedFromFingerprint = existing.migratedFromFingerprint;
    }
    return preserved as Record<string, unknown>;
  });

  // Redact the legacy seed fingerprint from the write response: it is a per-seed identifier gated
  // elsewhere behind consent, so (as in the getSnapStete read) the general state path must not hand
  // it back to the origin on a routine write. The stored value is preserved above regardless.
  const { migratedFromFingerprint: _redacted, ...rest } = state as SnapState;
  return rest as unknown as Json;
}
