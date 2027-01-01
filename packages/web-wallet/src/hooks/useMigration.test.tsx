import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({
  store: {} as Record<string, unknown>,
  wallet: null as unknown,
  // What the page has loaded; the wallet itself can already be ahead of it.
  shown: { shieldedBalance: 0, unshieldedBalance: 0, shieldedDust: 0 },
  invokeSnap: null as unknown,
  fullResync: null as unknown,
  // Keys starting with one of these fail to save.
  failWrites: [] as string[],
}));

const save = vi.hoisted(() => (k: string, v: () => unknown) => {
  if (h.failWrites.some((p) => k.startsWith(p))) throw new Error('quota');
  h.store[k] = v();
});

vi.mock('idb-keyval', async () => ({
  createStore: (await import('../test/fakeIdbStore')).fakeCreateStore(h.store),
  get: async (k: string) => h.store[k],
  set: async (k: string, v: unknown) => save(k, () => v),
  del: async (k: string) => void delete h.store[k],
  update: async (k: string, f: (old: unknown) => unknown) =>
    save(k, () => f(h.store[k])),
}));
vi.mock('@zcashcommunitygrants/webzjs-wallet', () => ({ Pczt: {} }));
vi.mock('../workers/proverClient', () => ({ provePcztInWorker: vi.fn() }));
vi.mock('./snaps/useInvokeSnap', () => ({ useInvokeSnap: () => h.invokeSnap }));
vi.mock('../context/WebzjsContext', () => {
  const value = {
    state: {
      get webWallet() {
        return h.wallet;
      },
      activeAccount: 1,
    },
  };
  return { useWebZjsContext: () => value };
});
vi.mock('../context/MetamaskContext', () => {
  const value = { refreshSnapState: async () => {}, snapState: {} };
  return { useMetaMaskContext: () => value };
});
vi.mock('./useWebzjsActions', () => ({
  useWebZjsActions: () => ({
    flushDbToStoreOrThrow: async () => {},
    fullResync: h.fullResync,
    getAccountData: async () => ({ unifiedAddress: 'u1self' }),
  }),
}));
vi.mock('./useBalance', () => ({
  default: () => ({
    ...h.shown,
    totalPending: 0,
    isCached: false,
    loading: false,
  }),
}));

import { useMigration, MigrationStatus } from './useMigration';
import { installFakeLocks } from '../test/fakeLocks';

class FakeWallet {
  report: Record<string, number> = {};
  scanned = 100;
  shieldError: unknown = null;
  sweepError: unknown = null;
  pczt_shield = vi.fn(async () => {
    throw this.shieldError;
  });
  pczt_sweep = vi.fn(async () => {
    throw this.sweepError;
  });
  async get_wallet_summary() {
    return {
      account_balances: [[1, this.report]],
      chain_tip_height: 100,
      fully_scanned_height: this.scanned,
    };
  }
  async get_latest_block() {
    return 100n;
  }
}

let wallet: FakeWallet;
let approve: boolean;
let calls: { method: string; params?: unknown }[];
const switchCalls = () => calls.filter((c) => c.method === 'commitEmptySwitch');

function hold(shielded: number, transparent: number, dust = 0) {
  h.shown = {
    shieldedBalance: shielded,
    unshieldedBalance: transparent,
    shieldedDust: dust,
  };
  wallet.report = {
    orchard_balance: shielded,
    unshielded_balance: transparent,
    shielded_dust: dust,
  };
}

async function open() {
  const { result } = renderHook(() => useMigration());
  await act(async () => {});
  calls = [];
  return {
    view: () => result.current,
    migrate: () => act(async () => void (await result.current.migrateToPortable())),
  };
}

beforeEach(() => {
  for (const k of Object.keys(h.store)) delete h.store[k];
  h.store['wallet-identity-fp'] = 'fpLegacy';
  h.failWrites = [];
  wallet = new FakeWallet();
  h.wallet = wallet;
  approve = true;
  calls = [];
  h.invokeSnap = async (r: { method: string; params?: unknown }) => {
    calls.push(r);
    if (r.method === 'commitEmptySwitch') return approve;
    if (r.method === 'getPortableAddress') return 'u1portable';
    return null;
  };
  h.fullResync = vi.fn(async () => true);
  installFakeLocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('switching with only dust', () => {
  it('asks the Snap to switch, naming the exact amount left behind', async () => {
    hold(0, 12_345);
    const m = await open();
    expect(m.view().switchWithoutSweep).toBe(true);
    expect(m.view().migrationWarning).toContain('0.00012345');
    await m.migrate();
    expect(switchCalls()).toEqual([
      { method: 'commitEmptySwitch', params: { residualZats: 12_345 } },
    ]);
    expect(wallet.pczt_shield).not.toHaveBeenCalled();
    expect(wallet.pczt_sweep).not.toHaveBeenCalled();
    expect(h.fullResync).toHaveBeenCalled();
  });

  it('includes live shielded dust in the amount the Snap shows', async () => {
    hold(0, 500, 4_000);
    const m = await open();
    await m.migrate();
    expect(switchCalls()[0].params).toEqual({ residualZats: 4_500 });
  });

  it('sweeps movable funds even when shielded dust is present', async () => {
    hold(5_000_000, 0, 4_000);
    wallet.sweepError = 'stop here';
    const m = await open();
    expect(m.view().migrationWarning).toContain('0.00004000');
    await m.migrate();
    expect(wallet.pczt_sweep).toHaveBeenCalledTimes(1);
    expect(switchCalls()).toEqual([]);
  });

  it('does not rebuild the wallet when the user declines', async () => {
    hold(0, 500);
    approve = false;
    const m = await open();
    await m.migrate();
    expect(m.view().migrationStatus).toBe(MigrationStatus.ERROR);
    expect(m.view().hasPendingMigration).toBe(false);
    expect(h.fullResync).not.toHaveBeenCalled();
  });

  it.each([
    ['a movable deposit has arrived', () => (wallet.report.unshielded_balance = 90_000)],
    ['a deposit is still confirming', () => (wallet.report.pending_spendable = 90_000)],
    ['blocks are still unscanned', () => (wallet.scanned = 50)],
  ])('stops before the Snap dialog when %s', async (_name, change) => {
    hold(0, 500);
    const m = await open();
    change();
    await m.migrate();
    expect(switchCalls()).toEqual([]);
    expect(m.view().migrationStatus).toBe(MigrationStatus.ERROR);
  });
});

describe('a balance the wallet finds too small for its inputs', () => {
  it('names the transparent amount, then lets the user switch without it', async () => {
    hold(0, 60_000);
    wallet.shieldError = 'Error when shielding: InsufficientFunds { .. }';
    const m = await open();
    expect(m.view().switchWithoutSweep).toBe(false);
    await m.migrate();
    expect(switchCalls()).toEqual([]);
    expect(m.view().migrationError).toContain('0.00060000');
    expect(m.view().switchWithoutSweep).toBe(true);
    await m.migrate();
    expect(wallet.pczt_shield).toHaveBeenCalledTimes(1);
    expect(switchCalls()[0].params).toEqual({ residualZats: 60_000 });
  });

  it('does the same for shielded funds', async () => {
    hold(14_000, 0);
    wallet.sweepError = 'Could not build the migration sweep. (InsufficientFunds { .. })';
    const m = await open();
    await m.migrate();
    expect(switchCalls()).toEqual([]);
    expect(m.view().switchWithoutSweep).toBe(true);
  });

  it('never treats another build failure as dust', async () => {
    hold(5_000_000, 0);
    wallet.sweepError = 'Could not build the migration sweep. (MaxSpendUnavailable)';
    const m = await open();
    await m.migrate();
    expect(m.view().migrationStatus).toBe(MigrationStatus.ERROR);
    expect(m.view().switchWithoutSweep).toBe(false);
  });
});

describe('when the browser cannot save the rebuild height', () => {
  // The marker's key starts with the height's key, so 'postSwitchBirthday' fails both.
  const BOTH = ['postSwitchBirthday'];
  const HEIGHT_ONLY = ['postSwitchBirthday:'];

  it('does not build a sweep if the marker cannot be saved either', async () => {
    hold(5_000_000, 0);
    h.failWrites = BOTH;
    const m = await open();
    await m.migrate();
    expect(wallet.pczt_sweep).not.toHaveBeenCalled();
    expect(calls.map((c) => c.method)).not.toContain('signMigration');
    expect(m.view().migrationStatus).toBe(MigrationStatus.ERROR);
    expect(m.view().migrationError).toContain('nothing was sent');
  });

  it('does not switch a dust-only wallet if the marker cannot be saved either', async () => {
    hold(0, 500);
    h.failWrites = BOTH;
    const m = await open();
    await m.migrate();
    expect(switchCalls()).toEqual([]);
    expect(m.view().migrationStatus).toBe(MigrationStatus.ERROR);
  });

  it('continues when only the marker is saved', async () => {
    hold(5_000_000, 0);
    h.failWrites = HEIGHT_ONLY;
    wallet.sweepError = 'stop here';
    const m = await open();
    await m.migrate();
    expect(wallet.pczt_sweep).toHaveBeenCalledTimes(1);
    expect(h.store['postSwitchBirthdayUncertain:main:fpLegacy']).toBe('1');
  });
});
