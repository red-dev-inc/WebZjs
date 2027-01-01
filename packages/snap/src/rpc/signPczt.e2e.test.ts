import { readFileSync } from 'fs';
import { join } from 'path';

import { describe, it, expect, beforeAll } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';

// End-to-end tests driving the real signPczt RPC with PCZTs generated for the Snap's OWN key
// (the v1 seed the snaps-jest simulator derives from its default recovery phrase, on mainnet).
// Because the key matches, these exercise the full path: validation gate, trusted-display dialog,
// and the approve / cancel outcomes, which garbage PCZTs cannot reach.

type SnapError = { message?: string; code?: number };
type ConfirmationUi = { ok: () => Promise<void>; cancel: () => Promise<void> };

function errorOf(response: unknown): SnapError | undefined {
  const inner = (response as { response?: Record<string, unknown> }).response;
  return inner && 'error' in inner ? (inner.error as SnapError) : undefined;
}
function resultOf(response: unknown): unknown {
  const inner = (response as { response?: Record<string, unknown> }).response;
  return inner && 'result' in inner ? inner.result : undefined;
}

const FIXTURE_DIR = join(
  __dirname,
  '../../../../crates/webzjs-keys/tests/fixtures',
);
function fixtureHex(name: string): string {
  return readFileSync(join(FIXTURE_DIR, `${name}.pczt`)).toString('hex');
}

const SIGN_DETAILS = { recipient: '', amount: '90000' };

describe('signPczt end to end with the Snap key', () => {
  let snap: Awaited<ReturnType<typeof installSnap>>;

  beforeAll(async () => {
    snap = await installSnap();
  }, 120000);

  it('refuses a PCZT with no expiry before any dialog is shown', async () => {
    const response = await snap.request({
      method: 'signPczt',
      params: {
        pcztHexTring: fixtureHex('snap_expiry_disabled'),
        signDetails: SIGN_DETAILS,
      },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/safety validation/iu);
    expect(err?.message).toMatch(/expiry/iu);
    expect(resultOf(response)).toBeUndefined();
  }, 120000);

  it('refuses a PCZT with a committed lock time before any dialog is shown', async () => {
    const response = await snap.request({
      method: 'signPczt',
      params: {
        pcztHexTring: fixtureHex('snap_future_lock'),
        signDetails: SIGN_DETAILS,
      },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/safety validation/iu);
    expect(err?.message).toMatch(/lock/iu);
    expect(resultOf(response)).toBeUndefined();
  }, 120000);

  it('does not sign when the user cancels the dialog', async () => {
    const pending = snap.request({
      method: 'signPczt',
      params: {
        pcztHexTring: fixtureHex('snap_send'),
        signDetails: SIGN_DETAILS,
      },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.cancel();
    const response = await pending;
    expect(errorOf(response)?.message).toMatch(/rejected/iu);
    expect(resultOf(response)).toBeUndefined();
  }, 120000);

  it('signs the PCZT only after the user approves', async () => {
    const pending = snap.request({
      method: 'signPczt',
      params: {
        pcztHexTring: fixtureHex('snap_send'),
        signDetails: SIGN_DETAILS,
      },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.ok();
    const response = await pending;
    expect(errorOf(response)).toBeUndefined();
    const signed = resultOf(response);
    expect(typeof signed).toBe('string');
    expect(signed as string).toMatch(/^[0-9a-f]+$/u);
    // The signed PCZT differs from the input (a spend authorization was added).
    expect(signed).not.toBe(fixtureHex('snap_send'));
  }, 120000);
});
