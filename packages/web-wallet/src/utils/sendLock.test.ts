import { describe, it, expect, beforeEach, vi } from 'vitest';

const { identity } = vi.hoisted(() => ({ identity: vi.fn() }));
vi.mock('./pendingBroadcast', () => ({ getWalletIdentity: identity }));

import { withSendLock } from './sendLock';
import { installFakeLocks, setNavigatorLocks } from '../test/fakeLocks';

describe('withSendLock', () => {
  let held: Set<string>;
  beforeEach(() => {
    held = installFakeLocks();
    identity.mockReset().mockResolvedValue('fpA');
  });

  it('holds the wallet lock while the section runs, then releases it', async () => {
    const result = await withSendLock(async () => {
      expect([...held]).toEqual(['zcash-send:main:fpA']);
      return 7;
    });
    expect(result).toBe(7);
    expect(held.size).toBe(0);
  });

  it('refuses a second caller for the same wallet but not for another wallet', async () => {
    const second = vi.fn();
    await withSendLock(async () => {
      await expect(withSendLock(second)).rejects.toMatchObject({
        reason: 'held',
      });
      identity.mockResolvedValue('fpB');
      await expect(withSendLock(async () => 'other')).resolves.toBe('other');
    });
    expect(second).not.toHaveBeenCalled();
  });

  it('releases the lock and passes the error on when the section throws', async () => {
    await expect(
      withSendLock(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(held.size).toBe(0);
  });

  it('never runs the section when exclusion cannot be guaranteed', async () => {
    const section = vi.fn();

    setNavigatorLocks(undefined);
    await expect(withSendLock(section)).rejects.toMatchObject({
      reason: 'unavailable',
    });

    setNavigatorLocks({ request: () => Promise.reject(new Error('denied')) });
    await expect(withSendLock(section)).rejects.toMatchObject({
      reason: 'unavailable',
    });

    installFakeLocks();
    identity.mockResolvedValue('');
    await expect(withSendLock(section)).rejects.toMatchObject({
      reason: 'no-identity',
    });
    identity.mockRejectedValue(new Error('idb unavailable'));
    await expect(withSendLock(section)).rejects.toMatchObject({
      reason: 'no-identity',
    });

    expect(section).not.toHaveBeenCalled();
  });
});
