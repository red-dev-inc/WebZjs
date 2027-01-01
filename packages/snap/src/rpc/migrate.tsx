import { Box, Bold, Divider, Heading, Text } from '@metamask/snaps-sdk/jsx';
import {
  SeedFingerprint,
  UnifiedSpendingKey,
} from '@zcashcommunitygrants/webzjs-keys';

import { NETWORK } from '../config';
import {
  getSeed,
  LEGACY_DERIVATION_VERSION,
  PORTABLE_DERIVATION_VERSION,
  type DerivationVersion,
} from '../utils/getSeed';
import { zatsToZec } from '../utils/pcztDisplay';
import { mutateSnapState } from '../utils/snapStateLock';

import { getSnapState } from './getSnapState';

type Network = 'main' | 'test';

/**
 * Default unified (shielded) address of the portable (v2) account — the destination
 * for a v1 → v2 migration sweep. Not secret, but it is a stable identifier for this
 * MetaMask user, so (like every other identity-revealing RPC here) it is gated by a
 * user confirmation that names the requesting origin.
 */
export async function getPortableAddress(origin: string): Promise<string> {
  // Hardcoded, not caller-supplied: request.params must not choose network/account.
  const network: Network = NETWORK;
  const accountIndex = 0;
  const approved = await snap.request({
    method: 'snap_dialog',
    params: {
      type: 'confirmation',
      content: (
        <Box>
          <Heading>Share your portable Zcash address?</Heading>
          <Divider />
          <Text>
            <Bold>{origin}</Bold> is requesting the receiving address of your
            portable Zcash account. This is where your funds move during
            migration. It is not secret, but only approve if you trust this
            site.
          </Text>
        </Box>
      ),
    },
  });

  if (!approved) {
    throw new Error('User rejected');
  }

  const seed = await getSeed(PORTABLE_DERIVATION_VERSION);
  const spendingKey = new UnifiedSpendingKey(network, seed, accountIndex);
  return spendingKey.to_unified_full_viewing_key().get_unified_address(network);
}

/**
 * Stamp `derivationVersion: 2` into Snap state to commit the portable switch. Gated by a
 * confirmation; call only AFTER the sweep is broadcast, else v2 shows empty while funds sit in v1.
 * Requires a recorded migration sweep (`pendingMigrationTxid`), so a rogue origin cannot flip the
 * one-way switch to the portable account with no funds moved.
 */
export async function completeMigration(
  origin: string,
  expectedTxid: string,
): Promise<boolean> {
  if (!isTxid(expectedTxid)) {
    throw new Error(
      'completeMigration requires the expected 64-character hex txid',
    );
  }
  const state = (await getSnapState()) as {
    pendingMigrationTxid?: unknown;
  } | null;
  // The marker must be exactly the sweep the caller waited on and mined — not merely some valid txid.
  // Checked here as a fast fail and again under the lock, so a marker changed between the two reads
  // (a concurrent setPendingMigration) cannot slip a different transaction past consent.
  if (String(state?.pendingMigrationTxid ?? '') !== expectedTxid) {
    throw new Error(
      'The recorded migration sweep does not match the one being completed; migrate before switching.',
    );
  }

  const confirmed = await snap.request({
    method: 'snap_dialog',
    params: {
      type: 'confirmation',
      content: (
        <Box>
          <Heading>Switch to your portable Zcash account?</Heading>
          <Divider />
          <Text>
            Requested by <Bold>{origin}</Bold>.
          </Text>
          <Text>
            Confirm only after your funds have finished moving to the portable
            account. From now on this wallet will use the portable account,
            whose recovery phrase you can export.
          </Text>
          <Text>
            Your previous (legacy) addresses can still receive funds. Anything
            sent to them after the switch stays in the legacy account and must
            be recovered separately.
          </Text>
          <Text>
            <Bold>
              Do not confirm if the migration transaction has not been sent.
            </Bold>
          </Text>
        </Box>
      ),
    },
  });

  if (!confirmed) {
    return false;
  }

  // The legacy (v1) seed fingerprint this account is migrating FROM. Recorded in state so the dApp can
  // later confirm that a browser wallet still on this fingerprint is genuinely this account's legacy
  // side before auto-rebuilding it onto v2 (an unrelated wallet has a different fingerprint). Non-secret.
  const migratedFromFingerprint = await seedFingerprintHex(
    LEGACY_DERIVATION_VERSION,
  );

  // Under the shared state lock so a concurrent setSnapState cannot read the
  // pre-switch state and later overwrite this derivationVersion back to the legacy value. Re-check
  // the marker here (the pre-dialog read is only a fast fail): the switch commits only if a recorded
  // sweep is still present under the lock, closing the gap between consent and the write. Also clears
  // the in-flight-sweep marker + approval: the migration is complete, nothing to resume.
  await mutateSnapState((existing) => {
    if (String(existing.pendingMigrationTxid ?? '') !== expectedTxid) {
      throw new Error(
        'The recorded migration sweep does not match the one being completed; migrate before switching.',
      );
    }
    return {
      ...existing,
      derivationVersion: PORTABLE_DERIVATION_VERSION,
      pendingMigrationTxid: null,
      migrationSweepApproved: null,
      migratedFromFingerprint,
    };
  });

  return true;
}

/**
 * Flip to the portable (v2) account WITHOUT a sweep, for a legacy account that is empty or holds only
 * dust that cannot pay the fee to move it (`residualZats`, as reported by the dApp).
 * No transaction moves money, so (unlike completeMigration) there is no sweep txid to bind to — the
 * confirmation dialog is the guard: it states plainly that nothing is moved and that any funds left in
 * the legacy account are hidden until recovered, so a funded user does not confirm. Refuses if already
 * on v2, or if a sweep is in flight (that switch must be finished, not bypassed).
 */
export async function commitEmptySwitch(
  origin: string,
  residualZats: number,
): Promise<boolean> {
  const state = (await getSnapState()) as {
    derivationVersion?: number;
    pendingMigrationTxid?: unknown;
  } | null;
  if (state?.derivationVersion === PORTABLE_DERIVATION_VERSION) {
    throw new Error('This wallet already uses the portable account.');
  }
  if (state?.pendingMigrationTxid) {
    throw new Error(
      'A migration sweep is in progress; finish that switch instead of an empty switch.',
    );
  }

  const confirmed = await snap.request({
    method: 'snap_dialog',
    params: {
      type: 'confirmation',
      content: (
        <Box>
          <Heading>Switch to your portable Zcash account?</Heading>
          <Divider />
          <Text>
            Requested by <Bold>{origin}</Bold>.
          </Text>
          <Text>
            This moves this wallet to the portable account, whose recovery
            phrase you can export. <Bold>No funds are moved.</Bold>
          </Text>
          {residualZats > 0 ? (
            <Text>
              {origin} reports that your current (legacy) account holds{' '}
              <Bold>{zatsToZec(residualZats)} ZEC</Bold>, too little to pay the
              network fee to move it. It will stay there.
            </Text>
          ) : null}
          <Text>
            {residualZats > 0
              ? 'Only confirm if that amount matches the balance you expect.'
              : 'Only confirm if your current (legacy) account is empty.'}{' '}
            Anything it holds or later receives stays in the legacy account,
            hidden until you recover it separately.
          </Text>
        </Box>
      ),
    },
  });

  if (!confirmed) {
    return false;
  }

  // The legacy fingerprint this account switches FROM, recorded so the dApp can later classify this
  // browser wallet's legacy side (migrationRole) exactly as the swept path does. Non-secret.
  const migratedFromFingerprint = await seedFingerprintHex(
    LEGACY_DERIVATION_VERSION,
  );

  // Under the lock, re-checking both guards: a concurrent write must not sneak the account to v2 or
  // arm a sweep between the dialog and this write. No sweep exists, so the markers stay cleared.
  await mutateSnapState((existing) => {
    if (existing.derivationVersion === PORTABLE_DERIVATION_VERSION) {
      throw new Error('This wallet already uses the portable account.');
    }
    if (existing.pendingMigrationTxid) {
      throw new Error(
        'A migration sweep is in progress; finish that switch instead of an empty switch.',
      );
    }
    return {
      ...existing,
      derivationVersion: PORTABLE_DERIVATION_VERSION,
      pendingMigrationTxid: null,
      migrationSweepApproved: null,
      migratedFromFingerprint,
    };
  });

  return true;
}

/** Hex seed fingerprint for a derivation version. Non-secret per-seed identifier. */
async function seedFingerprintHex(
  derivationVersion: DerivationVersion,
): Promise<string> {
  const seed = await getSeed(derivationVersion);
  return Array.from(new SeedFingerprint(seed).to_bytes())
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * How a supplied fingerprint relates to this account's completed v1 → v2 switch:
 *  - `legacy`: the recorded origin — a browser still on it is this account's legacy side, owed a rebuild.
 *  - `portable`: this account's current (v2) identity — the switch already completed for it; a leftover
 *    rebuild marker is stale and should be cleared, NOT treated as an unrelated wallet.
 *  - `unrelated`: neither — a different wallet; its markers must not be touched.
 *  - `none`: no completed switch recorded.
 * Consent-free: it reveals only which bucket a value the caller already holds falls into, never a
 * fingerprint. Distinguishing `portable` from `unrelated` is what lets the dApp retire a completed
 * migration's stale markers without a positive match being required for cleanup.
 */
export async function migrationRole(
  fingerprint: string,
): Promise<'legacy' | 'portable' | 'unrelated' | 'none'> {
  const state = (await getSnapState()) as {
    derivationVersion?: number;
    migratedFromFingerprint?: unknown;
  } | null;
  if (
    state?.derivationVersion !== PORTABLE_DERIVATION_VERSION ||
    typeof state?.migratedFromFingerprint !== 'string'
  ) {
    return 'none';
  }
  if (fingerprint === state.migratedFromFingerprint) return 'legacy';
  if (fingerprint === (await seedFingerprintHex(PORTABLE_DERIVATION_VERSION))) {
    return 'portable';
  }
  return 'unrelated';
}

/** True iff `txid` is a 32-byte transaction id in hex (64 hex chars). */
function isTxid(txid: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(txid);
}

/**
 * Record (or clear) the in-flight migration-sweep marker. This is the ONLY way the marker is
 * written: setSnapState cannot touch it. A non-null txid must be a well-formed txid AND exactly
 * match the txid of the sweep the Snap approved (`migrationSweepApproved`, computed from the signed
 * PCZT), so a rogue origin cannot plant a marker pointing at a transaction the user never approved —
 * not merely some txid recorded after approval. The approval is single-use: recording consumes it,
 * so a second id cannot be planted until a new sweep is approved. Recording the same txid again is
 * idempotent. Clearing (null) is always allowed and disarms.
 */
export async function setPendingMigration(
  txid: string | null,
): Promise<boolean> {
  if (txid !== null && !isTxid(txid)) {
    throw new Error('pendingMigrationTxid must be a 64-character hex txid');
  }
  await mutateSnapState((existing) => {
    if (txid === null) {
      return {
        ...existing,
        pendingMigrationTxid: null,
        migrationSweepApproved: null,
      };
    }
    // Idempotent: re-recording the already-stored txid (e.g. a retry) needs no fresh approval.
    if (existing.pendingMigrationTxid === txid) {
      return existing;
    }
    // The marker may only be the exact transaction the Snap approved and signed.
    if (existing.migrationSweepApproved !== txid) {
      throw new Error(
        'This txid does not match the migration sweep that was approved and signed.',
      );
    }
    // Consume the approval so it binds to exactly this one recorded txid.
    return {
      ...existing,
      pendingMigrationTxid: txid,
      migrationSweepApproved: null,
    };
  });
  return true;
}

/**
 * Arm the marker with the expected txid of the sweep the Snap just approved and signed. Binds the
 * subsequent setPendingMigration to exactly this transaction.
 */
export async function armMigrationSweep(expectedTxid: string): Promise<void> {
  if (!isTxid(expectedTxid)) {
    throw new Error('armMigrationSweep requires a 64-character hex txid');
  }
  await mutateSnapState((existing) => ({
    ...existing,
    migrationSweepApproved: expectedTxid,
  }));
}
