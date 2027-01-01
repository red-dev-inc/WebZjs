import { describe, it, expect, beforeAll } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';

// Boundary tests driving the real onRpcRequest router through a simulated snap: malformed
// or hostile input must become an error for the caller, never a signature.

type SnapError = { message?: string; code?: number };

/** Minimal shape of a confirmation dialog interface: approve or reject it. */
type ConfirmationUi = { ok: () => Promise<void>; cancel: () => Promise<void> };

/** The v1 (legacy) seed fingerprint the simulated snaps-jest environment derives from its default
 * recovery phrase. Deterministic, so it can probe migrationRole after a switch. */
const LEGACY_FINGERPRINT =
  '689e3b40c79607488dbf811c0ba901dd3e976ca0917a939f919c58ed62f7829b';

/** Extract the error from a snaps-jest response, or undefined if it succeeded. */
function errorOf(response: unknown): SnapError | undefined {
  const inner = (response as { response?: Record<string, unknown> }).response;
  if (inner && 'error' in inner) {
    return inner.error as SnapError;
  }
  return undefined;
}

/** Extract the success result from a snaps-jest response, or undefined. */
function resultOf(response: unknown): unknown {
  const inner = (response as { response?: Record<string, unknown> }).response;
  return inner && 'result' in inner ? inner.result : undefined;
}

describe('Snap RPC boundary handling', () => {
  let snap: Awaited<ReturnType<typeof installSnap>>;

  beforeAll(async () => {
    snap = await installSnap();
  }, 120000);

  it('rejects an unknown method', async () => {
    const response = await snap.request({
      method: 'definitelyNotAMethod',
      params: {},
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/method not found/i);
  });

  it('no longer offers setBirthdayBlock, which saved a site-supplied scan height', async () => {
    const response = await snap.request({
      method: 'setBirthdayBlock',
      params: { latestBlock: 19_000_000 },
    });
    expect(errorOf(response)?.message).toMatch(/method not found/i);
  });

  it('rejects signPczt when required params are missing', async () => {
    const response = await snap.request({ method: 'signPczt', params: {} });
    expect(errorOf(response)).toBeDefined();
  });

  it('rejects signPczt when the PCZT hex is malformed', async () => {
    const response = await snap.request({
      method: 'signPczt',
      params: {
        pcztHexTring: 'not-hex',
        signDetails: { recipient: 'u1example', amount: '0.0001' },
      },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/hex/i);
  });

  it('rejects odd-length PCZT hex (would otherwise be silently truncated)', async () => {
    const response = await snap.request({
      method: 'signPczt',
      params: {
        pcztHexTring: 'abc',
        signDetails: { recipient: 'u1example', amount: '0.0001' },
      },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/hex/i);
  });

  it('turns valid hex that is not a PCZT into an error, not a signature', async () => {
    const response = await snap.request({
      method: 'signPczt',
      params: {
        pcztHexTring: 'deadbeef',
        signDetails: { recipient: 'u1example', amount: '0.0001' },
      },
    });
    // The request must fail; it must never return a signed PCZT for garbage input.
    expect(errorOf(response)).toBeDefined();
  });

  it('rejects signMigration when required params are missing', async () => {
    const response = await snap.request({
      method: 'signMigration',
      params: {},
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('rejects signMigration when the PCZT hex is not a PCZT', async () => {
    const response = await snap.request({
      method: 'signMigration',
      params: { pcztHexTring: 'deadbeef' },
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('refuses the legacy viewing key before migration (active key is already v1)', async () => {
    const response = await snap.request({ method: 'getLegacyViewingKey' });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/after migrating/i);
  });

  it('refuses signLegacyRecovery before migration', async () => {
    const response = await snap.request({
      method: 'signLegacyRecovery',
      params: { pcztHexTring: 'deadbeef' },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/after migrating/i);
  });

  it('rejects signLegacyRecovery when required params are missing', async () => {
    const response = await snap.request({
      method: 'signLegacyRecovery',
      params: {},
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('refuses signLegacyShield before migration', async () => {
    const response = await snap.request({
      method: 'signLegacyShield',
      params: { pcztHexTring: 'deadbeef' },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/after migrating/i);
  });

  it('rejects signLegacyShield when required params are missing', async () => {
    const response = await snap.request({
      method: 'signLegacyShield',
      params: {},
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('rejects setPendingMigration when the txid is not a 64-hex string', async () => {
    const response = await snap.request({
      method: 'setPendingMigration',
      params: { txid: 'not-a-txid' },
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('refuses a pending-migration marker with no approved sweep', async () => {
    // A well-formed txid, but no signMigration has armed the marker in this fresh state, so it
    // cannot match any approved-and-signed sweep.
    const response = await snap.request({
      method: 'setPendingMigration',
      params: { txid: 'a'.repeat(64) },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/does not match the migration sweep/i);
  });

  it('allows clearing the pending-migration marker (null) without an approved sweep', async () => {
    const response = await snap.request({
      method: 'setPendingMigration',
      params: { txid: null },
    });
    expect(errorOf(response)).toBeUndefined();
  });

  it('rejects completeMigration without an expected txid', async () => {
    const response = await snap.request({
      method: 'completeMigration',
      params: {},
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('refuses completeMigration when the recorded sweep does not match the expected txid', async () => {
    // A well-formed expected txid, but no sweep is recorded in this fresh state, so the stored
    // marker (empty) cannot equal it.
    const response = await snap.request({
      method: 'completeMigration',
      params: { expectedTxid: 'a'.repeat(64) },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/does not match the one being completed/i);
  });

  it('rejects setSnapStete with a non-numeric sync-start height', async () => {
    const response = await snap.request({
      method: 'setSnapStete',
      params: {
        webWalletSyncStartBlock: 'not-a-number',
        lastKnownBalance: null,
        hasPendingTx: null,
      },
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('requires consent to move the sync-start height forward (reject on cancel)', async () => {
    // Baseline is unset here (no prior successful write), so a positive value is a forward move.
    const pending = snap.request({
      method: 'setSnapStete',
      params: {
        webWalletSyncStartBlock: '2000000',
        lastKnownBalance: null,
        hasPendingTx: null,
      },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.cancel();
    const err = errorOf(await pending);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/sync-start/i);
  });

  it('writes the forward sync-start height once the user approves', async () => {
    const pending = snap.request({
      method: 'setSnapStete',
      params: {
        webWalletSyncStartBlock: '2000000',
        lastKnownBalance: null,
        hasPendingTx: null,
      },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.ok();
    expect(errorOf(await pending)).toBeUndefined();
  });

  it('accepts a full-state echo that includes the protected migratedFromFingerprint', async () => {
    // A client echoing the whole state back (incl. the migration fields) must validate: the strict
    // validator previously rejected migratedFromFingerprint with "Expected a value of type never",
    // which blocked post-migration writes and recovery. '0' sync-start is not a forward move (no
    // consent dialog); the protected field is accepted by the schema and discarded by setSnapState.
    const response = await snap.request({
      method: 'setSnapStete',
      params: {
        webWalletSyncStartBlock: '0',
        lastKnownBalance: null,
        hasPendingTx: null,
        derivationVersion: 2,
        migratedFromFingerprint: 'ab'.repeat(16),
      },
    });
    expect(errorOf(response)).toBeUndefined();
  });

  it('never returns the legacy fingerprint in the setSnapStete write response', async () => {
    // The write response must not disclose the per-seed legacy identifier to the origin without the
    // dedicated consent dialog — it is redacted from the response exactly as from the getSnapStete read.
    const response = await snap.request({
      method: 'setSnapStete',
      params: {
        webWalletSyncStartBlock: '0',
        lastKnownBalance: null,
        hasPendingTx: null,
        migratedFromFingerprint: 'cd'.repeat(16),
      },
    });
    expect(errorOf(response)).toBeUndefined();
    const result = resultOf(response) as Record<string, unknown> | null;
    if (result) {
      expect(result).not.toHaveProperty('migratedFromFingerprint');
    }
  });

  it('rejects migrationRole without a fingerprint param', async () => {
    const response = await snap.request({
      method: 'migrationRole',
      params: {},
    });
    expect(errorOf(response)).toBeDefined();
  });

  it('classifies an unrelated fingerprint as none when no switch is recorded', async () => {
    // A fresh install has no completed switch, so any fingerprint classifies as 'none' (consent-free).
    const response = await snap.request({
      method: 'migrationRole',
      params: { fingerprint: 'ef'.repeat(16) },
    });
    expect(errorOf(response)).toBeUndefined();
    expect(resultOf(response)).toBe('none');
  });

  // commitEmptySwitch tests mutate shared state to v2, so they run last.

  it('returns false (no switch) when the empty-switch dialog is cancelled', async () => {
    const pending = snap.request({ method: 'commitEmptySwitch' });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.cancel();
    const response = await pending;
    expect(errorOf(response)).toBeUndefined();
    expect(resultOf(response)).toBe(false);
  });

  it('names the dust left behind, and cancelling leaves the wallet on v1', async () => {
    const pending = snap.request({
      method: 'commitEmptySwitch',
      params: { residualZats: 19_999 },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    expect(JSON.stringify(ui)).toContain('0.00019999');
    await ui.cancel();
    expect(resultOf(await pending)).toBe(false);
    const role = await snap.request({
      method: 'migrationRole',
      params: { fingerprint: 'ef'.repeat(16) },
    });
    expect(resultOf(role)).toBe('none');
  });

  it.each([-1, 1.5, '5', 2_100_000_000_000_001])(
    'rejects a malformed residual amount (%s)',
    async (residualZats) => {
      const response = await snap.request({
        method: 'commitEmptySwitch',
        params: { residualZats },
      });
      expect(errorOf(response)).toBeDefined();
    },
  );

  it('switches an empty account straight to v2 when approved (no sweep)', async () => {
    const pending = snap.request({ method: 'commitEmptySwitch' });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.ok();
    const response = await pending;
    expect(errorOf(response)).toBeUndefined();
    expect(resultOf(response)).toBe(true);
    // The switch is now recorded: the active fingerprint classifies as this account's portable identity.
    const role = await snap.request({
      method: 'migrationRole',
      params: { fingerprint: 'ef'.repeat(16) },
    });
    // An unrelated fingerprint is no longer 'none' now that a switch exists.
    expect(resultOf(role)).toBe('unrelated');
  });

  it('refuses a second empty-switch once already on v2', async () => {
    const response = await snap.request({ method: 'commitEmptySwitch' });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/already uses the portable account/i);
  });

  it('redacts the legacy fingerprint from the getSnapStete read after switching', async () => {
    // The empty switch above stored migratedFromFingerprint in state. The read must not disclose
    // that per-seed legacy identifier to the origin without the dedicated consent dialog, even
    // though storage still holds it (so recovery can use it behind consent).
    const response = await snap.request({ method: 'getSnapStete' });
    expect(errorOf(response)).toBeUndefined();
    const result = resultOf(response) as Record<string, unknown> | null;
    expect(result).not.toBeNull();
    expect(result).toHaveProperty('derivationVersion', 2);
    expect(result).not.toHaveProperty('migratedFromFingerprint');
    // ...and storage still holds it: the legacy fingerprint classifies as this account's legacy
    // origin via the gated migrationRole op, proving the redacted read did not drop it.
    const role = await snap.request({
      method: 'migrationRole',
      params: { fingerprint: LEGACY_FINGERPRINT },
    });
    expect(resultOf(role)).toBe('legacy');
  });

  it('preserves the stored legacy fingerprint across a post-switch state write', async () => {
    // A client echoing the general state back after the switch must not be able to clear or change
    // the stored migratedFromFingerprint: setSnapStete discards the migration fields and keeps the
    // stored ones. The legacy fingerprint must still classify as 'legacy' afterwards.
    const pending = snap.request({
      method: 'setSnapStete',
      params: {
        webWalletSyncStartBlock: '2100000',
        lastKnownBalance: null,
        hasPendingTx: null,
        migratedFromFingerprint: null,
      },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.ok();
    expect(errorOf(await pending)).toBeUndefined();
    const role = await snap.request({
      method: 'migrationRole',
      params: { fingerprint: LEGACY_FINGERPRINT },
    });
    expect(resultOf(role)).toBe('legacy');
  });
});
