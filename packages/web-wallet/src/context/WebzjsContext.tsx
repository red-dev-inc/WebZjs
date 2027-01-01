import React, {
  createContext,
  useContext,
  useReducer,
  useEffect,
  useCallback,
  useRef,
} from 'react';
import { get } from 'idb-keyval';

import initWebzJSWallet, {
  initThreadPool,
  WalletSummary,
  WebWallet,
} from '@zcashcommunitygrants/webzjs-wallet';
import initWebzJSKeys from '@zcashcommunitygrants/webzjs-keys';
import {
  NETWORK,
  LIGHTWALLETD_PROXY,
  MIN_CONFIRMATIONS_TRUSTED,
  MIN_CONFIRMATIONS_UNTRUSTED,
} from '../config/constants';
import { Snap } from '../types';
import toast, { Toaster } from 'react-hot-toast';

export interface WebZjsState {
  webWallet: WebWallet | null;
  installedSnap: Snap | null;
  error: Error | null | string;
  summary?: WalletSummary;
  chainHeight?: bigint;
  activeAccount?: number | null;
  syncInProgress: boolean;
  loading: boolean;
  initialized: boolean;
  // True when a wallet was (re)built with no evidence of prior use, so it started scanning at the tip.
  // A genuinely returning wallet whose local data was fully lost is indistinguishable from a new one
  // here, so the UI offers a conservative full-history rescan rather than silently assuming it is new.
  uncertainRecovery: boolean;
}

type Action =
  | { type: 'set-web-wallet'; payload: WebWallet }
  | { type: 'set-error'; payload: Error | null | string }
  | { type: 'set-summary'; payload: WalletSummary }
  | { type: 'set-chain-height'; payload: bigint }
  | { type: 'set-active-account'; payload: number }
  | { type: 'set-sync-in-progress'; payload: boolean }
  | { type: 'set-loading'; payload: boolean }
  | { type: 'set-initialized'; payload: boolean }
  | { type: 'set-uncertain-recovery'; payload: boolean };

const initialState: WebZjsState = {
  webWallet: null,
  installedSnap: null,
  error: null,
  summary: undefined,
  chainHeight: undefined,
  activeAccount: null,
  syncInProgress: false,
  loading: false,
  initialized: false,
  uncertainRecovery: false,
};

function reducer(state: WebZjsState, action: Action): WebZjsState {
  switch (action.type) {
    case 'set-web-wallet':
      return { ...state, webWallet: action.payload };
    case 'set-error':
      return { ...state, error: action.payload };
    case 'set-summary':
      return { ...state, summary: action.payload };
    case 'set-chain-height':
      return { ...state, chainHeight: action.payload };
    case 'set-active-account':
      return { ...state, activeAccount: action.payload };
    case 'set-sync-in-progress':
      return { ...state, syncInProgress: action.payload };
    case 'set-loading':
      return { ...state, loading: action.payload };
    case 'set-initialized':
      return { ...state, initialized: action.payload };
    case 'set-uncertain-recovery':
      return { ...state, uncertainRecovery: action.payload };
    default:
      return state;
  }
}

interface WebZjsContextType {
  state: WebZjsState;
  dispatch: React.Dispatch<Action>;
  initWallet: () => Promise<void>;
}

const WebZjsContext = createContext<WebZjsContextType>({
  state: initialState,
  dispatch: () => {},
  initWallet: async () => {},
});

export function useWebZjsContext(): WebZjsContextType {
  return useContext(WebZjsContext);
}

export const WebZjsProvider = ({ children }: { children: React.ReactNode }) => {
  const [state, dispatch] = useReducer(reducer, initialState);
  const initializingRef = useRef(false);

  const initAll = useCallback(async () => {
    try {
      await initWebzJSWallet();
      await initWebzJSKeys();

      try {
        const concurrency = navigator.hardwareConcurrency || 4;
        await initThreadPool(concurrency);
      } catch (err) {
        console.error('Unable to initialize Thread Pool:', err);
        dispatch({
          type: 'set-error',
          payload: new Error('Unable to initialize Thread Pool'),
        });
        return;
      }

      const bytes = await get('wallet');
      let wallet: WebWallet;

      if (bytes) {
        console.info('Saved wallet detected. Restoring wallet from storage');
        try {
          wallet = new WebWallet(
            NETWORK,
            LIGHTWALLETD_PROXY,
            MIN_CONFIRMATIONS_TRUSTED,
            MIN_CONFIRMATIONS_UNTRUSTED,
            bytes,
          );
        } catch (deserializeError) {
          console.warn(
            'Failed to restore wallet from storage (possibly incompatible format after upgrade). Creating fresh wallet.',
            deserializeError
          );
          toast.error('Wallet data incompatible after upgrade. Please re-sync your wallet.');
          wallet = new WebWallet(
            NETWORK,
            LIGHTWALLETD_PROXY,
            MIN_CONFIRMATIONS_TRUSTED,
            MIN_CONFIRMATIONS_UNTRUSTED,
            null,
          );
        }
      } else {
        console.info('No saved wallet detected. Creating new wallet');
        wallet = new WebWallet(
          NETWORK,
          LIGHTWALLETD_PROXY,
          MIN_CONFIRMATIONS_TRUSTED,
          MIN_CONFIRMATIONS_UNTRUSTED,
          null,
        );
      }

      dispatch({ type: 'set-web-wallet', payload: wallet });

      // DEV-ONLY: expose the wallet for console inspection (per-pool balances, addresses).
      if (process.env.NODE_ENV !== 'production')
        (window as unknown as { __webWallet?: WebWallet }).__webWallet = wallet;

      // Retrieve summary (accounts, balances, etc.)
      const summary = await wallet.get_wallet_summary();
      if (summary) {
        dispatch({ type: 'set-summary', payload: summary });
        if (summary.account_balances.length > 0) {
          dispatch({
            type: 'set-active-account',
            payload: summary.account_balances[0][0],
          });
        }
      }

      try {
        const chainHeight = await wallet.get_latest_block();
        if (chainHeight) {
          dispatch({ type: 'set-chain-height', payload: chainHeight });
        }
      } catch (err) {
        console.warn('Could not fetch chain height on startup (will retry on first sync):', err);
      }

      dispatch({ type: 'set-loading', payload: false });
      dispatch({ type: 'set-initialized', payload: true });
    } catch (err) {
      console.error('Initialization error:', err);
      dispatch({ type: 'set-error', payload: Error(String(err)) });
      dispatch({ type: 'set-loading', payload: false });
    }
  }, []);

  // Lazy-load WASM: call this when user wants to use wallet features
  const initWallet = useCallback(async () => {
    if (state.initialized || initializingRef.current) {
      return; // Already initialized or in progress
    }
    initializingRef.current = true;
    dispatch({ type: 'set-loading', payload: true });
    try {
      await initAll();
    } finally {
      initializingRef.current = false;
    }
  }, [state.initialized, initAll]);

  useEffect(() => {
    if (state.error) {
      toast.error(state.error.toString());
    }
  }, [state.error, dispatch]);


  return (
    <WebZjsContext.Provider value={{ state, dispatch, initWallet }}>
      <Toaster />
      {children}
    </WebZjsContext.Provider>
  );
};
