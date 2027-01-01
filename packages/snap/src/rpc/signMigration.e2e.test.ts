import { readFileSync } from 'fs';
import { join } from 'path';

import { describe, it, expect, beforeAll } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';

// End-to-end tests driving the real signMigration RPC with sweep PCZTs generated for the Snap's own
// keys (v1 spend -> v2 portable address, on mainnet). The matching keys let these exercise the full
// path: the lifetime validation gate, the destination-pinning check, the trusted sweep dialog, and
// the approve / cancel outcomes.

type SnapError = { message?: string; code?: number };
type ConfirmationUi = {
  content: unknown;
  ok: () => Promise<void>;
  cancel: () => Promise<void>;
};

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

describe('signMigration end to end with the Snap keys', () => {
  let snap: Awaited<ReturnType<typeof installSnap>>;

  beforeAll(async () => {
    snap = await installSnap();
  }, 120000);

  it('refuses a sweep with no expiry before any dialog is shown', async () => {
    const response = await snap.request({
      method: 'signMigration',
      params: { pcztHexTring: fixtureHex('snap_expiry_disabled') },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/safety validation/iu);
    expect(err?.message).toMatch(/expiry/iu);
    expect(resultOf(response)).toBeUndefined();
  }, 120000);

  it('refuses a sweep with a committed lock time before any dialog is shown', async () => {
    const response = await snap.request({
      method: 'signMigration',
      params: { pcztHexTring: fixtureHex('snap_future_lock') },
    });
    const err = errorOf(response);
    expect(err).toBeDefined();
    expect(err?.message).toMatch(/safety validation/iu);
    expect(err?.message).toMatch(/lock/iu);
    expect(resultOf(response)).toBeUndefined();
  }, 120000);

  it('shows the swept amount and portable destination, and does not sign on cancel', async () => {
    const pending = snap.request({
      method: 'signMigration',
      params: { pcztHexTring: fixtureHex('snap_sweep') },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    const rendered = JSON.stringify(ui.content);
    expect(rendered).toMatch(/portable/iu);
    expect(rendered).toContain('0.0009'); // 90,000 zats swept to the portable account
    await ui.cancel();
    const response = await pending;
    expect(errorOf(response)?.message).toMatch(/rejected/iu);
    expect(resultOf(response)).toBeUndefined();
  }, 120000);

  it('signs the sweep only after the user approves', async () => {
    const pending = snap.request({
      method: 'signMigration',
      params: { pcztHexTring: fixtureHex('snap_sweep') },
    });
    const ui = (await pending.getInterface()) as unknown as ConfirmationUi;
    await ui.ok();
    const response = await pending;
    expect(errorOf(response)).toBeUndefined();
    const signed = resultOf(response);
    expect(typeof signed).toBe('string');
    expect(signed as string).toMatch(/^[0-9a-f]+$/u);
    expect(signed).not.toBe(fixtureHex('snap_sweep'));
  }, 120000);
});
