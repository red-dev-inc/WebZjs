import { useWebZjsContext } from '../context/WebzjsContext';
import { Pczt } from '@zcashcommunitygrants/webzjs-wallet';
import {
  persistPendingBroadcast,
  clearPendingBroadcast,
  getPendingBroadcasts,
} from '../utils/pendingBroadcast';
import { provePcztInWorker } from '../workers/proverClient';
import { useInvokeSnap } from './snaps/useInvokeSnap';
import { zecToZats } from '../utils';
import { useWebZjsActions } from './useWebzjsActions';
import { useState } from 'react';
import { SignPcztDetails } from '../types/snap';
import type { TransactionHistoryEntry } from '../types/transaction';

interface IUsePczt {
  handlePcztTransaction: (
    accountId: number,
    toAddress: string,
    value: string,
  ) => void;
  handlePcztShieldTransaction: (
    accountId: number,
    toAddress: string,
    value: string,
  ) => void;
  pcztTransferStatus: PcztTransferStatus;
  lastError: string | null;
  // Set when a broadcast failed after the tx was stored: the txid to rebroadcast.
  broadcastTxid: string | null;
  rebroadcastPendingTx: () => Promise<void>;
}

export enum PcztTransferStatus {
  CHECK_WALLET = 'Checking wallet',
  CREATING_PCZT = 'Creating transaction',
  SIGNING_PCZT = 'Signing transaction',
  PROVING_PCZT = 'Proving transaction',
  SENDING_PCZT = 'Sending transaction',
  SEND_SUCCESSFUL = 'Send successful',
  SEND_ERROR = 'Send error',
  // The tx was stored but the broadcast failed — it may still be on-chain, so the user
  // must rebroadcast that same tx, never create a new payment.
  BROADCAST_UNKNOWN = 'Broadcast outcome unknown',
}

// Mirrors `PcztSendOutcome` returned by the wallet's `pczt_send` / `rebroadcast_transaction`.
type PcztSendOutcome =
  | { status: 'sent'; txid: string }
  | { status: 'broadcast_failed'; txid: string; code: number; reason: string };

export const usePczt = (): IUsePczt => {
  const { state } = useWebZjsContext();
  const invokeSnap = useInvokeSnap();
  const { flushDbToStore, flushDbToStoreOrThrow, syncStateWithWallet } =
    useWebZjsActions();

  const [pcztTransferStatus, setPcztTransferStatus] =
    useState<PcztTransferStatus>(PcztTransferStatus.CHECK_WALLET);
  const [lastError, setLastError] = useState<string | null>(null);
  const [broadcastTxid, setBroadcastTxid] = useState<string | null>(null);

  const createPCZT = async (
    accountId: number,
    toAddress: string,
    value: string,
  ) => {
    try {
      const valueinZats = zecToZats(value);
      return await state.webWallet!.pczt_create(
        accountId,
        toAddress,
        valueinZats,
      );
    } catch (error) {
      console.error('Error creating PCZT:', error);
      throw error;
    }
  };

  const provePczt = async (pczt: Pczt): Promise<Pczt> => {
    try {
      // Prove in a worker: the Sapling Groth16 prover uses Atomics.wait, illegal on main.
      const provedBytes = await provePcztInWorker(pczt.serialize());
      return Pczt.from_bytes(provedBytes);
    } catch (error) {
      console.error('Error proving PCZT:', error);
      throw error;
    }
  };

  const signPczt = async (
    pczt: Pczt,
    signDetails: { recipient: string; amount: string },
  ): Promise<string> => {
    try {
      const pcztBytes = pczt.serialize();

      const pcztHexTring = Buffer.from(pcztBytes).toString('hex');
      const params: SignPcztDetails = {
        pcztHexTring,
        signDetails,
      };

      return (await invokeSnap({
        method: 'signPczt',
        params,
      })) as string;
    } catch (error) {
      console.error('Error signing PCZT:', error);
      throw error;
    }
  };

  // Returns the outcome. Pre-broadcast failures throw (nothing stored); a broadcast failure
  // resolves to `broadcast_failed` because the tx is already stored and may be on-chain.
  const sendPczt = async (signedPczt: Pczt): Promise<PcztSendOutcome> => {
    console.info('Shield: About to call pczt_send');
    return (await state.webWallet!.pczt_send(signedPczt)) as PcztSendOutcome;
  };

  // Resend the already-stored tx by txid. Idempotent — a tx the network already has can
  // never be mined twice, so this cannot create a second payment.
  const rebroadcastPendingTx = async (): Promise<void> => {
    if (!state.webWallet || !broadcastTxid) return;
    setLastError(null);
    setPcztTransferStatus(PcztTransferStatus.SENDING_PCZT);
    try {
      const txidBytes = new Uint8Array(Buffer.from(broadcastTxid, 'hex'));
      const outcome = (await state.webWallet.rebroadcast_transaction(
        txidBytes,
      )) as PcztSendOutcome;
      await flushDbToStore();
      if (outcome.status === 'broadcast_failed') {
        setLastError(
          'The rebroadcast did not confirm. Try again, or wait for the transaction to mine or expire.' +
            (outcome.reason ? ` (Details: ${outcome.reason})` : ''),
        );
        setPcztTransferStatus(PcztTransferStatus.BROADCAST_UNKNOWN);
        return;
      }
      setBroadcastTxid(null);
      setPcztTransferStatus(PcztTransferStatus.SEND_SUCCESSFUL);
      await syncStateWithWallet();
    } catch (error) {
      setLastError(error instanceof Error ? error.message : String(error));
      setPcztTransferStatus(PcztTransferStatus.BROADCAST_UNKNOWN);
    }
  };

  const handlePcztGenericTransaction = async (
    accountId: number,
    toAddress: string,
    value: string,
    createPcztFunc: (
      accountId: number,
      toAddress: string,
      value: string,
    ) => Promise<Pczt>,
  ) => {
    if (!state.webWallet) return;
    setLastError(null); // Clear any previous error
    console.info('Shield: Starting transaction flow');
    try {
      // Double-pay guard: if a prior Sent tx is still pending (may be on-chain), don't build a
      // new payment that spends different notes — steer to rebroadcast. Fails open on query error.
      try {
        const history = await state.webWallet.get_transaction_history(accountId, 20, 0);
        const stillPending = history.transactions.find(
          (tx: TransactionHistoryEntry) =>
            tx.status === 'Pending' && tx.tx_type === 'Sent',
        );
        if (stillPending) {
          setBroadcastTxid(stillPending.txid);
          setLastError(
            'A previous payment is still pending and may already be on-chain. Sending a new ' +
              'payment now could pay twice — rebroadcast that pending transaction, or wait for ' +
              'it to confirm or expire, before sending again.',
          );
          setPcztTransferStatus(PcztTransferStatus.BROADCAST_UNKNOWN);
          return;
        }
      } catch (e) {
        console.warn('Pending-tx guard check failed, proceeding:', e);
      }

      // Fail closed if a prior broadcast by this wallet is still unresolved (its DB evidence may be
      // missing after an interrupted flush): block a new payment until a reload recovers it.
      const unresolved = (await getPendingBroadcasts()).length > 0;
      if (unresolved) {
        setLastError(
          'A previous payment is still being confirmed. Reload the wallet to finish it before ' +
            'sending again — sending now could pay twice.',
        );
        setPcztTransferStatus(PcztTransferStatus.BROADCAST_UNKNOWN);
        return;
      }

      // Rust's pczt_shield/pczt_send handle sync validation internally
      // (checks if behind and syncs if needed), so no JS-layer pre-check required
      setPcztTransferStatus(PcztTransferStatus.CREATING_PCZT);
      console.info('Shield: Creating PCZT for account', accountId);
      const pczt = await createPcztFunc(accountId, toAddress, value);
      const pcztBytes = pczt.serialize();
      console.info('Shield: PCZT created, size:', pcztBytes.length, 'bytes');

      setPcztTransferStatus(PcztTransferStatus.SIGNING_PCZT);
      console.info('Shield: Sending to snap for signing');
      const pcztHexStringSigned = await signPczt(pczt, {
        recipient: toAddress,
        amount: value,
      });
      const pcztBufferSigned = Buffer.from(pcztHexStringSigned, 'hex');
      console.info('Shield: Signed PCZT received, size:', pcztBufferSigned.length, 'bytes');
      const signedPczt = Pczt.from_bytes(new Uint8Array(pcztBufferSigned));
      console.info('Shield: Signed PCZT parsed successfully');

      setPcztTransferStatus(PcztTransferStatus.PROVING_PCZT);
      console.info('Shield: Starting proof generation');
      const provedPczt = await provePczt(signedPczt);
      console.info('Shield: Proof generated successfully');

      setPcztTransferStatus(PcztTransferStatus.SENDING_PCZT);
      // Record the signed, proved tx durably BEFORE broadcasting; refuse to broadcast if we
      // can't (fail closed), so an interrupted submit can always be recovered on next load.
      const reservationId = await persistPendingBroadcast(
        provedPczt.serialize(),
        accountId,
      );

      console.info('Shield: Broadcasting transaction');
      let outcome: PcztSendOutcome;
      try {
        outcome = await sendPczt(provedPczt);
      } catch (sendErr) {
        // Pre-broadcast failure: nothing was submitted, so drop the now-stale recovery record.
        await clearPendingBroadcast(reservationId).catch(() => {});
        throw sendErr;
      }

      // The tx is now stored and its notes are spent, so the pending tx must survive a reload to
      // be rebroadcast rather than silently replaced. Clear the recovery record only once the DB
      // flush is confirmed; otherwise keep it so startup reconcile can finish the job.
      try {
        await flushDbToStoreOrThrow();
        await clearPendingBroadcast(reservationId).catch(() => {});
        console.info('Shield: Wallet state persisted');
      } catch (flushErr) {
        console.error('Shield: DB flush failed; recovery record retained', flushErr);
      }

      if (outcome.status === 'broadcast_failed') {
        // The tx may already be on-chain. Do not offer a fresh payment — keep the txid so the
        // user can rebroadcast this exact tx instead of spending different notes.
        console.warn('Shield: broadcast failed, tx stored and may be on-chain:', outcome.reason);
        setBroadcastTxid(outcome.txid);
        setLastError(
          'This transaction may have been broadcast and could still be mined. Rebroadcast it ' +
            'or wait — do not create a new payment, which could pay twice.' +
            (outcome.reason ? ` (Details: ${outcome.reason})` : ''),
        );
        setPcztTransferStatus(PcztTransferStatus.BROADCAST_UNKNOWN);
        return;
      }
      setBroadcastTxid(null);
      console.info('Shield: Transaction broadcast complete');

      // Log transaction history for debugging pending transaction detection
      try {
        const history = await state.webWallet.get_transaction_history(accountId, 5, 0);
        console.info('Shield: Transaction history after broadcast:', history.transactions.map((tx: TransactionHistoryEntry) => ({
          txid: tx.txid,
          status: tx.status,
          tx_type: tx.tx_type,
        })));
      } catch (e) {
        console.warn('Shield: Could not fetch tx history after broadcast:', e);
      }

      setPcztTransferStatus(PcztTransferStatus.SEND_SUCCESSFUL);

      // Refresh wallet state — totalBalance now includes pending amounts,
      // so the displayed balance stays correct without special post-tx handling.
      // Auto-sync interval handles catching up with new blocks.
      await syncStateWithWallet();
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);

      // Log full error details for debugging
      console.error('=== Transaction Error Details ===');
      console.error('Raw error:', error);
      console.error('Error message:', rawMessage);
      console.error('Error type:', error instanceof Error ? error.constructor.name : typeof error);
      if (error instanceof Error && error.stack) {
        console.error('Stack trace:', error.stack);
      }
      console.error('================================');

      let errorMessage = rawMessage;

      // Parse InsufficientFunds error to extract amounts
      if (rawMessage.includes('InsufficientFunds')) {
        const availableMatch = rawMessage.match(/available:\s*Zatoshis\((\d+)\)/);
        const requiredMatch = rawMessage.match(/required:\s*Zatoshis\((\d+)\)/);

        if (availableMatch && requiredMatch) {
          const available = parseInt(availableMatch[1]);
          const required = parseInt(requiredMatch[1]);
          const availableZec = (available / 100_000_000).toFixed(8);
          const requiredZec = (required / 100_000_000).toFixed(8);
          const shortfallZec = ((required - available) / 100_000_000).toFixed(8);

          console.error('Insufficient Funds Breakdown:');
          console.error(`  Available: ${available} zatoshis (${availableZec} ZEC)`);
          console.error(`  Required:  ${required} zatoshis (${requiredZec} ZEC)`);
          console.error(`  Shortfall: ${required - available} zatoshis (${shortfallZec} ZEC)`);

          errorMessage = `Insufficient balance. Available: ${availableZec} ZEC, Required: ${requiredZec} ZEC (includes fees). You need ${shortfallZec} ZEC more to complete this transaction.`;
        } else {
          errorMessage = 'Insufficient balance. Your wallet may still be syncing — please wait for sync to complete or try a Full Resync from the Account Summary page.';
        }
      }

      setLastError(errorMessage);
      setPcztTransferStatus(PcztTransferStatus.SEND_ERROR);
      // Auto-sync interval will detect notes are still unspent on-chain
    }
  };

  const handlePcztShieldTransaction = async (
    accountId: number,
    toAddress: string,
    value: string,
  ) => {
    console.info('Shield: handlePcztShieldTransaction called for account', accountId);
    console.info('Shield: toAddress (unused for shield):', toAddress);
    console.info('Shield: value (unused for shield):', value);
    await handlePcztGenericTransaction(
      accountId,
      toAddress,
      value,
      async (accountId) => {
        console.info('Shield: Calling pczt_shield on wallet for account', accountId);
        const pczt = await state.webWallet!.pczt_shield(accountId);
        console.info('Shield: pczt_shield returned successfully');
        return pczt;
      },
    );
  };

  const handlePcztTransaction = async (
    accountId: number,
    toAddress: string,
    value: string,
  ) => {
    await handlePcztGenericTransaction(accountId, toAddress, value, createPCZT);
  };

  return {
    handlePcztTransaction,
    handlePcztShieldTransaction,
    pcztTransferStatus,
    lastError,
    broadcastTxid,
    rebroadcastPendingTx,
  };
};
