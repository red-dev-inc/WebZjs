import { describe, it, expect, beforeEach, vi } from 'vitest';

const { store, mockSet, mockGet, mockUpdate, mockDel } = vi.hoisted(() => {
  const store: Record<string, unknown> = {};
  return {
    store,
    mockSet: vi.fn(async (k: string, v: unknown) => {
      store[k] = v;
    }),
    mockGet: vi.fn(async (k: string) => store[k]),
    mockUpdate: vi.fn(
      async (k: string, updater: (old: unknown) => unknown) => {
        store[k] = updater(store[k]);
      },
    ),
    mockDel: vi.fn(async (k: string) => {
      delete store[k];
    }),
  };
});

const commit = vi.hoisted(() => ({ fail: false }));

vi.mock('idb-keyval', async () => ({
  createStore: (await import('../test/fakeIdbStore')).fakeCreateStore(store, {
    failCommit: () => commit.fail,
  }),
  set: mockSet,
  get: mockGet,
  update: mockUpdate,
  del: mockDel,
}));

import {
  persistPendingBroadcast,
  getPendingBroadcasts,
  clearPendingBroadcast,
  setWalletIdentity,
  getPendingMigrationTxid,
  setPendingMigrationTxid,
  delPendingMigrationTxid,
  getPostSwitchResync,
  setPostSwitchResync,
  delPostSwitchResync,
  getPostSwitchBirthday,
  setPostSwitchBirthday,
  delPostSwitchBirthday,
  setMigrationScopeFp,
  addMigrationParticipant,
  getMigrationScopeFp,
  delMigrationScopeFp,
  markPostSwitchBirthdayUncertain,
  isPostSwitchBirthdayUncertain,
  clearPostSwitchBirthdayUncertain,
  recordSwitchHeight,
  type PendingBroadcast,
} from './pendingBroadcast';

const MAP_KEY = 'pending-broadcasts';

function mapNow(): Record<string, PendingBroadcast> {
  return (store[MAP_KEY] as Record<string, PendingBroadcast>) ?? {};
}

describe('pendingBroadcast', () => {
  beforeEach(() => {
    for (const k of Object.keys(store)) delete store[k];
  });

  it('persists a reservation and returns its id', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const id = await persistPendingBroadcast(bytes, 7);
    expect(typeof id).toBe('string');
    const rec = mapNow()[id];
    expect(rec.txBytes).toBe(bytes);
    expect(rec.accountId).toBe(7);
    expect(rec.network).toBe('main');
    expect(typeof rec.createdAt).toBe('number');
  });

  it('fails closed: a rejected write propagates rather than being swallowed', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(
      persistPendingBroadcast(new Uint8Array([1]), 0),
    ).rejects.toThrow('QuotaExceededError');
  });

  it('keeps concurrent reservations instead of clobbering a single slot', async () => {
    const a = await persistPendingBroadcast(new Uint8Array([1]), 0);
    const b = await persistPendingBroadcast(new Uint8Array([2]), 1);
    expect(a).not.toBe(b);
    expect(Object.keys(mapNow())).toHaveLength(2);
  });

  it('clears only the named reservation', async () => {
    const a = await persistPendingBroadcast(new Uint8Array([1]), 0);
    const b = await persistPendingBroadcast(new Uint8Array([2]), 1);
    await clearPendingBroadcast(a);
    expect(mapNow()[a]).toBeUndefined();
    expect(mapNow()[b]).toBeDefined();
  });

  it('returns only reservations for the current network and wallet', async () => {
    await persistPendingBroadcast(new Uint8Array([1]), 0);
    // Inject records from another network and another wallet; both must be excluded.
    mapNow()['x'] = {
      id: 'x',
      txBytes: new Uint8Array(),
      accountId: 9,
      network: 'test',
      walletFp: '',
      createdAt: 1,
    };
    mapNow()['y'] = {
      id: 'y',
      txBytes: new Uint8Array(),
      accountId: 9,
      network: 'main',
      walletFp: 'other',
      createdAt: 1,
    };
    const list = await getPendingBroadcasts();
    expect(list).toHaveLength(1);
    expect(list[0].accountId).toBe(0);
  });

  it('defaults the operation type to send and records an explicit type', async () => {
    const sendId = await persistPendingBroadcast(new Uint8Array([1]), 0);
    expect(mapNow()[sendId].opType).toBe('send');
    const sweepId = await persistPendingBroadcast(new Uint8Array([2]), 0, 'sweep');
    expect(mapNow()[sweepId].opType).toBe('sweep');
    const shieldId = await persistPendingBroadcast(new Uint8Array([3]), 0, 'shield');
    expect(mapNow()[shieldId].opType).toBe('shield');
  });

  it('tags reservations with the active wallet identity', async () => {
    await setWalletIdentity('abc');
    const id = await persistPendingBroadcast(new Uint8Array([1]), 2);
    expect(mapNow()[id].walletFp).toBe('abc');
    mapNow()['z'] = {
      id: 'z',
      txBytes: new Uint8Array(),
      accountId: 3,
      network: 'main',
      walletFp: 'different',
      createdAt: 1,
    };
    const list = await getPendingBroadcasts();
    expect(list).toHaveLength(1);
    expect(list[0].accountId).toBe(2);
  });
});

describe('scoped migration markers', () => {
  beforeEach(() => {
    for (const k of Object.keys(store)) delete store[k];
  });

  it('round-trips the pending-migration txid and reports it durable', async () => {
    await setWalletIdentity('fp-A');
    const txid = 'a'.repeat(64);
    expect(await setPendingMigrationTxid(txid)).toBe(true);
    expect(await getPendingMigrationTxid()).toBe(txid);
    await delPendingMigrationTxid();
    expect(await getPendingMigrationTxid()).toBeUndefined();
  });

  it('scopes the txid to the wallet identity: another wallet cannot read it', async () => {
    await setWalletIdentity('fp-A');
    await setPendingMigrationTxid('b'.repeat(64));
    await setWalletIdentity('fp-B');
    expect(await getPendingMigrationTxid()).toBeUndefined();
    await setWalletIdentity('fp-A');
    expect(await getPendingMigrationTxid()).toBe('b'.repeat(64));
  });

  it('reports the txid not durable when the underlying write fails', async () => {
    await setWalletIdentity('fp-A');
    mockSet.mockRejectedValueOnce(new Error('QuotaExceededError'));
    expect(await setPendingMigrationTxid('c'.repeat(64))).toBe(false);
  });

  it('round-trips the post-switch-resync marker (scoped)', async () => {
    await setWalletIdentity('fp-A');
    expect(await getPostSwitchResync()).toBe(false);
    await setPostSwitchResync();
    expect(await getPostSwitchResync()).toBe(true);
    await setWalletIdentity('fp-B');
    expect(await getPostSwitchResync()).toBe(false); // not visible to another wallet
    await setWalletIdentity('fp-A');
    await delPostSwitchResync();
    expect(await getPostSwitchResync()).toBe(false);
  });

  it('round-trips the post-switch birthday (scoped, positive only)', async () => {
    await setWalletIdentity('fp-A');
    expect(await getPostSwitchBirthday()).toBeUndefined();
    await setPostSwitchBirthday(2_800_000);
    expect(await getPostSwitchBirthday()).toBe(2_800_000);
    await delPostSwitchBirthday();
    expect(await getPostSwitchBirthday()).toBeUndefined();
  });

  it('keeps the EARLIEST post-switch birthday across attempts (never raises it)', async () => {
    await setWalletIdentity('fp-A');
    await setPostSwitchBirthday(2_800_000);
    // A follow-up sweep at a later height must not push the rebuild start forward.
    await setPostSwitchBirthday(2_800_050);
    expect(await getPostSwitchBirthday()).toBe(2_800_000);
    // An earlier height (unusual, but safe) does lower it.
    await setPostSwitchBirthday(2_799_000);
    expect(await getPostSwitchBirthday()).toBe(2_799_000);
    // Non-positive/invalid heights are ignored.
    await setPostSwitchBirthday(0);
    expect(await getPostSwitchBirthday()).toBe(2_799_000);
  });
});

describe('migration scope pin', () => {
  beforeEach(() => {
    for (const k of Object.keys(store)) delete store[k];
  });

  it('defaults to the current wallet identity when no migration is in flight', async () => {
    await setWalletIdentity('fp-A');
    expect(await getMigrationScopeFp()).toBe('fp-A');
  });

  it('holds migration markers addressable across a v1 → v2 identity change', async () => {
    // Sweep built under the legacy identity: pin the scope (legacy participant), write the markers.
    await setWalletIdentity('fp-v1');
    await setMigrationScopeFp('fp-v1');
    await setPendingMigrationTxid('d'.repeat(64));
    await setPostSwitchResync();
    await setPostSwitchBirthday(2_800_000);

    // The portable fp is registered as the second participant before the identity flips.
    await addMigrationParticipant('fp-v2');
    await setWalletIdentity('fp-v2');

    // Markers remain readable because fp-v2 is a participant → canonical scope is still the legacy fp.
    expect(await getMigrationScopeFp()).toBe('fp-v1');
    expect(await getPendingMigrationTxid()).toBe('d'.repeat(64));
    expect(await getPostSwitchResync()).toBe(true);
    expect(await getPostSwitchBirthday()).toBe(2_800_000);

    // Dropping the pin reverts scoping to the (now v2) current identity.
    await delMigrationScopeFp();
    expect(await getMigrationScopeFp()).toBe('fp-v2');
    expect(await getPostSwitchResync()).toBe(false);
  });

  it('isolates an unrelated wallet: it cannot read or clear the pinned migration', async () => {
    // Legacy A pins the migration and writes the owed-rebuild marker.
    await setWalletIdentity('fp-legacyA');
    await setMigrationScopeFp('fp-legacyA');
    await addMigrationParticipant('fp-portableA');
    await setPostSwitchResync();
    await setPostSwitchBirthday(2_800_000);

    // Portable A (a participant) sees it.
    await setWalletIdentity('fp-portableA');
    expect(await getPostSwitchResync()).toBe(true);

    // Unrelated wallet B on the same network is NOT a participant → its own (empty) scope.
    await setWalletIdentity('fp-unrelatedB');
    expect(await getMigrationScopeFp()).toBe('fp-unrelatedB');
    expect(await getPostSwitchResync()).toBe(false);
    expect(await getPostSwitchBirthday()).toBeUndefined();

    // B clearing its own scope must not touch A's migration marker.
    await delPostSwitchResync();
    await setWalletIdentity('fp-legacyA');
    expect(await getPostSwitchResync()).toBe(true);
  });

  it('re-pin with the same legacy fp preserves an already-registered portable participant', async () => {
    await setWalletIdentity('fp-legacyA');
    await setMigrationScopeFp('fp-legacyA');
    await addMigrationParticipant('fp-portableA');
    // A follow-up sweep re-pins with the same legacy fp; the portable participant must survive.
    await setMigrationScopeFp('fp-legacyA');
    await setWalletIdentity('fp-portableA');
    await setPostSwitchResync();
    expect(await getMigrationScopeFp()).toBe('fp-legacyA');
    expect(await getPostSwitchResync()).toBe(true);
  });

  it('keeps two concurrent migrations independent (a second pin does not displace the first)', async () => {
    // A pins its migration and records its owed rebuild.
    await setWalletIdentity('fp-legacyA');
    await setMigrationScopeFp('fp-legacyA');
    await addMigrationParticipant('fp-portableA');
    await setPostSwitchResync();

    // B starts its OWN migration. This must not disturb A's record.
    await setWalletIdentity('fp-legacyB');
    await setMigrationScopeFp('fp-legacyB');
    await addMigrationParticipant('fp-portableB');
    await setPostSwitchResync();

    // Portable A can still resolve A's still-stored marker.
    await setWalletIdentity('fp-portableA');
    expect(await getMigrationScopeFp()).toBe('fp-legacyA');
    expect(await getPostSwitchResync()).toBe(true);

    // Portable B resolves B's own marker.
    await setWalletIdentity('fp-portableB');
    expect(await getMigrationScopeFp()).toBe('fp-legacyB');
    expect(await getPostSwitchResync()).toBe(true);

    // Clearing B's migration (as B) leaves A's intact (ownership-checked cleanup).
    await delMigrationScopeFp();
    await setWalletIdentity('fp-portableA');
    expect(await getPostSwitchResync()).toBe(true);
  });

  it('refuses to attach a participant already owned by another migration', async () => {
    // A owns fp-shared as a participant.
    await setWalletIdentity('fp-legacyA');
    await setMigrationScopeFp('fp-legacyA');
    expect(await addMigrationParticipant('fp-shared')).toBe(true);
    // B tries to claim the same fp-shared — must be refused (returns false), A keeps it.
    await setWalletIdentity('fp-legacyB');
    await setMigrationScopeFp('fp-legacyB');
    expect(await addMigrationParticipant('fp-shared')).toBe(false);
    await setWalletIdentity('fp-shared');
    expect(await getMigrationScopeFp()).toBe('fp-legacyA'); // still A's
  });

  it('returns true when re-attaching a participant it already owns', async () => {
    await setWalletIdentity('fp-legacyA');
    await setMigrationScopeFp('fp-legacyA');
    await addMigrationParticipant('fp-portableA');
    expect(await addMigrationParticipant('fp-portableA')).toBe(true);
  });

  it('cleanup does not delete a pointer no longer owned by the migration', async () => {
    await setWalletIdentity('fp-legacyA');
    await setMigrationScopeFp('fp-legacyA');
    await addMigrationParticipant('fp-portableA');
    // Simulate the portable pointer having been reclaimed by another migration since A recorded it.
    await setWalletIdentity('fp-legacyB');
    await setMigrationScopeFp('fp-legacyB');
    // (Manually point fp-portableA at B, as a reassignment would.)
    store[`migrationParticipant:main:fp-portableA`] = 'fp-legacyB';
    // A cleans up: it must NOT delete fp-portableA's pointer, which now belongs to B.
    await setWalletIdentity('fp-legacyA');
    await delMigrationScopeFp();
    expect(store[`migrationParticipant:main:fp-portableA`]).toBe('fp-legacyB');
  });
});

describe('claiming a fingerprint from two tabs', () => {
  beforeEach(async () => {
    for (const k of Object.keys(store)) delete store[k];
    commit.fail = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await setMigrationScopeFp('fp-legacyA');
    await setMigrationScopeFp('fp-legacyB');
  });

  const claimAs = async (legacy: string) => {
    // The identity is read when the call starts, so each claim acts for its own legacy wallet.
    store['wallet-identity-fp'] = legacy;
    const claim = addMigrationParticipant('fp-shared');
    await Promise.resolve();
    return claim;
  };

  it('lets exactly one of two simultaneous claims succeed', async () => {
    mockGet.mockImplementationOnce(async () => 'fp-legacyA');
    mockGet.mockImplementationOnce(async () => 'fp-legacyB');
    const results = await Promise.all([
      addMigrationParticipant('fp-shared'),
      addMigrationParticipant('fp-shared'),
    ]);
    expect(results).toEqual([true, false]);
    expect(store['migrationParticipant:main:fp-shared']).toBe('fp-legacyA');
    expect(store['migrationScope:main:fp-legacyB']).toEqual({
      canonical: 'fp-legacyB',
      participants: ['fp-legacyB'],
    });
  });

  it('cleaning up the winner leaves the other migration recoverable', async () => {
    expect(await claimAs('fp-legacyA')).toBe(true);
    expect(await claimAs('fp-legacyB')).toBe(false);
    await setWalletIdentity('fp-legacyA');
    await delMigrationScopeFp();
    expect(store['migrationParticipant:main:fp-shared']).toBeUndefined();
    await setWalletIdentity('fp-legacyB');
    expect(await getMigrationScopeFp()).toBe('fp-legacyB');
    expect(await addMigrationParticipant('fp-shared')).toBe(true);
  });

  it('writes neither the pointer nor the record when the save fails', async () => {
    await setWalletIdentity('fp-legacyA');
    commit.fail = true;
    await expect(addMigrationParticipant('fp-shared')).rejects.toThrow(
      'QuotaExceededError',
    );
    commit.fail = false;
    expect(store['migrationParticipant:main:fp-shared']).toBeUndefined();
    expect(store['migrationScope:main:fp-legacyA']).toEqual({
      canonical: 'fp-legacyA',
      participants: ['fp-legacyA'],
    });
  });

  it('lists a participant whose pointer was saved without the record', async () => {
    await setWalletIdentity('fp-legacyA');
    store['migrationParticipant:main:fp-shared'] = 'fp-legacyA';
    expect(await addMigrationParticipant('fp-shared')).toBe(true);
    await delMigrationScopeFp();
    expect(store['migrationParticipant:main:fp-shared']).toBeUndefined();
  });

  it('refuses to start a migration from a wallet that belongs to another one', async () => {
    expect(await claimAs('fp-legacyA')).toBe(true);
    await expect(setMigrationScopeFp('fp-shared')).rejects.toThrow(
      'different migration',
    );
    expect(store['migrationParticipant:main:fp-shared']).toBe('fp-legacyA');
  });
});

describe('post-switch birthday uncertainty', () => {
  beforeEach(async () => {
    for (const k of Object.keys(store)) delete store[k];
    mockGet.mockImplementation(async (k: string) => store[k]);
    mockSet.mockImplementation(async (k: string, v: unknown) => {
      store[k] = v;
    });
    await setWalletIdentity('fp-x');
    // Reset the in-memory session latch so a prior test's forced failure does not leak in.
    await clearPostSwitchBirthdayUncertain();
  });

  it('round-trips a durable uncertainty flag', async () => {
    await setWalletIdentity('fp-x');
    expect(await isPostSwitchBirthdayUncertain()).toBe(false);
    expect(await markPostSwitchBirthdayUncertain()).toBe(true);
    expect(await isPostSwitchBirthdayUncertain()).toBe(true);
  });

  it('reports a failed uncertainty write instead of swallowing it', async () => {
    mockSet.mockRejectedValueOnce(new Error('quota exceeded'));
    expect(await markPostSwitchBirthdayUncertain()).toBe(false);
  });

  it('latches in memory when the uncertainty write fails, so a later clean read stays uncertain', async () => {
    // Both durable writes fail this session; nothing is persisted. Even after storage "recovers" and a
    // later retry reads a clean (absent) flag from the store, the session stays uncertain (conservative).
    mockSet.mockRejectedValueOnce(new Error('store down'));
    expect(await markPostSwitchBirthdayUncertain()).toBe(false);
    // Store now readable and the flag is genuinely absent...
    expect(store['postSwitchBirthdayUncertain:main:fp-x']).toBeUndefined();
    // ...yet the in-memory latch keeps the rebuild conservative until a successful rebuild clears it.
    expect(await isPostSwitchBirthdayUncertain()).toBe(true);
    await clearPostSwitchBirthdayUncertain();
    expect(await isPostSwitchBirthdayUncertain()).toBe(false);
  });

  it('treats an unreadable uncertainty flag as uncertain (conservative)', async () => {
    await setWalletIdentity('fp-x');
    // Fail only the uncertainty-key read; scope resolution (identity/pointer reads) still succeeds.
    mockGet.mockImplementation(async (k: string) => {
      if (k.startsWith('postSwitchBirthdayUncertain')) {
        throw new Error('store unavailable');
      }
      return store[k];
    });
    expect(await isPostSwitchBirthdayUncertain()).toBe(true);
  });

  it('saves the height and leaves it certain when storage works', async () => {
    await recordSwitchHeight(async () => 2_800_000n);
    expect(await getPostSwitchBirthday()).toBe(2_800_000);
    expect(await isPostSwitchBirthdayUncertain()).toBe(false);
  });

  it.each([
    ['the height write fails', async () => 2_800_000n, true],
    ['the height cannot be read', () => Promise.reject(new Error('offline')), false],
    ['the height is not usable', async () => 0n, false],
  ])('saves the uncertainty marker when %s', async (_name, height, failWrite) => {
    if (failWrite) mockUpdate.mockRejectedValueOnce(new Error('quota'));
    await recordSwitchHeight(height);
    expect(store['postSwitchBirthdayUncertain:main:fp-x']).toBe('1');
  });

  it('throws when neither can be saved, so the caller sends nothing', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('quota'));
    mockSet.mockRejectedValueOnce(new Error('quota'));
    await expect(recordSwitchHeight(async () => 2_800_000n)).rejects.toThrow(
      'nothing was sent',
    );
  });
});
