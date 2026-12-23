import { describe, it, expect, beforeAll } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';

// Boundary tests driving the real onRpcRequest router through a simulated snap: malformed
// or hostile input must become an error for the caller, never a signature.

type SnapError = { message?: string; code?: number };

/** Extract the error from a snaps-jest response, or undefined if it succeeded. */
function errorOf(response: unknown): SnapError | undefined {
  const inner = (response as { response?: Record<string, unknown> }).response;
  if (inner && 'error' in inner) {
    return inner.error as SnapError;
  }
  return undefined;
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
});
