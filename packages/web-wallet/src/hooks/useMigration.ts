import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pczt } from '@zcashcommunitygrants/webzjs-wallet';
import { provePcztInWorker } from '../workers/proverClient';
import { Buffer } from 'buffer';
import { useWebZjsContext } from '../context/WebzjsContext';
import { useMetaMaskContext } from '../context/MetamaskContext';
import { useInvokeSnap } from './snaps/useInvokeSnap';
import { useWebZjsActions } from './useWebzjsActions';
import useBalance from './useBalance';
import { SnapState } from '../types/snap';
import {
  evaluateMigrationPreflight,
  classifySweepStatus,
  classifyPostSweep,
  isBelowFeeError,
  type MigrationPreflightFacts,
} from '../utils/migrationPreflight';
import { zatsToZec } from '../utils/zatsToZec';
import type { AccountBalanceReport } from '../utils/balanceDerivation';
import { withSendLock } from '../utils/sendLock';
import {
  persistPendingBroadcast,
  clearPendingBroadcast,
  getPendingMigrationTxid,
  setPendingMigrationTxid,
  delPendingMigrationTxid,
  getPostSwitchResync,
  setPostSwitchResync,
  delPostSwitchResync,
  getPostSwitchBirthday,
  delPostSwitchBirthday,
  recordSwitchHeight,
  isPostSwitchBirthdayUncertain,
  clearPostSwitchBirthdayUncertain,
  getWalletIdentity,
  setMigrationScopeFp,
  addMigrationParticipant,
  delMigrationScopeFp,
} from '../utils/pendingBroadcast';
import { assertNoOutstandingSend } from '../utils/settlePendingBroadcasts';

// Below this (the dust/marginal-fee floor) a note cannot be swept, so a tiny residual is
// expected and must not block the switch; anything above means spendable funds remain.
const MIGRATION_DUST_THRESHOLD_ZATS = 5_000;

/** The wallet could not build a transaction because this balance does not cover its fee. */
class BelowFeeError extends Error {
  constructor(readonly pool: 'shielded' | 'transparent') {
    super(`The ${pool} balance does not cover the network fee.`);
  }
}

function rethrowBuildError(e: unknown, pool: BelowFeeError['pool']): never {
  throw isBelowFeeError(e) ? new BelowFeeError(pool) : e;
}

// How long to wait for the sweep to be mined before giving up (the switch can still
// be finished later via `finishSwitching`). Poll roughly every 8s. Budget set for
// NU7's 25s blocks, where tx expiry arrives sooner in wall-clock (~17 min).
const MINED_POLL_MS = 8_000;
const MINED_MAX_ATTEMPTS = 120; // ~16 minutes

export enum MigrationStatus {
  IDLE = 'Idle',
  PREPARING = 'Preparing migration',
  SHIELDING = 'Shielding transparent funds',
  AWAITING_SHIELD = 'Waiting for shielded funds to confirm',
  CREATING = 'Building migration transaction',
  SIGNING = 'Signing with your current key',
  PROVING = 'Proving transaction',
  SENDING = 'Moving your funds',
  CONFIRMING = 'Waiting for the transaction to confirm',
  STAMPING = 'Switching to the portable account',
  RESYNCING = 'Refreshing your wallet',
  DONE = 'Migration complete',
  ERROR = 'Migration failed',
  // The recorded sweep mined but spendable funds remain; a fresh follow-up sweep is needed
  // before the switch. Distinct from ERROR so the UI offers a new sweep, not a dead-end retry.
  PARTIAL_SWEEP = 'A follow-up sweep is needed',
}

interface IUseMigration {
  migrateToPortable: () => Promise<void>;
  finishSwitching: () => Promise<void>;
  migrationStatus: MigrationStatus;
  migrationError: string | null;
  /** Advisory shown before migrating (e.g. an unshieldable transparent residual). */
  migrationWarning: string | null;
  /** True when nothing can be moved (empty or dust only), so switching sends no transaction. */
  switchWithoutSweep: boolean;
  /** True if a sweep was broadcast but the switch to v2 hasn't been committed yet. */
  hasPendingMigration: boolean;
}

/**
 * One-time v1 → v2 sweep: move the balance to the portable address, wait for ≥1
 * confirmation, then commit the switch. The txid is persisted so it can be resumed.
 */
export const useMigration = (): IUseMigration => {
  const { state } = useWebZjsContext();
  const invokeSnap = useInvokeSnap();
  const { flushDbToStoreOrThrow, fullResync, getAccountData } =
    useWebZjsActions();
  const { refreshSnapState } = useMetaMaskContext();
  const {
    shieldedBalance,
    unshieldedBalance,
    shieldedDust,
    totalPending,
    isCached,
    loading: balanceLoading,
  } = useBalance();

  const [migrationStatus, setMigrationStatus] = useState<MigrationStatus>(
    MigrationStatus.IDLE,
  );
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [hasPendingMigration, setHasPendingMigration] = useState(false);

  // Advisory shown next to the migrate button before the user acts (e.g. an unshieldable
  // transparent residual that will stay in the legacy account). Derived from the same
  // preflight the sweep runs, so what the user sees matches what will happen.
  // Balances the wallet refused to build a transaction for because they can't cover its fee (many tiny
  // inputs cost more than the minimum). They count as dust until the balance changes.
  const [belowFee, setBelowFee] = useState<{
    shielded: number | null;
    transparent: number | null;
  }>({ shielded: null, transparent: null });

  const evaluateBalances = useCallback(
    (facts: MigrationPreflightFacts) =>
      evaluateMigrationPreflight({
        ...facts,
        transparentUneconomic: facts.unshieldedBalance === belowFee.transparent,
        shieldedUneconomic: facts.shieldedBalance === belowFee.shielded,
      }),
    [belowFee],
  );

  const preflight = useMemo(
    () =>
      evaluateBalances({
        balanceLoading,
        isCached,
        totalPending,
        unshieldedBalance,
        shieldedBalance,
        shieldedDust,
      }),
    [
      evaluateBalances,
      balanceLoading,
      isCached,
      totalPending,
      unshieldedBalance,
      shieldedBalance,
      shieldedDust,
    ],
  );

  // Mirror the pending marker into Snap state so it survives clearing site data (which wipes
  // IndexedDB) and a reload on the same device can still finish the switch. Uses the dedicated
  // setPendingMigration op (the general setSnapState path cannot write the marker); a non-null
  // txid is only accepted after the Snap approved the sweep (signMigration).
  const writePendingToSnap = async (txid: string | null): Promise<boolean> => {
    try {
      await invokeSnap({ method: 'setPendingMigration', params: { txid } });
      return true;
    } catch (e) {
      // Snap unavailable — the IndexedDB marker still covers the common path. A dropped non-null
      // write is reconciled by ensureSnapMarker before the switch (completeMigration needs it).
      console.warn('Migration: could not mirror pending marker to Snap', e);
      return false;
    }
  };

  // completeMigration refuses to switch unless the Snap holds the marker. If an earlier write was
  // dropped (Snap briefly unavailable) the IDB marker still drives resume, so re-write and verify
  // the Snap marker here before switching, rather than hit a confusing "no recorded sweep" refusal.
  const ensureSnapMarker = async (txid: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const s = (await invokeSnap({
          method: 'getSnapStete',
        })) as SnapState | null;
        if (s?.pendingMigrationTxid === txid) return true;
        await invokeSnap({ method: 'setPendingMigration', params: { txid } });
      } catch (e) {
        console.warn('Migration: Snap marker write/verify failed, retrying', e);
      }
    }
    try {
      const s = (await invokeSnap({
        method: 'getSnapStete',
      })) as SnapState | null;
      return s?.pendingMigrationTxid === txid;
    } catch {
      return false;
    }
  };

  // A migration is "pending" (retry control stays visible) while EITHER a sweep still awaits its
  // switch OR a committed switch still owes its browser rebuild. Derive the flag from both markers so
  // clearing just the sweep txid at switch time does not hide the control before the rebuild succeeds.
  const refreshPendingFlag = async (): Promise<void> => {
    const txid = await getPendingTxid();
    const postSwitch = await getPostSwitchResync();
    setHasPendingMigration(!!txid || postSwitch);
  };

  // Write the marker to both the IndexedDB mirror and the Snap, and report whether it is durably
  // recorded in at least one. The caller must keep the broadcast reservation (the only other durable
  // link to the sweep) until this is true, so a sweep can never end up with neither record.
  const setPendingTxid = async (txid: string): Promise<boolean> => {
    const idbOk = await setPendingMigrationTxid(txid);
    const snapOk = await writePendingToSnap(txid);
    setHasPendingMigration(true);
    return idbOk || snapOk;
  };

  // Clears only the sweep txid marker (both mirrors). Does NOT force the pending flag off — a switch
  // that has recorded a post-switch rebuild is still pending until that rebuild succeeds.
  const clearPendingTxid = async (): Promise<void> => {
    await delPendingMigrationTxid();
    await writePendingToSnap(null);
    await refreshPendingFlag();
  };

  // Snap state first (durable, per MetaMask account), then the IndexedDB mirror (fast local cache).
  const getPendingTxid = async (): Promise<string | undefined> => {
    try {
      const s = (await invokeSnap({ method: 'getSnapStete' })) as SnapState | null;
      if (s?.pendingMigrationTxid) return s.pendingMigrationTxid;
    } catch {
      /* fall through to idb */
    }
    return getPendingMigrationTxid();
  };

  // One-shot guard so the post-switch rebuild is auto-resumed at most once per mount.
  const autoResumedRef = useRef(false);

  // On mount, surface any in-flight migration so the UI can offer "Finish switching" — but drive the
  // prompt from the Snap-VERIFIED switch state, not a raw local marker: a marker left behind by an
  // already-completed rebuild (crash between wallet-persist and marker-cleanup) must NOT show a
  // permanent prompt. reconcileSnapSwitch returns 'owed' (genuine rebuild owed → prompt), 'completed'
  // (already rebuilt → it retires the stale markers, no prompt), or 'none'. Only in 'none' does a
  // lingering txid mean a genuine pre-switch sweep still awaiting its switch (which does prompt).
  useEffect(() => {
    (async () => {
      const switchState = await reconcileSnapSwitch();
      if (switchState === 'owed') {
        setHasPendingMigration(true);
        return;
      }
      if (switchState === 'completed') {
        setHasPendingMigration(false);
        return;
      }
      const txid = await getPendingTxid();
      setHasPendingMigration(!!txid);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeAccount = (): number | null =>
    state.activeAccount === null || state.activeAccount === undefined
      ? null
      : state.activeAccount;

  /**
   * Poll until the sweep `txid` is mined (≥1 confirmation). Throws if it expires or if
   * it hasn't confirmed within the time budget (the caller can retry via finishSwitching).
   */
  const waitForSweepMined = useCallback(
    async (account: number, txid: string): Promise<void> => {
      if (!state.webWallet) throw new Error('Wallet is not ready.');
      // Read-only polling: App.tsx background sync advances scanning; we just watch
      // the history rather than calling sync() ourselves and racing it.
      // Scan history in pages so the sweep is found even when later transactions have pushed it
      // past the first page (e.g. on a resume after many incoming txs).
      const findEntry = async (): Promise<
        { txid: string; status: string; confirmations: number } | undefined
      > => {
        const PAGE = 50;
        const MAX_PAGES = 6; // up to 300 rows; the sweep is recent, so this is ample headroom
        for (let page = 0; page < MAX_PAGES; page++) {
          const history = await state.webWallet!.get_transaction_history(
            account,
            PAGE,
            page * PAGE,
          );
          const txs = (history.transactions ?? []) as Array<{
            txid: string;
            status: string;
            confirmations: number;
          }>;
          const found = txs.find((t) => t.txid === txid);
          if (found) return found;
          if (txs.length < PAGE) break; // no more history
        }
        return undefined;
      };

      for (let attempt = 0; attempt < MINED_MAX_ATTEMPTS; attempt++) {
        try {
          const entry = await findEntry();
          const sweepState = classifySweepStatus(entry);
          if (sweepState === 'expired') {
            // Clear only THIS expired sweep's txid marker so "migrate again" starts a fresh sweep.
            // Deliberately keep the earliest switch-height birthday and the scope pin: an EARLIER sweep
            // in this migration may already have mined into the portable account, and discarding the
            // earliest height would make a later retry's rebuild scan past those funds. The earliest is
            // cleared only on a successful rebuild (over-scanning on a truly abandoned migration is the
            // safe direction — it never hides funds).
            await clearPendingTxid();
            throw new Error(
              'The migration transaction expired before it was mined. Your ' +
                'funds are still in your legacy account — please migrate again.',
            );
          }
          if (sweepState === 'mined') {
            return;
          }
        } catch (e) {
          if (e instanceof Error && e.message.includes('expired')) throw e;
          console.warn('Migration: could not read tx history while waiting', e);
        }
        await new Promise((r) => setTimeout(r, MINED_POLL_MS));
      }
      throw new Error(
        'Timed out waiting for the migration to confirm. It may still confirm on ' +
          'its own — use "Finish switching" shortly to complete the switch.',
      );
    },
    [state.webWallet],
  );

  // Poll until nothing is pending, i.e. the freshly shielded funds have reached the
  // confirmation depth that makes them spendable — the sweep (which must move everything)
  // would otherwise fail on the not-yet-spendable note.
  const waitForNoPending = useCallback(async (): Promise<void> => {
    if (!state.webWallet) throw new Error('Wallet is not ready.');
    for (let attempt = 0; attempt < MINED_MAX_ATTEMPTS; attempt++) {
      try {
        const summary = await state.webWallet.get_wallet_summary();
        const report = summary?.account_balances?.[0]?.[1] as
          | AccountBalanceReport
          | undefined;
        const pending =
          (report?.pending_change || 0) + (report?.pending_spendable || 0);
        if (report && pending === 0) return;
      } catch (e) {
        console.warn('Migration: could not read balance while waiting', e);
      }
      await new Promise((r) => setTimeout(r, MINED_POLL_MS));
    }
    throw new Error(
      'Timed out waiting for the shielded funds to confirm. Try migrating again ' +
        'once your balance shows no pending amount.',
    );
  }, [state.webWallet]);

  // Shield the legacy transparent balance into the legacy account's own shielded pool, then
  // wait until it is mined and spendable. Runs before the sweep so those funds are moved too.
  const shieldLegacyTransparent = useCallback(
    async (account: number): Promise<void> => {
      if (!state.webWallet) throw new Error('Wallet is not ready.');
      setMigrationStatus(MigrationStatus.SHIELDING);

      // Held until the shield is broadcast, not until it mines, so no other tab can build a
      // transaction in between. Throws (nothing sent) if one is already active.
      const shieldTxid = await withSendLock(async () => {
        // Heal and clear any durable broadcast record first; refuse if an ordinary send is still
        // outstanding, so this shield can't spend notes a pending payment already spent.
        await assertNoOutstandingSend(state.webWallet!, flushDbToStoreOrThrow);
        const accountData = await getAccountData();
        const pczt = await state
          .webWallet!.pczt_shield(account)
          .catch((e) => rethrowBuildError(e, 'transparent'));

        // Signed as an ordinary transaction (not the migration RPC): the destination is the
        // legacy account's own shielded address, not the portable account.
        const pcztHexTring = Buffer.from(pczt.serialize()).toString('hex');
        const signedHex = (await invokeSnap({
          method: 'signPczt',
          params: {
            pcztHexTring,
            signDetails: {
              recipient: accountData?.unifiedAddress ?? '',
              amount: zatsToZec(unshieldedBalance).toFixed(8),
            },
          },
        })) as string;
        const signedPczt = Pczt.from_bytes(
          new Uint8Array(Buffer.from(signedHex, 'hex')),
        );

        const provedPczt = Pczt.from_bytes(
          await provePcztInWorker(signedPczt.serialize()),
        );

        // Persist the proved shield durably before broadcasting, so an interrupted submit is
        // recovered on reload rather than lost; mirrors the ordinary send path.
        const reservationId = await persistPendingBroadcast(
          provedPczt.serialize(),
          account,
          'shield',
        );
        let outcome: { status: string; txid: string; reason?: string };
        try {
          outcome = (await state.webWallet!.pczt_send(provedPczt)) as {
            status: string;
            txid: string;
            reason?: string;
          };
        } catch (sendErr) {
          await clearPendingBroadcast(reservationId).catch(() => undefined);
          throw sendErr;
        }
        try {
          await flushDbToStoreOrThrow();
          await clearPendingBroadcast(reservationId).catch(() => undefined);
        } catch (flushErr) {
          console.error(
            'Migration: DB flush failed after shield; recovery record retained',
            flushErr,
          );
        }

        if (outcome.status === 'broadcast_failed') {
          // Stored and possibly on-chain: rebroadcast (idempotent) rather than abandon it.
          console.warn('Migration: shield broadcast failed, may be on-chain:', outcome.reason);
          try {
            await state.webWallet!.rebroadcast_transaction(
              new Uint8Array(Buffer.from(outcome.txid, 'hex')),
            );
          } catch (e) {
            console.warn('Migration: shield rebroadcast attempt failed:', e);
          }
        }
        return outcome.txid;
      });

      // Wait for the shield to mine and then for the shielded note to become spendable.
      setMigrationStatus(MigrationStatus.AWAITING_SHIELD);
      await waitForSweepMined(account, shieldTxid);
      await waitForNoPending();
    },
    [
      state.webWallet,
      invokeSnap,
      getAccountData,
      flushDbToStoreOrThrow,
      unshieldedBalance,
      waitForSweepMined,
      waitForNoPending,
    ],
  );

  /**
   * With the sweep mined, commit the v1 → v2 switch: confirm in the Snap, clear the
   * pending marker, then re-import onto v2 and refresh. Safe to call more than once.
   */
  // Fresh confirmed shielded balance (sapling + orchard + ironwood, in zatoshis) of the
  // active legacy account, read straight from the wallet so the pre-switch guard reflects the
  // current chain state rather than possibly-stale React balance state.
  // Returns null when the balance can't be read (no wallet, missing report, or a failed query):
  // the caller must fail closed and never commit the one-way switch on an unverifiable balance.
  const legacySpendableShielded = useCallback(async (): Promise<
    number | null
  > => {
    if (!state.webWallet) return null;
    try {
      const summary = await state.webWallet.get_wallet_summary();
      const report = summary?.account_balances?.[0]?.[1] as
        | AccountBalanceReport
        | undefined;
      if (!report) return null;
      return (
        (report.sapling_balance || 0) +
        (report.orchard_balance || 0) +
        (report.ironwood_balance || 0)
      );
    } catch (e) {
      console.warn('Migration: could not read legacy balance before switch', e);
      return null;
    }
  }, [state.webWallet]);

  // The preflight's facts read straight from the wallet, or null if they can't be relied on: the switch
  // must not be made on a balance that is missing blocks.
  const readLiveFacts =
    useCallback(async (): Promise<MigrationPreflightFacts | null> => {
      if (!state.webWallet) return null;
      try {
        const summary = await state.webWallet.get_wallet_summary();
        const report = summary?.account_balances?.[0]?.[1] as
          | AccountBalanceReport
          | undefined;
        if (
          !summary ||
          !report ||
          !(summary.chain_tip_height > 0) ||
          !(summary.fully_scanned_height >= summary.chain_tip_height - 2)
        ) {
          return null;
        }
        return {
          balanceLoading: false,
          isCached: false,
          totalPending:
            (report.pending_change || 0) + (report.pending_spendable || 0),
          unshieldedBalance: report.unshielded_balance || 0,
          shieldedDust: report.shielded_dust || 0,
          shieldedBalance:
            (report.sapling_balance || 0) +
            (report.orchard_balance || 0) +
            (report.ironwood_balance || 0),
        };
      } catch (e) {
        console.warn('Migration: could not read live balances', e);
        return null;
      }
    }, [state.webWallet]);

  // Retire this migration's local markers (resolved through its own scope pointer): the resync marker,
  // the switch-height birthday, its uncertainty flag, and the scope record itself. Ownership-checked in
  // the helpers, so another wallet's migration is never touched.
  const clearMigrationMarkers = useCallback(async (): Promise<void> => {
    await delPostSwitchResync();
    await delPostSwitchBirthday();
    await clearPostSwitchBirthdayUncertain();
    await delMigrationScopeFp();
  }, []);

  // Rebuild the browser wallet onto the portable (v2) account and confirm it took effect. The Snap
  // is already on v2 by this point, so fullResync re-imports from the v2 viewing key and only reports
  // success once that fresh wallet is synced and persisted to IndexedDB — i.e. the portable account
  // is now stored as the active wallet. The post-switch marker is cleared only on that success, so an
  // interrupted refresh resumes instead of leaving the stale legacy wallet in place.
  // THE single completion handler for the post-switch rebuild — used by commitSwitch, finishSwitching
  // and the auto-resume effect alike, so every path reports the same terminal state. Rebuilds onto v2
  // from the earliest switch-height birthday (so an earlier partial sweep's funds aren't scanned past)
  // without persisting it as the wallet birthday (the legacy origin must stay intact for legacy
  // recovery). fullResync swaps the fresh wallet in and reports success only once a fresh summary shows
  // the tip is reached. On failure every marker is kept and the pending flag held true, so the retry
  // control stays visible and the switch is finished later; only a true success clears the markers,
  // the pinned migration scope, and the flag, and transitions to DONE.
  const resyncOntoPortable = useCallback(async (): Promise<boolean> => {
    setMigrationStatus(MigrationStatus.RESYNCING);
    // Everything that can throw is guarded so RESYNCING is never left active on an unexpected error:
    // any throw becomes the recoverable ERROR path, which keeps the switch pending for a retry.
    try {
      // The Snap is already on v2, so its viewing key now identifies the PORTABLE participant. Fetch it
      // ONCE (one consent) and both (a) record the portable participant before fullResync flips the
      // browser identity — so the markers stay resolvable once active becomes portable — and (b) hand
      // the same credentials to fullResync, so the rebuild does not prompt for the viewing key again.
      const credentials = (await invokeSnap({
        method: 'getViewingKey',
      })) as { viewingKey: string; seedFingerprint: string };
      if (credentials?.seedFingerprint) {
        // Stop BEFORE fullResync swaps the active wallet if the portable fingerprint already belongs to a
        // different migration: rebuilding onto a scope that won't resolve this account's markers would
        // strand the switch. Funds are already in the portable account, so this is a recoverable stop.
        const attached = await addMigrationParticipant(credentials.seedFingerprint);
        if (!attached) {
          setHasPendingMigration(true);
          setMigrationError(
            'Your funds are in your portable account, but it could not be safely linked to this ' +
              'migration. Reconnect MetaMask and use "Finish switching" — do not migrate again.',
          );
          setMigrationStatus(MigrationStatus.ERROR);
          return false;
        }
      }

      // Use the recorded earliest switch height, UNLESS it was flagged uncertain (a failed record) — in
      // which case fall back to a conservative scan (undefined → fullResync scans from the stored origin)
      // rather than risk trusting a height that could sit after an earlier mined sweep.
      const switchBirthday = (await isPostSwitchBirthdayUncertain())
        ? undefined
        : await getPostSwitchBirthday();
      const ok = await fullResync(switchBirthday, {
        persistBirthday: false,
        credentials,
      });
      if (!ok) {
        // A switch is owed until the rebuild succeeds — force the flag true (don't rely on a marker
        // that may have failed to write) so the retry control cannot disappear on a failed rebuild.
        setHasPendingMigration(true);
        setMigrationError(
          'The switch to your portable account is recorded, but refreshing your ' +
            'wallet did not finish. Use "Finish switching" to complete it — do not migrate again.',
        );
        setMigrationStatus(MigrationStatus.ERROR);
        return false;
      }
      // Clear the markers (still under the pinned migration scope) before dropping the scope pin.
      await clearMigrationMarkers();
      await refreshSnapState();
      setHasPendingMigration(false);
      setMigrationStatus(MigrationStatus.DONE);
      return true;
    } catch (e) {
      console.error('Migration: post-switch rebuild threw', e);
      setHasPendingMigration(true);
      setMigrationError(
        'The switch to your portable account is recorded, but refreshing your ' +
          'wallet did not finish. Use "Finish switching" to complete it — do not migrate again.',
      );
      setMigrationStatus(MigrationStatus.ERROR);
      return false;
    }
  }, [fullResync, refreshSnapState, invokeSnap, clearMigrationMarkers]);

  const commitSwitch = useCallback(async (sweepTxid: string): Promise<void> => {
    // The switch is one-way and afterwards the wallet watches only the portable account, so
    // confirm the legacy account is actually empty first. The sweep itself refuses to leave
    // spendable funds behind; this also catches funds that arrived after it was built.
    const remaining = await legacySpendableShielded();
    const decision = classifyPostSweep(remaining, MIGRATION_DUST_THRESHOLD_ZATS);
    if (decision === 'unverifiable') {
      // Couldn't confirm the legacy account is empty — refuse the one-way switch rather than
      // risk stranding funds. Keep the marker so "Finish switching" can retry once synced.
      setMigrationError(
        'Could not verify your legacy account balance, so the switch was stopped. Wait for ' +
          'your wallet to finish syncing, then use "Finish switching".',
      );
      setMigrationStatus(MigrationStatus.ERROR);
      return;
    }
    if (decision === 'partial-sweep') {
      // The recorded sweep mined but spendable funds remain. That sweep is done — clear its
      // marker so the next attempt builds a FRESH follow-up sweep instead of resuming it, and
      // surface a distinct state (not a dead-end ERROR that would just repeat the same tx).
      await clearPendingTxid();
      setMigrationError(
        `Your legacy account still holds about ${zatsToZec(remaining ?? 0)} ZEC of spendable ` +
          'funds (they arrived after the sweep was built). The switch was stopped so they are ' +
          'not hidden — run the migration again to sweep them, then switch.',
      );
      setMigrationStatus(MigrationStatus.PARTIAL_SWEEP);
      return;
    }

    // completeMigration refuses unless the Snap holds the marker. Bind the check to the exact sweep
    // that was waited on and mined (passed in), not a re-read of the independently mutable marker,
    // and re-write/verify it (an earlier mirror may have been dropped). Funds are already safely in
    // v2, so on failure we stop with a recoverable message rather than a confusing refusal.
    if (!(await ensureSnapMarker(sweepTxid))) {
      setMigrationError(
        'Could not confirm the migration with your wallet extension. Your funds are safe in your ' +
          'portable account — reconnect MetaMask and use "Finish switching".',
      );
      setMigrationStatus(MigrationStatus.ERROR);
      return;
    }

    setMigrationStatus(MigrationStatus.STAMPING);
    // Pass the exact sweep txid so the Snap commits only if the marker is still THIS transaction both
    // before and after the consent dialog — a concurrent write that swaps in a different valid txid
    // is rejected rather than silently switched.
    const stamped = (await invokeSnap({
      method: 'completeMigration',
      params: { expectedTxid: sweepTxid },
    })) as boolean;
    if (!stamped) {
      // User declined the final confirmation. Funds are already in the portable
      // account; keep the pending marker so they can finish the switch later.
      setMigrationError(
        'Your funds are in your portable account, but the switch was not ' +
          'confirmed. Use "Finish switching" to complete it — do not migrate again.',
      );
      setMigrationStatus(MigrationStatus.ERROR);
      return;
    }

    // The Snap is now on v2 but the browser still holds the legacy wallet. Record that a post-switch
    // rebuild is owed BEFORE touching anything else, so a crash here still resumes onto v2 instead of
    // restoring the stale legacy wallet on the next load. Keep the pending flag true throughout so the
    // retry control stays visible until the rebuild actually succeeds (resyncOntoPortable owns that).
    if (!(await setPostSwitchResync())) {
      // The durable owed-rebuild marker could not be written. Don't silently proceed as if it were:
      // finish the rebuild now (the common case still completes), but a crash before it does may need
      // a manual "Finish switching". The in-memory pending flag keeps the control available meanwhile.
      console.error(
        'Migration: could not persist the post-switch rebuild marker; completing the rebuild now',
      );
    }
    setHasPendingMigration(true);
    await clearPendingTxid();

    // The legacy account's recovery birthday is derived from the wallet's original scan start, not
    // recorded here: leftover funds can predate the switch, so recovery must scan from the origin.

    // resyncOntoPortable is the single completion handler: it sets DONE on success and ERROR (keeping
    // the switch pending) on failure, so there is nothing more to set here.
    await resyncOntoPortable();
  }, [
    state.webWallet,
    invokeSnap,
    resyncOntoPortable,
    legacySpendableShielded,
  ]);

  // Switch a legacy account with nothing movable (empty, or only dust) to v2 with no transaction. Lets a
  // first-time user adopt portable keys, and stops a tiny deposit from blocking the migration.
  const commitEmptySwitch = useCallback(async (): Promise<void> => {
    // The Snap cannot read balances, so decide again from live ones right before the one-way flip: funds
    // that arrived since the preflight must go through a real sweep, not be hidden by the switch.
    const live = await readLiveFacts();
    if (!live) {
      setMigrationError(
        'Could not verify your legacy account balance, so the switch was stopped. Wait for your ' +
          'wallet to finish syncing, then try again.',
      );
      setMigrationStatus(MigrationStatus.ERROR);
      return;
    }
    const decision = evaluateBalances(live);
    if (!decision.allowed || !decision.emptySwitch) {
      setMigrationError(
        decision.error ??
          `Your legacy account now holds about ${zatsToZec(live.shieldedBalance + live.unshieldedBalance).toFixed(8)} ` +
            'ZEC, which can be moved. The switch was stopped. Start the migration again to move it.',
      );
      setMigrationStatus(MigrationStatus.ERROR);
      return;
    }

    // Pin the marker scope to the current (legacy) identity and record a recent birthday BEFORE the
    // flip, so the post-switch rebuild onto v2 is resumable and scans from a recent height, not origin.
    await setMigrationScopeFp(await getWalletIdentity());
    await recordSwitchHeight(() => state.webWallet!.get_latest_block());

    setMigrationStatus(MigrationStatus.STAMPING);
    const stamped = (await invokeSnap({
      method: 'commitEmptySwitch',
      params: { residualZats: decision.residualZats },
    })) as boolean;
    if (!stamped) {
      // User declined the Snap confirmation. Nothing changed; let them retry via "Migrate".
      setMigrationError(
        'The switch to your portable account was not confirmed. Nothing was changed.',
      );
      setMigrationStatus(MigrationStatus.ERROR);
      return;
    }

    // The Snap is on v2 but the browser still holds the legacy wallet and owes a rebuild onto
    // v2. Record it durably before the rebuild so a crash here resumes onto v2 (same as the swept path).
    if (!(await setPostSwitchResync())) {
      console.error(
        'Empty switch: could not persist the post-switch rebuild marker; rebuilding now',
      );
    }
    setHasPendingMigration(true);

    // resyncOntoPortable is the single completion handler: DONE on success, recoverable ERROR (switch
    // kept pending) on failure. It rebuilds the browser onto the now-active v2 account.
    await resyncOntoPortable();
  }, [
    state.webWallet,
    invokeSnap,
    resyncOntoPortable,
    readLiveFacts,
    evaluateBalances,
  ]);

  // Authoritative recovery signal, independent of the local IndexedDB markers and of any cached sweep
  // txid: the Snap records the switch to v2 (per MetaMask account, survives cleared site data) AND the
  // legacy fingerprint it migrated FROM. A post-switch rebuild is owed iff the Snap is on v2 and the
  // browser's persisted wallet identity still equals that recorded legacy fingerprint — i.e. this exact
  // browser wallet is the migration's own legacy side and has not yet been rebuilt onto the portable
  // account. Requiring the match (rather than "any differing fingerprint") means an unrelated wallet is
  // never mistaken for the legacy side and rebuilt over. Consent-free: it reads only Snap state (no
  // viewing-key dialog), so ordinary v2 loads prompt nothing. Re-establishes the durable owed state
  // (scope pin + resync marker) in case the local markers were lost. Returns true when a switch is owed.
  const reconcileSnapSwitch =
    useCallback(async (): Promise<'owed' | 'completed' | 'none'> => {
      try {
        const s = (await invokeSnap({
          method: 'getSnapStete',
        })) as SnapState | null;
        if (s?.derivationVersion !== 2) return 'none';
        const browserIdentity = await getWalletIdentity();
        if (!browserIdentity) return 'none';
        // Ask the Snap to CLASSIFY this browser wallet against the recorded switch (consent-free; it
        // returns only which bucket the supplied fingerprint falls into, never a fingerprint):
        //  - 'legacy'  → this account's own legacy side, not yet rebuilt → a switch is owed.
        //  - 'portable' → this account already rebuilt onto v2 → any leftover marker is stale; retire
        //                 only this migration's own records. A POSITIVE portable match (not merely a
        //                 failed legacy match) is required before cleanup, so an unrelated wallet with a
        //                 stray marker is never cleaned up or rebuilt.
        //  - 'unrelated'/'none' → a different or no migration → do not touch its markers.
        const role = (await invokeSnap({
          method: 'migrationRole',
          params: { fingerprint: browserIdentity },
        })) as 'legacy' | 'portable' | 'unrelated' | 'none';
        if (role === 'legacy') {
          // Re-establish the owed state under the legacy fingerprint (local markers may have been lost).
          // The portable participant is added later by resyncOntoPortable, from its single viewing-key
          // fetch for the rebuild.
          await setMigrationScopeFp(browserIdentity);
          await setPostSwitchResync();
          return 'owed';
        }
        if (role === 'portable') {
          await clearMigrationMarkers();
          return 'completed';
        }
        return 'none';
      } catch (e) {
        console.warn(
          'Migration: could not reconcile Snap switch state on load',
          e,
        );
        return 'none';
      }
    }, [invokeSnap, clearMigrationMarkers]);

  // Auto-resume a committed-but-unfinished switch on load: when the Snap is already on v2 and only the
  // browser rebuild is owed (no sweep still awaiting mining), finish it without waiting for a click.
  // It needs no new consent or transaction — just the local rebuild — so completing it automatically
  // keeps the browser from lingering on the stale legacy wallet. Fires once per mount, wallet-ready.
  useEffect(() => {
    // Don't auto-resume while a migration is already running in this component (e.g. commitSwitch's
    // own resync swaps the wallet, which would otherwise re-trigger this effect and run a second,
    // concurrent rebuild). Only fire from a clean idle load.
    if (
      !state.webWallet ||
      autoResumedRef.current ||
      migrationStatus !== MigrationStatus.IDLE
    )
      return;
    (async () => {
      // Determine the authoritative switch state FIRST, BEFORE trusting any cached txid. The owed
      // decision ALWAYS goes through the Snap-verified pair check (reconcileSnapSwitch): a local resync
      // marker is never sufficient on its own, so a stale or wrong-account marker cannot route a rebuild
      // onto an unrelated account. reconcileSnapSwitch returns true only when the Snap confirms this
      // browser wallet is the migrated account's own legacy side.
      const owed = await reconcileSnapSwitch();
      const txid = await getPendingTxid();
      if (owed === 'owed') {
        // The switch is already committed, so a lingering local txid is a STALE pre-switch marker (its
        // sweep's switch is done). Clear it, or it would masquerade as a sweep still awaiting its switch
        // and keep the rebuild from running. Then finish the owed rebuild — no new consent or tx needed.
        if (txid) await clearPendingTxid();
        setHasPendingMigration(true);
        autoResumedRef.current = true;
        try {
          await resyncOntoPortable();
        } catch (e) {
          console.warn('Migration: auto-resume of post-switch rebuild failed', e);
        }
        return;
      }
      // Not owed: a lingering txid is a genuine pre-switch sweep still awaiting its switch, which needs
      // the user's completeMigration consent — that path waits for mining, so don't auto-resume here.
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.webWallet, migrationStatus, resyncOntoPortable, reconcileSnapSwitch]);

  // Resume an in-flight migration: wait for the recorded sweep to mine, then switch.
  const resume = useCallback(
    async (account: number, txid: string): Promise<void> => {
      setMigrationStatus(MigrationStatus.CONFIRMING);
      await waitForSweepMined(account, txid);
      await commitSwitch(txid);
    },
    [waitForSweepMined, commitSwitch],
  );

  const finishSwitching = useCallback(async (): Promise<void> => {
    setMigrationError(null);
    const account = activeAccount();
    if (account === null) {
      setMigrationError('No active account.');
      return;
    }
    // Determine the authoritative switch state FIRST, before trusting any cached txid. The owed
    // decision ALWAYS goes through the Snap-verified pair check: a local resync marker alone never
    // routes a rebuild (a stale/wrong-account marker must not rebuild onto an unrelated account).
    const postSwitch = await reconcileSnapSwitch();
    const txid = await getPendingTxid();
    if (postSwitch === 'owed') {
      // A lingering txid here is a STALE pre-switch marker (the switch already happened) — clear it so
      // it isn't retried as a pre-switch sweep (which would fail re-registering an already-consumed
      // approval), then finish only the owed rebuild via the single completion handler.
      if (txid) await clearPendingTxid();
      await resyncOntoPortable();
      return;
    }
    if (postSwitch === 'completed') {
      // This browser already rebuilt onto its portable account; reconcileSnapSwitch has retired the
      // stale markers. The switch is done — clear any stale txid, drop the prompt, and report DONE
      // instead of the misleading "no migration to finish".
      if (txid) await clearPendingTxid();
      setHasPendingMigration(false);
      setMigrationStatus(MigrationStatus.DONE);
      return;
    }
    if (!txid) {
      setMigrationError('There is no migration to finish.');
      return;
    }
    try {
      await resume(account, txid);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Finish switching failed:', error);
      setMigrationError(message);
      setMigrationStatus(MigrationStatus.ERROR);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resume, resyncOntoPortable, reconcileSnapSwitch, state.activeAccount]);

  const migrateToPortable = async (): Promise<void> => {
    setMigrationError(null);

    if (!state.webWallet) {
      setMigrationError('Wallet is not ready. Please wait for sync to finish.');
      return;
    }
    const account = activeAccount();
    if (account === null) {
      setMigrationError('No active account to migrate.');
      return;
    }

    // Resume instead of re-sweeping: if a sweep is already in flight, or the switch is recorded but
    // the browser rebuild is still owed, finishing is the right action (a second sweep would fail —
    // v1 is already empty). Route both through finishSwitching so a stray "Migrate" can't re-sweep.
    const pendingTxid = await getPendingTxid();
    const postSwitch = await getPostSwitchResync();
    if (pendingTxid || postSwitch) {
      await finishSwitching();
      return;
    }

    // Pre-flight checks for a clear reason instead of a raw Rust error. The Rust sweep
    // also enforces these, but a readable message here avoids a confusing failure.
    if (!preflight.allowed) {
      setMigrationError(preflight.error);
      return;
    }

    try {
      setMigrationStatus(MigrationStatus.PREPARING);

      // Nothing movable: flip straight to v2 with no sweep. Inside the try so an
      // unexpected throw still lands on the recoverable ERROR path.
      if (preflight.emptySwitch) {
        await commitEmptySwitch();
        return;
      }

      // Shieldable transparent funds are moved into the legacy shielded pool first, so the
      // sweep can then carry them to the portable account along with the rest.
      if (preflight.shieldFirst) {
        await shieldLegacyTransparent(account);
      }

      // Destination: the portable (v2) account's shielded address.
      const toAddress = (await invokeSnap({
        method: 'getPortableAddress',
      })) as string;

      setMigrationStatus(MigrationStatus.CREATING);
      // Pin the migration marker scope to the CURRENT (legacy) identity now, held stable through the
      // whole v1 → v2 transition so the markers stay addressable after the browser identity flips to
      // the portable account mid-rebuild. Idempotent across a partial-sweep retry (same identity).
      await setMigrationScopeFp(await getWalletIdentity());
      // Capture the chain height now, before the sweep can be broadcast or mined: the portable (v2)
      // account holds nothing earlier, so this is a safe, recent birthday for the post-switch rebuild
      // (kept off the legacy origin). The EARLIEST is kept across attempts, so a follow-up sweep cannot
      // push the rebuild past an earlier sweep's funds. Throws, before anything is built or signed, if
      // it can't be durably saved.
      await recordSwitchHeight(() => state.webWallet!.get_latest_block());
      // Held from build to broadcast (not until it mines) so no other tab can build a transaction in
      // between. Throws (nothing sent) if one is already active.
      const txid = await withSendLock(async () => {
        // Heal and clear durable broadcast records first (this also restores a sweep marker another
        // tab left), and refuse if an ordinary send is still outstanding, so the sweep can't spend
        // notes a pending payment already spent.
        await assertNoOutstandingSend(state.webWallet!, flushDbToStoreOrThrow);
        // Another tab may have broadcast its own sweep since the check at the top; replacing its
        // marker with a second, conflicting sweep would leave the switch waiting on the wrong txid.
        if (await getPendingTxid()) {
          throw new Error(
            'This wallet already has a migration in progress, started in another tab. Use ' +
              '"Finish switching" to complete it.',
          );
        }

        // Full send-max sweep: moves the entire spendable shielded balance with an
        // exact fee and no change, so nothing is stranded in the legacy account.
        const pczt = await state
          .webWallet!.pczt_sweep(account, toAddress)
          .catch((e) => rethrowBuildError(e, 'shielded'));

        setMigrationStatus(MigrationStatus.SIGNING);
        // Signed via the migration RPC: the Snap re-derives v2 and refuses unless every
        // output lands there. Signs with the active (v1) key that owns the spent notes.
        const pcztHexTring = Buffer.from(pczt.serialize()).toString('hex');
        const signedHex = (await invokeSnap({
          method: 'signMigration',
          params: { pcztHexTring },
        })) as string;
        const signedPczt = Pczt.from_bytes(
          new Uint8Array(Buffer.from(signedHex, 'hex')),
        );

        setMigrationStatus(MigrationStatus.PROVING);
        // Prove in a worker: the Sapling Groth16 prover uses Atomics.wait, illegal on main.
        const provedPczt = Pczt.from_bytes(
          await provePcztInWorker(signedPczt.serialize()),
        );

        setMigrationStatus(MigrationStatus.SENDING);
        // Record the proved sweep durably BEFORE broadcasting, so an interrupted submit is recovered
        // on next load (startup reconcile rebroadcasts it) instead of leaving a broadcast tx the app
        // forgot. Mirrors the ordinary send path.
        const reservationId = await persistPendingBroadcast(
          provedPczt.serialize(),
          account,
          'sweep',
        );
        let outcome: { status: string; txid: string; reason?: string };
        try {
          outcome = (await state.webWallet!.pczt_send(provedPczt)) as {
            status: string;
            txid: string;
            reason?: string;
          };
        } catch (sendErr) {
          // Pre-broadcast failure: nothing submitted, drop the now-stale recovery record.
          await clearPendingBroadcast(reservationId).catch(() => undefined);
          throw sendErr;
        }
        const sweepTxid = outcome.txid;
        // Persist the sweep marker BEFORE clearing the reservation, so a tab closed in between still
        // has a durable link to the sweep (the marker drives resume; the reservation drives rebroadcast
        // — never a window with neither). The switch is NOT committed yet; only after it mines.
        const markerDurable = await setPendingTxid(sweepTxid);
        // Clear the recovery record only once the flush is confirmed AND the marker is durably stored.
        // If the marker could not be persisted anywhere, keep the reservation: startup reconcile then
        // rebroadcasts it and restores the marker from the rebroadcast txid, so the sweep is never
        // left with neither record.
        try {
          await flushDbToStoreOrThrow();
          if (markerDurable) {
            await clearPendingBroadcast(reservationId).catch(() => undefined);
          } else {
            console.error(
              'Migration: sweep marker not durably stored; keeping the recovery record for reconcile',
            );
          }
        } catch (flushErr) {
          console.error(
            'Migration: DB flush failed after sweep; recovery record retained',
            flushErr,
          );
        }

        // Sweep is stored and may be on-chain even if broadcast errored: rebroadcast it (idempotent)
        // rather than treat it as unsent; waitForSweepMined won't commit the switch unless it mines.
        if (outcome.status === 'broadcast_failed') {
          console.warn('Migration: sweep broadcast failed, tx may still be on-chain:', outcome.reason);
          try {
            await state.webWallet!.rebroadcast_transaction(
              new Uint8Array(Buffer.from(sweepTxid, 'hex')),
            );
          } catch (e) {
            console.warn('Migration: rebroadcast attempt failed:', e);
          }
        }
        return sweepTxid;
      });

      // Wait for the sweep to be mined (not just broadcast) before switching. If it
      // expires or is dropped, we stay on v1 rather than switching to an empty v2.
      setMigrationStatus(MigrationStatus.CONFIRMING);
      await waitForSweepMined(account, txid);

      await commitSwitch(txid);
    } catch (error) {
      if (error instanceof BelowFeeError) {
        // Nothing was sent. Treat this exact balance as dust, so the page now warns that it will stay
        // behind and the user can choose to continue without it.
        const live = await readLiveFacts();
        if (live) {
          const { pool } = error;
          const zats =
            pool === 'shielded' ? live.shieldedBalance : live.unshieldedBalance;
          setBelowFee((prev) => ({ ...prev, [pool]: zats }));
          setMigrationError(
            `Your ${pool} balance of ${zatsToZec(zats).toFixed(8)} ZEC is made up of amounts too ` +
              'small to pay the network fee, so it was not moved. To continue and leave it in your ' +
              'legacy account, start again.',
          );
          setMigrationStatus(MigrationStatus.ERROR);
          return;
        }
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error('Migration failed:', error);
      setMigrationError(message);
      setMigrationStatus(MigrationStatus.ERROR);
    }
  };

  return {
    migrateToPortable,
    finishSwitching,
    migrationStatus,
    migrationError,
    migrationWarning: preflight.warning,
    switchWithoutSweep: preflight.emptySwitch,
    hasPendingMigration,
  };
};
