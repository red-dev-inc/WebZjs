import { describe, it, expect, beforeEach, vi } from 'vitest';

const { store } = vi.hoisted(() => ({ store: {} as Record<string, unknown> }));
vi.mock('idb-keyval', () => ({
  get: async (k: string) => store[k],
  set: async (k: string, v: unknown) => {
    if (store.failSet) throw new Error('write failed');
    store[k] = v;
  },
  del: async (k: string) => void delete store[k],
  update: async (k: string, f: (old: unknown) => unknown) =>
    void (store[k] = f(store[k])),
}));
vi.mock('@zcashcommunitygrants/webzjs-wallet', () => ({
  Pczt: { from_bytes: (b: Uint8Array) => b },
}));

import {
  getPendingBroadcasts,
  getPendingMigrationTxid,
  persistPendingBroadcast,
} from './pendingBroadcast';
import {
  assertNoOutstandingSend,
  settlePendingBroadcasts,
} from './settlePendingBroadcasts';

const flush = async () => {};
const wallet = () => ({
  pczt_send: vi.fn(async () => ({ status: 'sent', txid: 'swept' })),
  get_transaction_history: vi.fn(async () => ({
    transactions: [],
    has_more: false,
  })),
  get_wallet_summary: vi.fn(async () => ({
    account_balances: [[1, {}]],
    chain_tip_height: 10,
    fully_scanned_height: 10,
  })),
});
const settle = (w: ReturnType<typeof wallet>) =>
  settlePendingBroadcasts(w as never, flush);

describe('settlePendingBroadcasts', () => {
  beforeEach(() => {
    for (const k of Object.keys(store)) delete store[k];
    store['wallet-identity-fp'] = 'fpA';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('restores an interrupted sweep marker before dropping its record', async () => {
    await persistPendingBroadcast(new Uint8Array([1]), 1, 'sweep');
    expect(await settle(wallet())).toEqual({ pendingTxids: [], unresolved: 0 });
    expect(await getPendingMigrationTxid()).toBe('swept');
    expect(await getPendingBroadcasts()).toHaveLength(0);
  });

  it('keeps the sweep record when the marker cannot be stored', async () => {
    await persistPendingBroadcast(new Uint8Array([1]), 1, 'sweep');
    store.failSet = true;
    expect((await settle(wallet())).unresolved).toBe(1);
    expect(await getPendingBroadcasts()).toHaveLength(1);
  });

  it('leaves a record alone when its account is not in the loaded wallet', async () => {
    await persistPendingBroadcast(new Uint8Array([1]), 2);
    const w = wallet();
    expect(await settle(w)).toEqual({ pendingTxids: [], unresolved: 0 });
    expect(w.pczt_send).not.toHaveBeenCalled();
    expect(await getPendingBroadcasts()).toHaveLength(1);
  });

  it('assertNoOutstandingSend resolves when nothing is outstanding', async () => {
    await expect(
      assertNoOutstandingSend(wallet() as never, flush),
    ).resolves.toBeUndefined();
  });

  it('assertNoOutstandingSend refuses while an ordinary send is outstanding', async () => {
    // A migration/recovery flow must not build a transaction that could double-spend the
    // notes an unfinished ordinary send already spent.
    await persistPendingBroadcast(new Uint8Array([1]), 1, 'send');
    await expect(
      assertNoOutstandingSend(wallet() as never, flush),
    ).rejects.toThrow(/still being confirmed/u);
  });

  it('fails closed when the wallet summary is unavailable and records exist', async () => {
    // Before the first sync (or after a shared-db reset) the summary is None, so account
    // membership is unknown; a real outstanding send must not be skipped as if foreign.
    await persistPendingBroadcast(new Uint8Array([1]), 1, 'send');
    const w = { ...wallet(), get_wallet_summary: vi.fn(async () => undefined) };
    const settled = await settlePendingBroadcasts(w as never, flush);
    expect(settled.unresolved).toBe(1);
    expect(settled.pendingTxids).toHaveLength(0);
    expect(w.pczt_send).not.toHaveBeenCalled();
    expect(await getPendingBroadcasts()).toHaveLength(1);
    await expect(
      assertNoOutstandingSend(w as never, flush),
    ).rejects.toThrow(/still being confirmed/u);
  });
});
