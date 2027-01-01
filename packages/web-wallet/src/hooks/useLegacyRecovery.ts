import { useCallback, useEffect, useState } from 'react';
import { get, set } from 'idb-keyval';
import { Buffer } from 'buffer';
import { Pczt, SeedFingerprint } from '@zcashcommunitygrants/webzjs-wallet';
import { useWebZjsContext } from '../context/WebzjsContext';
import { useInvokeSnap } from './snaps/useInvokeSnap';
import { useWebZjsActions } from './useWebzjsActions';
import { provePcztInWorker } from '../workers/proverClient';
import {
  persistPendingBroadcast,
  clearPendingBroadcast,
  getWalletIdentity,
  type PendingOp,
} from '../utils/pendingBroadcast';
import { withSendLock } from '../utils/sendLock';
import { assertNoOutstandingSend } from '../utils/settlePendingBroadcasts';
import type { AccountBalanceReport } from '../utils/balanceDerivation';
import { NU5_ACTIVATION, NETWORK } from '../config/constants';

// Below this dust/fee floor a note can't be swept, so a tiny residual is expected and should not
// trigger a recovery prompt. Kept in sync with the migration dust threshold.
const RECOVERY_DUST_THRESHOLD_ZATS = 5_000;

export type LegacyRecoveryStatus =
  | 'idle'
  | 'needs-consent'
  | 'probing'
  | 'detected'
  | 'shielding'
  | 'shield-submitted'
  | 'recovering'
  | 'done'
  | 'error';

// The legacy (v1) viewing key is view-only. Caching it after one consent lets later page loads
// detect legacy funds silently, instead of popping a MetaMask dialog on every load. Both the cache
// and the account id are bound to the active wallet identity + network, so switching MetaMask
// accounts (or a restored database) never reuses another wallet's key or account.
const LEGACY_VK_KEY = 'legacy-viewing-key';
const LEGACY_ACCOUNT_KEY = 'legacy-account';

type LegacyViewingKey = { viewingKey: string; seedFingerprint: string };
type LegacyVkRecord = {
  vk: LegacyViewingKey;
  fp: string;
  network: 'main' | 'test';
};
type LegacyAccountRecord = {
  accountId: number;
  fp: string;
  network: 'main' | 'test';
};

type SendOutcome = { status: string; txid: string; reason?: string };

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array((hex.match(/.{1,2}/g) || []).map((b) => parseInt(b, 16)));
}

// Earliest recoverable scan start for the legacy (v1) account, floored at NU5. Prefers the wallet's
// original birthday from Snap state (survives dApp site-data loss) then the IndexedDB mirror; never
// the current chain tip, which would skip funds that arrived before the switch.
async function resolveLegacyBirthday(
  invokeSnap: (request: { method: string }) => Promise<unknown>,
): Promise<number> {
  const origins: number[] = [];
  try {
    const snapState = (await invokeSnap({ method: 'getSnapStete' })) as
      | { webWalletSyncStartBlock?: string }
      | null;
    const s = Number(snapState?.webWalletSyncStartBlock);
    if (Number.isFinite(s) && s > 0) origins.push(s);
  } catch {
    // Snap unavailable — fall back to the IndexedDB mirror and the NU5 floor below.
  }
  const idb = Number(await get('birthdayBlock'));
  if (Number.isFinite(idb) && idb > 0) origins.push(idb);
  return Math.max(
    NU5_ACTIVATION,
    origins.length ? Math.min(...origins) : NU5_ACTIVATION,
  );
}

function reportToBalance(r: AccountBalanceReport | undefined): {
  shielded: bigint;
  transparent: bigint;
} {
  const shielded =
    BigInt(r?.sapling_balance ?? 0) +
    BigInt(r?.orchard_balance ?? 0) +
    BigInt(r?.ironwood_balance ?? 0);
  const transparent = BigInt(r?.unshielded_balance ?? 0);
  return { shielded, transparent };
}

/**
 * Post-switch recovery of funds left in / sent to the legacy (v1) account. Adds v1 as a
 * watch-only account, scans from the recorded switch height, and (on explicit consent) sweeps any
 * shielded balance into the portable (v2) account via the Snap's `signLegacyRecovery`.
 */
export function useLegacyRecovery() {
  const { state } = useWebZjsContext();
  const invokeSnap = useInvokeSnap();
  const { flushDbToStoreOrThrow, syncStateWithWallet, triggerRescan } =
    useWebZjsActions();

  const [status, setStatus] = useState<LegacyRecoveryStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [legacyAccountId, setLegacyAccountId] = useState<number | null>(null);
  const [shieldedZats, setShieldedZats] = useState<bigint>(0n);
  const [transparentZats, setTransparentZats] = useState<bigint>(0n);

  const readLegacyBalance = useCallback(
    (accountId: number): { shielded: bigint; transparent: bigint } => {
      const entry = state.summary?.account_balances.find(
        ([id]: [number]) => id === accountId,
      );
      return reportToBalance(entry?.[1] as AccountBalanceReport | undefined);
    },
    [state.summary],
  );

  // Enrollment only: add the v1 watch-only account (if needed) and kick a chain scan. Balances are
  // reported separately by the observer effect below, so this never reads or dispatches a summary.
  // `interactive` controls whether a missing cached viewing key is fetched via a MetaMask consent
  // dialog (button press) or simply defers with 'needs-consent' (silent load-time probe). The Snap
  // refuses the legacy key before migration, which we treat as "nothing to recover".
  const probe = useCallback(
    async ({ interactive }: { interactive: boolean } = { interactive: true }) => {
      if (!state.webWallet) return;
      setError(null);
      try {
        const activeFp = await getWalletIdentity();
        let accountId = legacyAccountId;

        // Reuse a legacy account only if we recorded it for this same wallet + network and it still
        // exists. We no longer adopt "any other account" in the wallet, which could be a different
        // wallet's account after an account switch or a restored database.
        if (accountId === null) {
          const saved = (await get(LEGACY_ACCOUNT_KEY)) as
            | LegacyAccountRecord
            | undefined;
          if (saved && saved.fp === activeFp && saved.network === NETWORK) {
            const current = await state.webWallet.get_wallet_summary();
            const exists = current?.account_balances.some(
              ([id]: [number]) => id === saved.accountId,
            );
            if (exists) {
              accountId = saved.accountId;
              setLegacyAccountId(saved.accountId);
            }
          }
        }

        if (accountId === null) {
          // Use a cached viewing key only if it was fetched for this same wallet + network;
          // otherwise it belongs to a different account and must be re-fetched under consent.
          const cached = (await get(LEGACY_VK_KEY)) as
            | LegacyVkRecord
            | undefined;
          let vk =
            cached && cached.fp === activeFp && cached.network === NETWORK
              ? cached.vk
              : undefined;
          if (!vk) {
            if (!interactive) {
              setStatus('needs-consent');
              return;
            }
            vk = (await invokeSnap({
              method: 'getLegacyViewingKey',
            })) as LegacyViewingKey;
            await set(LEGACY_VK_KEY, {
              vk,
              fp: activeFp,
              network: NETWORK,
            } satisfies LegacyVkRecord);
          }
          const { viewingKey, seedFingerprint } = vk;
          const fp = SeedFingerprint.from_bytes(hexToBytes(seedFingerprint));
          // The v1 account shares the wallet's original scan start, so leftover funds can predate
          // the switch. Scan from the earliest recoverable origin — Snap state survives dApp
          // site-data loss, IndexedDB mirrors it — down to the NU5 floor, never the current tip.
          const birthday = await resolveLegacyBirthday(invokeSnap);
          accountId = await state.webWallet.create_account_ufvk(
            'legacy-v1',
            viewingKey,
            fp,
            0,
            birthday,
          );
          setLegacyAccountId(accountId);
          await set(LEGACY_ACCOUNT_KEY, {
            accountId,
            fp: activeFp,
            network: NETWORK,
          } satisfies LegacyAccountRecord);
        }

        // Scan so the (possibly new) account is populated; the observer reports the result once the
        // chain is fully scanned. Never finalize a balance here — a mid-scan account is not empty.
        setStatus('probing');
        await triggerRescan();
      } catch (e) {
        // Not migrated yet, user declined the viewing-key dialog, or a scan error: nothing to do.
        setError(e instanceof Error ? e.message : String(e));
        setStatus('idle');
      }
    },
    [state.webWallet, legacyAccountId, invokeSnap, triggerRescan],
  );

  // Observe the legacy balance reactively from the synced summary. Kept separate from enrollment so
  // it never dispatches a summary (which previously recreated `probe` and re-fired it in a loop).
  // It keeps observing after 'done' too, so funds that confirm later (e.g. a deposit to a legacy
  // address after the switch) re-surface as 'detected'. It reports only off a fully-scanned chain:
  // a missing entry or mid-scan summary leaves the status untouched, so a transient unscanned block
  // never downgrades 'detected'/'done' and the initial probe simply stays 'probing' until scanned.
  useEffect(() => {
    if (legacyAccountId === null) return;
    if (status !== 'probing' && status !== 'detected' && status !== 'done')
      return;
    const summary = state.summary;
    const entry = summary?.account_balances.find(
      ([id]: [number]) => id === legacyAccountId,
    );
    const scanned =
      summary != null &&
      summary.chain_tip_height > 0 &&
      summary.fully_scanned_height >= summary.chain_tip_height - 2;
    if (!entry || !scanned) return;
    const { shielded, transparent } = reportToBalance(
      entry[1] as AccountBalanceReport,
    );
    setShieldedZats(shielded);
    setTransparentZats(transparent);
    setStatus(
      shielded + transparent > BigInt(RECOVERY_DUST_THRESHOLD_ZATS)
        ? 'detected'
        : 'done',
    );
  }, [state.summary, legacyAccountId, status]);

  // Durable broadcast of a proved PCZT: record before submit (fail closed), clear only after a
  // confirmed flush, and rebroadcast (idempotent) if the node rejected an already-on-chain tx.
  const durableBroadcast = useCallback(
    async (
      provedPczt: Pczt,
      accountId: number,
      opType: PendingOp,
    ): Promise<void> => {
      if (!state.webWallet) return;
      const reservationId = await persistPendingBroadcast(
        provedPczt.serialize(),
        accountId,
        opType,
      );
      let outcome: SendOutcome;
      try {
        outcome = (await state.webWallet.pczt_send(provedPczt)) as SendOutcome;
      } catch (sendErr) {
        // Pre-broadcast failure: nothing submitted, drop the now-stale recovery record.
        await clearPendingBroadcast(reservationId).catch(() => {});
        throw sendErr;
      }
      try {
        await flushDbToStoreOrThrow();
        await clearPendingBroadcast(reservationId).catch(() => {});
      } catch (flushErr) {
        console.error('Recovery: DB flush failed; recovery record retained', flushErr);
      }
      if (outcome.status === 'broadcast_failed') {
        try {
          await state.webWallet.rebroadcast_transaction(
            hexToBytes(outcome.txid),
          );
        } catch (e) {
          console.warn('Recovery: rebroadcast attempt failed:', e);
        }
      }
    },
    [state.webWallet, flushDbToStoreOrThrow],
  );

  // Step one for transparent legacy funds: shield them into the legacy account's own shielded pool,
  // signed by the v1 key via `signLegacyShield`. They can only be swept to v2 once shielded, so the
  // user shields now and recovers after the shield confirms (a re-probe then shows a shielded balance).
  const shieldTransparent = useCallback(async () => {
    if (!state.webWallet || legacyAccountId === null) return;
    setError(null);
    setStatus('shielding');
    try {
      // One transaction at a time per wallet, across tabs. Throws (nothing sent) if one is active.
      await withSendLock(async () => {
        // Heal and clear any durable broadcast record first; refuse if an ordinary send is still
        // outstanding, so this shield can't spend notes a pending payment already spent.
        await assertNoOutstandingSend(state.webWallet!, flushDbToStoreOrThrow);
        const pczt = await state.webWallet!.pczt_shield(legacyAccountId);
        const signedHex = (await invokeSnap({
          method: 'signLegacyShield',
          params: { pcztHexTring: Buffer.from(pczt.serialize()).toString('hex') },
        })) as string;
        const signedPczt = Pczt.from_bytes(hexToBytes(signedHex));
        const provedPczt = Pczt.from_bytes(
          await provePcztInWorker(signedPczt.serialize()),
        );

        await durableBroadcast(provedPczt, legacyAccountId, 'shield');
      });

      await syncStateWithWallet();
      const { shielded, transparent } = readLegacyBalance(legacyAccountId);
      setShieldedZats(shielded);
      setTransparentZats(transparent);
      setStatus('shield-submitted');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }, [
    state.webWallet,
    legacyAccountId,
    invokeSnap,
    durableBroadcast,
    syncStateWithWallet,
    readLegacyBalance,
    flushDbToStoreOrThrow,
  ]);

  // Sweep the legacy account's shielded balance to the portable (v2) address. Transparent legacy
  // funds must be shielded first via `shieldTransparent`; this step only moves shielded value.
  const recover = useCallback(async () => {
    if (!state.webWallet || legacyAccountId === null) return;
    setError(null);
    setStatus('recovering');
    try {
      const toAddress = (await invokeSnap({
        method: 'getPortableAddress',
      })) as string;

      // One transaction at a time per wallet, across tabs. Throws (nothing sent) if one is active.
      await withSendLock(async () => {
        // Heal and clear any durable broadcast record first; refuse if an ordinary send is still
        // outstanding, so this sweep can't spend notes a pending payment already spent.
        await assertNoOutstandingSend(state.webWallet!, flushDbToStoreOrThrow);
        const pczt = await state.webWallet!.pczt_sweep(legacyAccountId, toAddress);
        const signedHex = (await invokeSnap({
          method: 'signLegacyRecovery',
          params: { pcztHexTring: Buffer.from(pczt.serialize()).toString('hex') },
        })) as string;
        const signedPczt = Pczt.from_bytes(hexToBytes(signedHex));
        const provedPczt = Pczt.from_bytes(
          await provePcztInWorker(signedPczt.serialize()),
        );

        await durableBroadcast(provedPczt, legacyAccountId, 'recovery');
      });

      await syncStateWithWallet();
      const { shielded, transparent } = readLegacyBalance(legacyAccountId);
      setShieldedZats(shielded);
      setTransparentZats(transparent);
      setStatus('done');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }, [
    state.webWallet,
    legacyAccountId,
    invokeSnap,
    durableBroadcast,
    syncStateWithWallet,
    readLegacyBalance,
    flushDbToStoreOrThrow,
  ]);

  return {
    status,
    error,
    shieldedZats,
    transparentZats,
    probe,
    recover,
    shieldTransparent,
  };
}
