import React, { createContext, useContext } from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

// Two "tabs" are two hook instances with separate in-memory wallets that share IndexedDB, the lock
// service and the network, as real tabs of one browser do.
const h = vi.hoisted(() => ({
  store: {} as Record<string, unknown>,
  failUpdate: false,
  failGetKey: null as string | null,
  prove: null as null | (() => Promise<void>),
  invokeSnap: null as unknown,
  Tab: null as unknown,
}));

vi.mock('idb-keyval', () => ({
  get: async (k: string) => {
    if (h.failGetKey === k) throw new Error('idb read failed');
    return h.store[k];
  },
  set: async (k: string, v: unknown) => void (h.store[k] = v),
  del: async (k: string) => void delete h.store[k],
  update: async (k: string, f: (old: unknown) => unknown) => {
    if (h.failUpdate) throw new Error('QuotaExceededError');
    h.store[k] = f(h.store[k]);
  },
}));
vi.mock('@zcashcommunitygrants/webzjs-wallet', () => ({
  Pczt: {
    from_bytes: (b: Uint8Array) => ({ serialize: () => b }),
  },
}));
vi.mock('../workers/proverClient', () => ({
  provePcztInWorker: async (b: Uint8Array) => {
    await h.prove?.();
    return b;
  },
}));
vi.mock('./snaps/useInvokeSnap', () => ({
  useInvokeSnap: () => h.invokeSnap,
}));
vi.mock('../context/WebzjsContext', () => ({
  useWebZjsContext: () => ({
    state: { webWallet: useContext(TabContext) },
  }),
}));
vi.mock('./useWebzjsActions', () => ({
  useWebZjsActions: () => {
    const wallet = useContext(TabContext)!;
    const flush = async () => wallet.flush();
    return {
      flushDbToStore: flush,
      flushDbToStoreOrThrow: flush,
      syncStateWithWallet: async () => {},
    };
  },
}));

import { usePczt, PcztTransferStatus as Status } from './usePCZT';
import {
  getPendingBroadcasts,
  persistPendingBroadcast,
} from '../utils/pendingBroadcast';
import { installFakeLocks, setNavigatorLocks } from '../test/fakeLocks';

type Row = { txid: string; status: string; tx_type: string; confirmations: number };

let nextTx = 1;
const txidOf = (n: number) => n.toString(16).padStart(64, '0');

class FakeWallet {
  rows: Row[] = [];
  built = 0;
  submitted: string[] = [];
  broadcastFails = false;
  failHistory = false;
  failFlush = false;
  scanned = 100;

  async pczt_create() {
    this.built += 1;
    const n = nextTx++;
    return { serialize: () => new Uint8Array([n]) };
  }
  pczt_shield = this.pczt_create;
  async pczt_send(pczt: { serialize: () => Uint8Array }) {
    const txid = txidOf(pczt.serialize()[0]);
    this.submitted.push(txid);
    if (!this.rows.some((r) => r.txid === txid)) {
      this.rows.unshift({ txid, status: 'Pending', tx_type: 'Sent', confirmations: 0 });
    }
    return this.broadcastFails
      ? { status: 'broadcast_failed', txid, code: 7, reason: 'please try again' }
      : { status: 'sent', txid };
  }
  async get_transaction_history(_a: number, limit: number, offset: number) {
    if (this.failHistory) throw new Error('history unavailable');
    const transactions = this.rows.slice(offset, offset + limit);
    return {
      transactions,
      has_more: offset + transactions.length < this.rows.length,
    };
  }
  async get_wallet_summary() {
    return {
      account_balances: [[1, {}]],
      chain_tip_height: 100,
      fully_scanned_height: this.scanned,
    };
  }
  async flush() {
    if (this.failFlush) throw new Error('flush failed');
    h.store.wallet = this.rows.map((r) => r.txid);
  }
}

const TabContext = createContext<FakeWallet | null>(null);

function openTab(wallet = new FakeWallet()) {
  const { result } = renderHook(() => usePczt(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <TabContext.Provider value={wallet}>{children}</TabContext.Provider>
    ),
  });
  return {
    wallet,
    view: () => result.current,
    send: () =>
      act(async () => {
        await result.current.handlePcztTransaction(1, 'u1recipient', '1');
      }),
    shield: () =>
      act(async () => {
        await result.current.handlePcztShieldTransaction(1, 'u1self', '1');
      }),
  };
}

beforeEach(() => {
  for (const k of Object.keys(h.store)) delete h.store[k];
  h.store['wallet-identity-fp'] = 'fpA';
  h.failUpdate = false;
  h.failGetKey = null;
  h.prove = null;
  h.invokeSnap = async (r: { params: { pcztHexTring: string } }) =>
    r.params.pcztHexTring;
  nextTx = 1;
  installFakeLocks();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('usePczt: one payment at a time across tabs', () => {
  it('refuses a second tab while the first is sending, with nothing to rebroadcast', async () => {
    const a = openTab();
    const b = openTab();
    let finishProof = () => {};
    let proving = () => {};
    const reachedProof = new Promise<void>((r) => (proving = r));
    h.prove = () => {
      proving();
      return new Promise<void>((r) => (finishProof = r));
    };

    // Not wrapped in act(): it overlaps the second tab's send, and act() calls can't overlap.
    const first = a.view().handlePcztTransaction(1, 'u1recipient', '1');
    await reachedProof;
    await b.send();

    expect(b.view().pcztTransferStatus).toBe(Status.SEND_BLOCKED);
    expect(b.view().broadcastTxid).toBeNull();
    expect(b.wallet.built).toBe(0);

    await act(async () => {
      finishProof();
      await first;
    });
    expect(a.view().pcztTransferStatus).toBe(Status.SEND_SUCCESSFUL);
  });

  it('shows a tab with a stale wallet the payment another tab left unresolved', async () => {
    const a = openTab();
    const b = openTab();
    a.wallet.broadcastFails = true;
    await a.send();
    expect(a.view().pcztTransferStatus).toBe(Status.BROADCAST_UNKNOWN);
    expect(a.view().lastError).not.toContain('please try again');

    await b.send();
    expect(b.view().pcztTransferStatus).toBe(Status.BROADCAST_UNKNOWN);
    expect(b.view().broadcastTxid).toBe(txidOf(1));
    expect(b.wallet.built).toBe(0);
    // Resubmitted the very same transaction, and nothing else.
    expect(b.wallet.submitted).toEqual([txidOf(1)]);
  });

  it('still finds the payment after a stale tab overwrote the wallet database', async () => {
    const a = openTab();
    await a.send();
    await openTab().wallet.flush();
    expect(h.store.wallet).toEqual([]);

    const reopened = openTab();
    await reopened.send();
    expect(reopened.view().broadcastTxid).toBe(txidOf(1));
    expect(reopened.wallet.built).toBe(0);
  });

  it('allows the next payment once the last one is mined or expired', async () => {
    const a = openTab();
    await a.send();
    a.wallet.rows[0].status = 'Confirmed';
    await a.send();
    expect(a.view().pcztTransferStatus).toBe(Status.SEND_SUCCESSFUL);

    a.wallet.rows[0].status = 'Expired';
    await a.send();
    expect(a.view().pcztTransferStatus).toBe(Status.SEND_SUCCESSFUL);
    expect(a.wallet.built).toBe(3);
    expect(await getPendingBroadcasts()).toHaveLength(1);
  });

  it('does not trust an expiry while blocks are still unscanned', async () => {
    const a = openTab();
    await a.send();
    a.wallet.rows[0].status = 'Expired';
    a.wallet.scanned = 90;
    await a.send();
    expect(a.view().pcztTransferStatus).toBe(Status.SEND_BLOCKED);
    expect(a.wallet.built).toBe(1);
  });

  it('finds a pending payment beyond the first page of history', async () => {
    const a = openTab();
    a.wallet.rows = Array.from({ length: 700 }, (_, i) => ({
      txid: `t${i}`,
      status: i === 650 ? 'Pending' : 'Confirmed',
      tx_type: 'Sent',
      confirmations: i === 650 ? 0 : 5,
    }));
    await a.send();
    expect(a.view().broadcastTxid).toBe('t650');
    expect(a.wallet.built).toBe(0);
  });

  it('keeps a shield record only until the wallet is saved', async () => {
    const a = openTab();
    await a.shield();
    expect(await getPendingBroadcasts()).toHaveLength(0);

    const b = openTab();
    b.wallet.failFlush = true;
    await b.shield();
    expect(await getPendingBroadcasts()).toHaveLength(1);
  });
});

describe('usePczt: fails closed', () => {
  const refused = async (tab: ReturnType<typeof openTab>) => {
    await tab.send();
    expect(tab.view().pcztTransferStatus).toBe(Status.SEND_BLOCKED);
    expect(tab.view().lastError).toContain('Nothing was sent');
    expect(tab.wallet.built).toBe(0);
  };

  it('without the Web Locks API', async () => {
    setNavigatorLocks(undefined);
    await refused(openTab());
  });

  it('without a wallet identity', async () => {
    delete h.store['wallet-identity-fp'];
    await refused(openTab());
  });

  it('when history cannot be read', async () => {
    const a = openTab();
    a.wallet.failHistory = true;
    await refused(a);
  });

  it('when the payment records cannot be read', async () => {
    h.failGetKey = 'pending-broadcasts';
    await refused(openTab());
  });

  it('when an earlier record cannot be settled', async () => {
    await persistPendingBroadcast(new Uint8Array([9]), 1);
    const a = openTab();
    a.wallet.pczt_send = async () => {
      throw new Error('Wallet is 200 blocks behind');
    };
    await refused(a);
    expect(await getPendingBroadcasts()).toHaveLength(1);
  });

  it('never broadcasts a payment it could not record first', async () => {
    h.failUpdate = true;
    const a = openTab();
    await a.send();
    expect(a.view().pcztTransferStatus).toBe(Status.SEND_ERROR);
    expect(a.wallet.submitted).toEqual([]);
  });
});
