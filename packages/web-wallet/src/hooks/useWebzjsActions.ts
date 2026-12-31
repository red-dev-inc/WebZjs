import { set, get } from 'idb-keyval';
import { useCallback, useRef } from 'react';
import { useWebZjsContext } from '../context/WebzjsContext';
import { useMetaMaskContext } from '../context/MetamaskContext';
import { useMetaMask } from './snaps/useMetaMask';
import { useInvokeSnap } from './snaps/useInvokeSnap';
import { useRequestSnap } from './snaps/useRequestSnap';
import { Pczt, SeedFingerprint, WebWallet } from '@zcashcommunitygrants/webzjs-wallet';
import {
  getPendingBroadcasts,
  clearPendingBroadcast,
  setWalletIdentity,
  setPendingMigrationTxid,
  setUncertainRecoveryFlag,
  getUncertainRecoveryFlag,
} from '../utils/pendingBroadcast';
import {
  NETWORK,
  LIGHTWALLETD_PROXY,
  REQUIRED_SNAP_VERSION,
  NU5_ACTIVATION,
  MIN_CONFIRMATIONS_TRUSTED,
  MIN_CONFIRMATIONS_UNTRUSTED,
} from '../config/constants';
import { SnapState } from '../types/snap';
import { resolveRebuildBirthday } from '../utils/rebuildBirthday';

// Synchronous guard: prevents triggerRescan from overlapping with fullResync.
// Module-level so it's shared across all hook instances and immune to stale closures.
let _fullResyncActive = false;

// Max sync passes per sync/resync call before giving up and letting the auto-sync
// interval continue catching up.
const MAX_SYNC_ROUNDS = 20;

// Clamp a birthday to >= NU5: nothing shielded exists earlier, so a bogus value
// (1, NaN) would otherwise scan from near genesis at full CPU.
const clampBirthdayToNU5 = (b: number | undefined): number | undefined =>
  b === undefined || !Number.isFinite(b) ? undefined : Math.max(Math.floor(b), NU5_ACTIVATION);

interface SyncOptions {
  skipBalanceCache?: boolean;
}

interface WebzjsActions {
  getAccountData: () => Promise<
    { unifiedAddress: string; transparentAddress: string } | undefined
  >;
  triggerRescan: () => Promise<void>;
  flushDbToStore: () => Promise<void>;
  flushDbToStoreOrThrow: () => Promise<void>;
  reconcilePendingBroadcast: () => Promise<void>;
  syncStateWithWallet: (options?: SyncOptions) => Promise<void>;
  connectWebZjsSnap: () => Promise<void>;
  fullResync: (
    customBirthday?: number,
    opts?: {
      persistBirthday?: boolean;
      credentials?: { viewingKey: string; seedFingerprint: string };
    },
  ) => Promise<boolean>;
  recoverWallet: () => Promise<void>;
  // Conservative recovery for an ambiguous returning-vs-new wallet: rebuild from NU5 (the earliest
  // block any shielded funds could exist) so a returning user's pre-tip history is recovered.
  conservativeRescan: () => Promise<void>;
  // Restore the ambiguous-recovery offer from durable storage after a reload.
  rehydrateUncertainRecovery: () => Promise<void>;
}

async function withRetry<T>(
  fn: () => Promise<T>,
  { retries = 3, baseDelay = 2000, label = 'operation' } = {}
): Promise<T> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === retries) throw err;
      const delay = baseDelay * Math.pow(2, attempt - 1);
      console.warn(`${label} failed (attempt ${attempt}/${retries}), retrying in ${delay}ms:`, err);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw new Error('unreachable');
}

export function useWebZjsActions(): WebzjsActions {
  const { state, dispatch } = useWebZjsContext();
  const { installedSnap } = useMetaMask();
  const { refreshSnapState } = useMetaMaskContext();
  const invokeSnap = useInvokeSnap();
  // Require a min Snap version so an outdated Snap updates on connect.
  const requestSnap = useRequestSnap(undefined, REQUIRED_SNAP_VERSION);

  // Set the ambiguous-recovery flag in both React state (for the current render) and durable storage
  // (so the "scan full history" offer survives a reload, which loads the stored wallet without
  // re-running the recovery decision).
  const setUncertainRecovery = useCallback(
    async (value: boolean): Promise<void> => {
      dispatch({ type: 'set-uncertain-recovery', payload: value });
      await setUncertainRecoveryFlag(value);
    },
    [dispatch],
  );

  // Refs for values read inside triggerRescan but that shouldn't cause it to be recreated
  const fullySyncedRef = useRef(state.summary?.fully_scanned_height);
  const chainHeightRef = useRef(state.chainHeight);
  fullySyncedRef.current = state.summary?.fully_scanned_height;
  chainHeightRef.current = state.chainHeight;

  /**
   * Read-merge-write helper for snap state. Always reads existing state first,
   * merges the partial update, then writes the complete object back.
   * This prevents partial writes from wiping unrelated fields.
   *
   * If snap state lost webWalletSyncStartBlock (e.g. snap reinstall), restores
   * it from IndexedDB where it's also persisted.
   */
  const updateSnapState = useCallback(async (partial: Partial<SnapState>) => {
    const existing = await invokeSnap({ method: 'getSnapStete' }) as SnapState | null;

    // Restore birthday from IndexedDB if snap state lost it (e.g. snap reinstall)
    let birthday = existing?.webWalletSyncStartBlock;
    if (!birthday && !partial.webWalletSyncStartBlock) {
      const idbBirthday = await get('birthdayBlock') as string | undefined;
      if (idbBirthday) {
        birthday = idbBirthday;
      }
    }

    const merged: SnapState = {
      // Preserve any existing fields (e.g. derivationVersion set by completeMigration)
      // that aren't in the explicit shape below, so a routine state write doesn't wipe them.
      ...existing,
      webWalletSyncStartBlock: birthday ?? '',
      lastKnownBalance: existing?.lastKnownBalance ?? null,
      hasPendingTx: existing?.hasPendingTx ?? null,
      ...partial,
    };

    // Also persist birthday to IndexedDB whenever it's being written to snap
    if (merged.webWalletSyncStartBlock) {
      await set('birthdayBlock', String(merged.webWalletSyncStartBlock));
    }

    await invokeSnap({
      method: 'setSnapStete',
      params: merged as unknown as Record<string, unknown>,
    });
    await refreshSnapState();
  }, [invokeSnap, refreshSnapState]);

  const getAccountData = useCallback(async () => {
    try {
      if (state.activeAccount === null || state.activeAccount === undefined) return; 
      
      const accountIndex = state.activeAccount;

      if (!state.webWallet) return;

      const unifiedAddress =
        await state.webWallet.get_current_address(accountIndex);

      const transparentAddress =
        await state.webWallet.get_current_address_transparent(accountIndex);

      return {
        unifiedAddress,
        transparentAddress,
      };
    } catch (error) {
      dispatch({
        type: 'set-error',
        payload: 'Cannot get active account data',
      });
      console.error(error);
    }
  }, [dispatch, state.activeAccount, state.webWallet]);

  /**
   * Caches the current total balance (confirmed + pending) in snap state for recovery
   * after cookie/IndexedDB clears. Since totalBalance now includes pending amounts
   * (per ZIP 315), the cache always reflects the correct total — no flags needed.
   *
   * Zero-protection: won't overwrite a positive cache with zeros (wallet may be
   * recovering). Pass force=true to bypass (used by fullResync).
   *
   * Dedup: skips snap IPC when shielded/unshielded haven't changed since last cache
   * (common at chain tip during repeated syncs with no new transactions).
   */
  const lastCachedBalanceRef = useRef<{ shielded: number; unshielded: number } | null>(null);

  const cacheBalanceInSnap = useCallback(async (balanceReport: {
    sapling_balance?: number;
    orchard_balance?: number;
    ironwood_balance?: number;
    unshielded_balance?: number;
    pending_change?: number;
    pending_spendable?: number;
  } | null, force = false) => {
    if (!balanceReport) return;

    const confirmed =
      (balanceReport.sapling_balance ?? 0) +
      (balanceReport.orchard_balance ?? 0) +
      (balanceReport.ironwood_balance ?? 0);
    const unshielded = balanceReport.unshielded_balance ?? 0;
    const pending = (balanceReport.pending_change ?? 0) + (balanceReport.pending_spendable ?? 0);
    const total = confirmed + unshielded + pending;

    // Don't overwrite cache with zeros (wallet may be recovering)
    // fullResync passes force=true to bypass this
    if (!force && total === 0) {
      console.info('Skipping balance cache: not caching zero balance (pass force=true to override)');
      return;
    }

    // Skip snap IPC if balance hasn't changed (avoids 3 round-trips + context re-render)
    const shieldedForCache = confirmed + pending;
    if (!force && lastCachedBalanceRef.current &&
        lastCachedBalanceRef.current.shielded === shieldedForCache &&
        lastCachedBalanceRef.current.unshielded === unshielded) {
      return;
    }

    try {
      // Cache: shielded = confirmed shielded + all pending (pending resolves to shielded)
      await updateSnapState({
        lastKnownBalance: {
          shielded: shieldedForCache,
          unshielded,
          timestamp: Date.now(),
        },
      });
      lastCachedBalanceRef.current = { shielded: shieldedForCache, unshielded };
      console.info('Cached balance in snap state:', { shielded: shieldedForCache, unshielded, total });
    } catch (error) {
      console.warn('Failed to cache balance in snap state:', error);
    }
  }, [updateSnapState]);

  const syncStateWithWallet = useCallback(async (options?: SyncOptions) => {
    if (!state.webWallet) {
      // dispatch({
      //   type: 'set-error',
      //   payload: new Error('Wallet not initialized'),
      // });
      return;
    }
    try {
      const summary = await state.webWallet.get_wallet_summary();
      if (summary) {
        dispatch({ type: 'set-summary', payload: summary });

        // Cache balance in snap state for recovery after cookie clears
        if (summary.account_balances?.length > 0 && !options?.skipBalanceCache) {
          const [, balanceReport] = summary.account_balances[0];
          await cacheBalanceInSnap(balanceReport);
        } else if (options?.skipBalanceCache) {
          console.info('Skipping balance cache update (transaction in progress)');
        }
      }
    } catch (error) {
      console.warn('Failed to sync state (will retry next interval):', error);
    }
  }, [state.webWallet, dispatch, cacheBalanceInSnap]);

  const flushDbToStore = useCallback(async () => {
    if (!state.webWallet) {
      // dispatch({
      //   type: 'set-error',
      //   payload: new Error('Wallet not initialized'),
      // });
      return;
    }
    try {
      console.info('Serializing wallet and dumping to IndexedDB store');
      const bytes = await state.webWallet.db_to_bytes();
      await set('wallet', bytes);
      console.info('Wallet saved to storage');
    } catch (error) {
      console.error('Error flushing DB to store:', error);
      dispatch({ type: 'set-error', payload: String(error) });
    }
  }, [state.webWallet, dispatch]);

  // Persist the wallet DB and throw on failure. Use this on the broadcast path so a swallowed
  // write error can't leave the double-pay guard without its on-disk evidence.
  const flushDbToStoreOrThrow = useCallback(async () => {
    if (!state.webWallet) throw new Error('Wallet not initialized');
    const bytes = await state.webWallet.db_to_bytes();
    await set('wallet', bytes);
  }, [state.webWallet]);

  // On load, resubmit any transaction whose broadcast may have been interrupted before its DB
  // state was persisted. Rebroadcast is idempotent (a tx the network already has can't mine
  // twice), so this restores the guard's evidence without risking a second payment. Kept on
  // failure so a transient error retries next load rather than dropping the record.
  const reconcilePendingBroadcast = useCallback(async () => {
    if (!state.webWallet) return;
    // Only this wallet's own reservations on this network (getPendingBroadcasts already scopes them).
    const pending = await getPendingBroadcasts();
    if (pending.length === 0) return;
    const summary = await state.webWallet.get_wallet_summary();
    const knownAccounts = new Set(
      (summary?.account_balances ?? []).map(([id]: [number]) => id),
    );
    for (const record of pending) {
      // Don't rebroadcast a record whose account isn't in the loaded wallet: it belongs to a
      // different wallet that happens to share this storage, not an interrupted send of ours.
      if (!knownAccounts.has(record.accountId)) continue;
      try {
        const pczt = Pczt.from_bytes(new Uint8Array(record.txBytes));
        const outcome = (await state.webWallet.pczt_send(pczt)) as {
          txid?: string;
        };
        await flushDbToStoreOrThrow();
        // A migration sweep interrupted before its marker was saved: restore the marker from the
        // rebroadcast txid so the switch can still be finished. Only drop the reservation once the
        // marker is durably stored — otherwise keep it so the next load retries, rather than losing
        // the sole remaining link to the sweep.
        if (record.opType === 'sweep' && outcome?.txid) {
          if (!(await setPendingMigrationTxid(outcome.txid))) {
            console.warn(
              'Recovery: could not restore sweep marker; keeping reservation for next load',
            );
            continue;
          }
        }
        await clearPendingBroadcast(record.id);
        console.info('Recovered an interrupted broadcast on load');
      } catch (error) {
        // Keep the record so a transient error retries next load rather than dropping evidence.
        console.warn('Deferred pending-broadcast recovery:', error);
      }
    }
  }, [state.webWallet, flushDbToStoreOrThrow]);

  const connectWebZjsSnap = useCallback(async () => {
    try {
      await requestSnap();

      if (state.webWallet === null) {
        // dispatch({
        //   type: 'set-error',
        //   payload: new Error('Wallet not initialized'),
        // });
        return;
      }

      // Check if wallet already has accounts (restored from IndexedDB)
      const existingSummary = await state.webWallet.get_wallet_summary();
      if (existingSummary && existingSummary.account_balances.length > 0) {
        // Account already exists - just set it as active and sync
        const existingAccountId = existingSummary.account_balances[0][0];
        dispatch({ type: 'set-active-account', payload: existingAccountId });
        // Recover any broadcast interrupted before its state was persisted last session.
        await reconcilePendingBroadcast();
        await syncStateWithWallet();
        return;
      }

      // No account in this (possibly fresh) wallet. A brand-new wallet starts at the tip; a returning
      // wallet whose local data was cleared must scan from its saved birthday — or, if none survived,
      // conservatively from NU5 — so earlier deposits are not skipped.
      const snapStateForBirthday = (await invokeSnap({
        method: 'getSnapStete',
      })) as SnapState | null;
      const fromSnap = Number(snapStateForBirthday?.webWalletSyncStartBlock);
      const fromIdb = Number(await get('birthdayBlock'));
      const latestBlock = Number(await state.webWallet.get_latest_block());
      // A stored wallet blob still present here means it could not be loaded (incompatible/old format)
      // — evidence of prior use, so don't treat this as a brand-new wallet starting from the tip.
      const hadStoredWallet = (await get('wallet')) != null;
      const snapBirthday =
        Number.isFinite(fromSnap) && fromSnap > 0 ? fromSnap : undefined;
      const idbBirthday =
        Number.isFinite(fromIdb) && fromIdb > 0 ? fromIdb : undefined;
      const hasPriorActivity =
        snapStateForBirthday?.lastKnownBalance != null ||
        snapStateForBirthday?.derivationVersion === 2 ||
        hadStoredWallet;
      const birthdayBlock = resolveRebuildBirthday({
        snapBirthday,
        idbBirthday,
        hasPriorActivity,
        latestBlock,
      });

      // Ambiguous returning-vs-new wallet (no prior-use signal, no saved birthday): flag for the UI
      // to offer a conservative full-history rescan instead of silently assuming a brand-new wallet.
      // Persisted (not just React state) so the offer stays discoverable across a reload, which loads
      // the stored wallet without re-running this path.
      await setUncertainRecovery(
        !hasPriorActivity &&
          snapBirthday === undefined &&
          idbBirthday === undefined,
      );

      await set('birthdayBlock', String(birthdayBlock));
      await updateSnapState({ webWalletSyncStartBlock: String(birthdayBlock) });

      // Viewing key and seed fingerprint come from one consent-gated call, so the account
      // identifier is never disclosed silently in a separate request.
      const { viewingKey, seedFingerprint: seedFingerprintHex } =
        (await invokeSnap({
          method: 'getViewingKey',
        })) as { viewingKey: string; seedFingerprint: string };
      // Scope any durable broadcast record to this wallet's identity.
      await setWalletIdentity(seedFingerprintHex);

      const seedFingerprint = SeedFingerprint.from_bytes(
        new Uint8Array(
          (seedFingerprintHex.match(/.{1,2}/g) || []).map((byte: string) =>
            parseInt(byte, 16),
          ),
        ),
      );

      const account_id = await state.webWallet.create_account_ufvk(
        'account-0',
        viewingKey,
        seedFingerprint,
        0,
        birthdayBlock,
      );

      dispatch({ type: 'set-active-account', payload: account_id });

      await syncStateWithWallet();

      await flushDbToStore();
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const fullMessage = `Failed to connect to MetaMask Snap and create account: ${errorMsg}`;
      dispatch({
        type: 'set-error',
        payload: new Error(fullMessage),
      });
      throw error;
    }
  }, [
    state.webWallet,
    invokeSnap,
    dispatch,
    syncStateWithWallet,
    flushDbToStore,
    reconcilePendingBroadcast,
    updateSnapState,
    requestSnap,
    setUncertainRecovery,
  ]);

  const triggerRescan = useCallback(async () => {
    if (!installedSnap) {
      return;
    }

    if (state.loading) {
      dispatch({ type: 'set-error', payload: new Error('App not yet loaded') });
      return;
    }
    if (!state.webWallet) {
      // dispatch({
      //   type: 'set-error',
      //   payload: new Error('Wallet not initialized'),
      // });
      return;
    }
    if (state.activeAccount === undefined || state.activeAccount === null) {
      // No account yet - user needs to connect first. Not an error.
      return;
    }
    if (state.syncInProgress || _fullResyncActive) {
      return;
    }

    const wallet = state.webWallet;

    // Refresh the chain tip up front so we both display it and decide whether a
    // sync is needed.
    let chainTip = chainHeightRef.current ? Number(chainHeightRef.current) : 0;
    try {
      const latestBlock = await wallet.get_latest_block();
      if (latestBlock) {
        if (latestBlock !== chainHeightRef.current) {
          dispatch({ type: 'set-chain-height', payload: latestBlock });
        }
        chainTip = Number(latestBlock);
      }
    } catch (err) {
      console.error('Error checking chain height:', err);
      return;
    }

    // Decide from the LIVE scanned height, not the cached ref: importing a watch-only account
    // re-queues its birthday range and lowers fully_scanned_height, while the ref still holds the
    // pre-import value and would wrongly short-circuit the scan. This is a cheap local read.
    let fullySyncedHeight = fullySyncedRef.current;
    try {
      const liveSummary = await wallet.get_wallet_summary();
      if (liveSummary) fullySyncedHeight = liveSummary.fully_scanned_height;
    } catch (e) {
      console.warn('triggerRescan: live summary read failed; using cached height', e);
    }
    if (fullySyncedHeight && chainTip && fullySyncedHeight >= chainTip - 2) {
      return;
    }

    dispatch({ type: 'set-sync-in-progress', payload: true });

    // Sync in short incremental rounds, persisting + refreshing after each, so one
    // sync() that can't finish the backlog doesn't discard the interval's progress.
    const SYNC_ROUND_DELAY = 2000; // ms between rounds to let the proxy recover
    let consecutiveFailures = 0;
    const MAX_CONSECUTIVE_FAILURES = 4;

    try {
      for (let round = 1; round <= MAX_SYNC_ROUNDS; round++) {
        try {
          await wallet.sync();
          consecutiveFailures = 0;

          // Persist + refresh after every round so progress survives a later
          // failure and the UI advances steadily.
          await syncStateWithWallet();
          await flushDbToStore();

          const summary = await wallet.get_wallet_summary();
          const scannedHeight = summary?.fully_scanned_height ?? 0;
          const tip = Number(await wallet.get_latest_block());
          if (scannedHeight >= tip - 2) {
            break; // caught up
          }

          if (round < MAX_SYNC_ROUNDS) {
            await new Promise((r) => setTimeout(r, SYNC_ROUND_DELAY));
          }
        } catch (syncErr) {
          consecutiveFailures++;
          console.warn(
            `Sync round ${round} failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}); progress is preserved:`,
            syncErr,
          );
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            // Give up for now; the next interval resumes from persisted progress.
            break;
          }
          const backoff = SYNC_ROUND_DELAY * Math.pow(2, consecutiveFailures - 1);
          await new Promise((r) => setTimeout(r, backoff));
        }
      }
    } finally {
      dispatch({ type: 'set-sync-in-progress', payload: false });
    }
  }, [
    installedSnap,
    state.loading,
    state.webWallet,
    state.activeAccount,
    state.syncInProgress,
    dispatch,
    syncStateWithWallet,
    flushDbToStore,
  ]);

  /**
   * Performs a full wallet resync by:
   * 1. Creating a fresh wallet in a local variable (old wallet stays in state)
   * 2. Re-importing the account with the original birthday
   * 3. Syncing from birthday with retry
   * 4. Only on success: swapping the new wallet into state + IndexedDB
   *
   * If any gRPC call fails, the old wallet remains untouched in state and IndexedDB.
   * This is a user-initiated action for recovering from sync issues.
   */
  const fullResync = useCallback(async (
    customBirthday?: number,
    opts?: {
      persistBirthday?: boolean;
      // A viewing key + fingerprint already obtained under one consent this operation. When present,
      // reuse it instead of calling the consent-gated getViewingKey again, so a migration rebuild does
      // not prompt the user a second time for the same credentials.
      credentials?: { viewingKey: string; seedFingerprint: string };
    },
  ): Promise<boolean> => {
    if (!installedSnap) {
      dispatch({ type: 'set-error', payload: new Error('Snap not installed') });
      return false;
    }
    if (state.syncInProgress) {
      dispatch({ type: 'set-error', payload: new Error('Sync already in progress') });
      return false;
    }

    _fullResyncActive = true;
    dispatch({ type: 'set-sync-in-progress', payload: true });

    try {
      // 1. Get the stored birthday from snap state
      const snapState = (await invokeSnap({
        method: 'getSnapStete',
      })) as SnapState | null;

      // Use custom birthday if provided, otherwise fall back to stored value.
      // Clamped to >= NU5 so a bad value can't trigger a scan from near genesis.
      const birthdayBlock = clampBirthdayToNU5(
        customBirthday ?? (snapState?.webWalletSyncStartBlock
          ? Number(snapState.webWalletSyncStartBlock)
          : undefined),
      );

      // Save the new birthday to snap state if a custom one was provided, unless the caller opts out
      // (the migration rebuild scans from a recent switch height but must NOT overwrite the stored
      // legacy origin, which legacy recovery still needs).
      if (customBirthday && opts?.persistBirthday !== false) {
        await updateSnapState({ webWalletSyncStartBlock: String(customBirthday) });
      }

      // 2. Get credentials from snap (viewing key + account identifier, one consent) — or reuse the
      // credentials the caller already obtained under a single consent for this same operation.
      const { viewingKey, seedFingerprint: seedFingerprintHex } =
        opts?.credentials ??
        ((await invokeSnap({
          method: 'getViewingKey',
        })) as { viewingKey: string; seedFingerprint: string });
      // NOTE: the wallet identity is committed only AFTER the fresh wallet is synced and persisted
      // (step 7). During a v1 → v2 migration this call re-derives the v2 key, and flipping the stored
      // identity before the new wallet exists would strand the old wallet on disk under a new lookup
      // key. Committing them together keeps reads/writes consistent through the transition.

      const seedFingerprint = SeedFingerprint.from_bytes(
        new Uint8Array(
          (seedFingerprintHex.match(/.{1,2}/g) || []).map((byte: string) =>
            parseInt(byte, 16),
          ),
        ),
      );

      // 3. Create fresh wallet in LOCAL variable — old wallet stays in React state + IndexedDB
      console.info('Full resync: Creating fresh wallet (old wallet preserved as fallback)');
      const freshWallet = new WebWallet(
        NETWORK,
        LIGHTWALLETD_PROXY,
        MIN_CONFIRMATIONS_TRUSTED,
        MIN_CONFIRMATIONS_UNTRUSTED,
        null,
      );

      // 4. Re-import the account with retry (makes GetTreeState gRPC call)
      console.info(`Full resync: Re-importing account with birthday ${birthdayBlock}`);
      const accountId = await withRetry(
        () => freshWallet.create_account_ufvk('account-0', viewingKey, seedFingerprint, 0, birthdayBlock),
        { label: 'create_account_ufvk', retries: 3, baseDelay: 2000 },
      );

      // 5. Sync from birthday in a loop — each sync() makes incremental progress
      //    The Rust WASM wallet resumes from where it left off on each call.
      //    With many blocks to scan, one sync() call can't finish before the
      //    lightwalletd proxy drops the connection, so we keep calling it.
      console.info('Full resync: Starting sync from birthday');
      const SYNC_ROUND_DELAY = 2000; // ms between rounds to let proxy recover
      let consecutiveFailures = 0;
      const MAX_CONSECUTIVE_FAILURES = 4;
      // Only a confirmed catch-up to the tip counts as success. Exhausting the rounds below the tip,
      // or a final transient failure, must NOT be reported as a completed resync.
      let reachedTip = false;

      for (let round = 1; round <= MAX_SYNC_ROUNDS; round++) {
        try {
          console.info(`Full resync: sync round ${round}/${MAX_SYNC_ROUNDS}`);
          await freshWallet.sync();
          consecutiveFailures = 0;

          // Check if fully synced
          const summary = await freshWallet.get_wallet_summary();
          const chainTip = Number(await freshWallet.get_latest_block());
          const scannedHeight = summary?.fully_scanned_height ?? 0;

          console.info(`Full resync: scanned to ${scannedHeight} / ${chainTip}`);

          if (scannedHeight >= chainTip - 2) {
            console.info('Full resync: Fully synced');
            reachedTip = true;
            break;
          }

          // Not done yet — pause before next round
          if (round < MAX_SYNC_ROUNDS) {
            await new Promise(r => setTimeout(r, SYNC_ROUND_DELAY));
          }
        } catch (syncErr) {
          consecutiveFailures++;
          console.debug(`Full resync: sync round ${round} failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}):`, syncErr);

          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            throw syncErr; // give up after too many consecutive failures
          }

          // Back off longer after failures
          const backoff = SYNC_ROUND_DELAY * Math.pow(2, consecutiveFailures - 1);
          console.debug(`Full resync: backing off ${backoff}ms before retry`);
          await new Promise(r => setTimeout(r, backoff));
        }
      }

      // Report completion only after a fresh summary confirms the tip was reached. If the rounds were
      // exhausted below the tip (or ended on a transient failure), keep the OLD wallet in state and
      // IndexedDB and return false, so a caller relying on completion (e.g. the migration switch)
      // retains its recovery state and retries rather than treating a partial sync as done.
      if (!reachedTip) {
        const check = await freshWallet.get_wallet_summary();
        const tip = Number(await freshWallet.get_latest_block());
        const scanned = check?.fully_scanned_height ?? 0;
        if (!(tip > 0 && scanned >= tip - 2)) {
          console.warn(
            `Full resync: did not reach the tip (scanned ${scanned} / ${tip}); old wallet preserved`,
          );
          return false;
        }
      }

      // 6. SUCCESS — now swap the fresh wallet into state and IndexedDB
      console.info('Full resync: Sync succeeded, swapping wallet into state');
      dispatch({ type: 'set-web-wallet', payload: freshWallet });
      dispatch({ type: 'set-active-account', payload: accountId });

      const summary = await freshWallet.get_wallet_summary();
      if (summary) {
        dispatch({ type: 'set-summary', payload: summary });

        // Cache balance in snap state — force update after full resync
        if (summary.account_balances?.length > 0) {
          const [, balanceReport] = summary.account_balances[0];
          await cacheBalanceInSnap(balanceReport, true);
        }
      }

      const chainHeight = await freshWallet.get_latest_block();
      if (chainHeight) {
        dispatch({ type: 'set-chain-height', payload: chainHeight });
      }

      // 7. Persist — overwrites old data (no need to del() first), then commit the wallet identity in
      // the same step so durable records are scoped to the now-persisted wallet, never to an identity
      // whose wallet isn't on disk yet (see the note at step 2).
      const bytes = await freshWallet.db_to_bytes();
      await set('wallet', bytes);
      await setWalletIdentity(seedFingerprintHex);

      console.info('Full resync: Complete');
      return true;
    } catch (err: unknown) {
      // FAILURE — old wallet remains in state + IndexedDB, user sees last known balances
      console.error('Full resync failed (old wallet preserved):', err);
      dispatch({ type: 'set-error', payload: String(err) });
      return false;
    } finally {
      _fullResyncActive = false;
      dispatch({ type: 'set-sync-in-progress', payload: false });
    }
  }, [installedSnap, state.syncInProgress, invokeSnap, dispatch, updateSnapState, cacheBalanceInSnap]);

  /**
   * Recovers the wallet from snap credentials when IndexedDB data is empty or incompatible.
   * This is used for auto-recovery when the snap is reinstalled or upgraded.
   *
   * Key insight: Snap credentials (viewing key, seed fingerprint) are derived from
   * MetaMask's BIP44 seed - they survive reinstallation.
   */
  const recoverWallet = useCallback(async () => {
    if (!state.webWallet) {
      throw new Error('Wallet not initialized');
    }

    console.info('Auto-recovery: Attempting to recover wallet from snap credentials');

    // 1. Get credentials from snap (viewing key + account identifier, one consent)
    const { viewingKey, seedFingerprint: seedFingerprintHex } =
      (await invokeSnap({ method: 'getViewingKey' })) as {
        viewingKey: string;
        seedFingerprint: string;
      };
    // Scope any durable broadcast record to this wallet's identity.
    await setWalletIdentity(seedFingerprintHex);

    const seedFingerprint = SeedFingerprint.from_bytes(
      new Uint8Array(
        (seedFingerprintHex.match(/.{1,2}/g) || []).map((byte: string) =>
          parseInt(byte, 16),
        ),
      ),
    );

    // 2. Resolve the birthday from the EARLIEST trustworthy saved value, so a pre-upgrade deposit
    // isn't skipped: Snap state and the IndexedDB mirror can each survive when the other is lost
    // (snap reinstall vs. cleared site data), so take the minimum of whichever are present. With
    // neither present, this is a RECOVERY path (the Snap is installed and this account's data was
    // lost), so scan conservatively from NU5 when there is any sign of a prior wallet — only a
    // wallet with no history at all falls back to the latest block.
    const snapState = (await invokeSnap({ method: 'getSnapStete' })) as SnapState | null;
    const fromSnap = Number(snapState?.webWalletSyncStartBlock);
    const fromIdb = Number(await get('birthdayBlock'));
    // Reaching recovery with a stored wallet blob still present means that blob could not be loaded
    // (an incompatible/old-format database) — itself evidence of prior use, so don't treat the wallet
    // as new and start from the tip.
    const hadStoredWallet = (await get('wallet')) != null;
    const snapBirthday =
      Number.isFinite(fromSnap) && fromSnap > 0 ? fromSnap : undefined;
    const idbBirthday =
      Number.isFinite(fromIdb) && fromIdb > 0 ? fromIdb : undefined;
    const hasPriorActivity =
      snapState?.lastKnownBalance != null ||
      snapState?.derivationVersion === 2 ||
      hadStoredWallet;
    const birthdayBlock: number = resolveRebuildBirthday({
      snapBirthday,
      idbBirthday,
      hasPriorActivity,
      latestBlock: Number(await state.webWallet.get_latest_block()),
    });

    // No prior-use signal AND no saved birthday means we started at the tip but cannot tell a genuinely
    // new wallet from a returning one whose local data was wiped. Flag it (persisted, so it survives a
    // reload) so the UI can offer a conservative full-history rescan rather than assuming it is new.
    await setUncertainRecovery(
      !hasPriorActivity &&
        snapBirthday === undefined &&
        idbBirthday === undefined,
    );

    // Persist the resolved birthday back to both stores so the other side is repopulated.
    await updateSnapState({ webWalletSyncStartBlock: String(birthdayBlock) });
    await set('birthdayBlock', String(birthdayBlock)).catch(() => undefined);

    // 3. Create account with recovered credentials
    const accountId = await state.webWallet.create_account_ufvk(
      'account-0',
      viewingKey,
      seedFingerprint,
      0,
      birthdayBlock,
    );

    dispatch({ type: 'set-active-account', payload: accountId });

    // 4. Sync state and persist (skip balance cache — wallet hasn't synced, balance is 0)
    await syncStateWithWallet({ skipBalanceCache: true });
    await flushDbToStore();

    console.info('Auto-recovery: Wallet recovered successfully');
  }, [state.webWallet, invokeSnap, dispatch, syncStateWithWallet, flushDbToStore, updateSnapState, setUncertainRecovery]);

  // Rebuild from NU5 (the earliest block shielded funds can exist) and persist that birthday, so a
  // returning wallet that was indistinguishable from a new one recovers its full history. Clears the
  // uncertain-recovery flag once the rebuild succeeds.
  const conservativeRescan = useCallback(async () => {
    const ok = await fullResync(NU5_ACTIVATION, { persistBirthday: true });
    if (ok) await setUncertainRecovery(false);
  }, [fullResync, setUncertainRecovery]);

  // Re-hydrate the ambiguous-recovery offer from durable storage after a reload, where the wallet is
  // loaded from stored bytes without re-running connect/recover. Call once the wallet is ready.
  const rehydrateUncertainRecovery = useCallback(async () => {
    if (await getUncertainRecoveryFlag())
      dispatch({ type: 'set-uncertain-recovery', payload: true });
  }, [dispatch]);

  return {
    getAccountData,
    triggerRescan,
    flushDbToStore,
    flushDbToStoreOrThrow,
    reconcilePendingBroadcast,
    syncStateWithWallet,
    connectWebZjsSnap,
    fullResync,
    recoverWallet,
    conservativeRescan,
    rehydrateUncertainRecovery,
  };
}
