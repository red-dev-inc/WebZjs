import { Json } from '@metamask/snaps-sdk';
import { SnapState } from 'src/types';
import { mutateSnapState } from '../utils/snapStateLock';

/**
 * Update Snap state on behalf of the dApp.
 *
 * `derivationVersion` is the consent gate for the one-way v1 → v2 switch and is NOT
 * writable through this path: whatever the caller sends for it is discarded, and the
 * stored value is always preserved. It can only change via completeMigration, which is
 * behind its own user confirmation. This keeps the trust boundary in the Snap, not the dApp.
 * The write runs under the shared state lock so a concurrent completeMigration cannot be
 * clobbered back to the previous derivationVersion.
 */
export async function setSnapState(newSnapState: SnapState): Promise<Json> {
  const state = await mutateSnapState((existing) => {
    const preserved: SnapState = { ...newSnapState };
    delete preserved.derivationVersion;
    if (typeof existing.derivationVersion === 'number') {
      preserved.derivationVersion = existing.derivationVersion as number;
    }
    return preserved as Record<string, unknown>;
  });

  return state as unknown as Json;
}
