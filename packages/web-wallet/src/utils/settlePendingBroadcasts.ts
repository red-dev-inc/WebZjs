import { Pczt, type WebWallet } from '@zcashcommunitygrants/webzjs-wallet';
import type { TransactionHistoryEntry } from '../types/transaction';
import { classifySweepStatus } from './migrationPreflight';
import {
  clearPendingBroadcast,
  getPendingBroadcasts,
  recordPendingBroadcastTxid,
  setPendingMigrationTxid,
  type PendingBroadcast,
} from './pendingBroadcast';

const HISTORY_PAGE = 500;

type Wallet = Pick<
  WebWallet,
  'get_transaction_history' | 'get_wallet_summary' | 'pczt_send'
>;

export interface SettleResult {
  /** Payments that may still be mined. This wallet has stored each, so it can rebroadcast them. */
  pendingTxids: string[];
  /** Records whose outcome could not be established; a new payment must not be built. */
  unresolved: number;
}

/** Every history entry of the account. Throws rather than return a partial or unreadable history. */
export async function readFullHistory(
  wallet: Pick<WebWallet, 'get_transaction_history'>,
  accountId: number,
): Promise<TransactionHistoryEntry[]> {
  const all: TransactionHistoryEntry[] = [];
  for (;;) {
    const page = await wallet.get_transaction_history(
      accountId,
      HISTORY_PAGE,
      all.length,
    );
    const rows = page.transactions as TransactionHistoryEntry[] | null;
    if (!Array.isArray(rows)) {
      throw new Error('Transaction history could not be read.');
    }
    all.push(...rows);
    if (!page.has_more) return all;
    if (rows.length === 0) {
      throw new Error('Transaction history could not be read in full.');
    }
  }
}

/**
 * Bring this tab's wallet up to date with every durable broadcast record of the active wallet, and
 * retire the records that no longer matter. Call it while holding the send lock.
 *
 * A record this wallet has not stored (the tab that made it was closed, or it was made in another
 * tab) is stored and resubmitted from its exact bytes. That is idempotent: one txid mines at most
 * once. A payment's record is kept until this wallet sees it mined or expired, because a stale tab's
 * background sync can overwrite the shared wallet database and drop the stored transaction.
 */
export async function settlePendingBroadcasts(
  wallet: Wallet,
  flushOrThrow: () => Promise<void>,
): Promise<SettleResult> {
  const result: SettleResult = { pendingTxids: [], unresolved: 0 };
  const records = await getPendingBroadcasts();
  if (records.length === 0) return result;

  const summary = await wallet.get_wallet_summary();
  // Summary is None before the first sync / after a shared-db reset. With records present but no
  // account list, membership is unknown: fail closed (count them) rather than skip a real payment.
  if (summary == null) {
    result.unresolved += records.length;
    return result;
  }
  const knownAccounts = new Set(
    (summary.account_balances ?? []).map(([id]: [number]) => id),
  );

  // Until every block up to the tip is scanned, "expired" may only mean "mined in a block this
  // wallet has not read yet", so it can't be used to clear the way for a new payment.
  const scannedToTip = summary.fully_scanned_height >= summary.chain_tip_height;

  for (const record of records) {
    // Not an account of the loaded wallet, so not something it can resubmit or pay twice.
    if (!knownAccounts.has(record.accountId)) continue;
    try {
      const pendingTxid = await settleOne(
        wallet,
        flushOrThrow,
        record,
        scannedToTip,
      );
      if (pendingTxid) result.pendingTxids.push(pendingTxid);
    } catch (e) {
      // Keep the record so the next attempt retries, rather than dropping the evidence.
      console.warn('Deferred pending-broadcast recovery:', e);
      result.unresolved += 1;
    }
  }
  return result;
}

/**
 * Reconcile durable broadcast records while holding the send lock, then refuse to continue if an
 * ordinary payment is still outstanding. Self-moving records (shield, sweep, recovery) are retired
 * by the reconcile itself; only an unfinished ordinary send — whose notes a new transaction could
 * double-spend — or a record whose outcome cannot be established blocks the caller. Migration and
 * recovery flows call this at the top of their lock body, like the ordinary send path does.
 */
export async function assertNoOutstandingSend(
  wallet: Wallet,
  flushOrThrow: () => Promise<void>,
): Promise<void> {
  const settled = await settlePendingBroadcasts(wallet, flushOrThrow);
  if (settled.pendingTxids.length > 0 || settled.unresolved > 0) {
    throw new Error(
      'Nothing was moved. An earlier payment from this wallet is still being confirmed, and ' +
        'continuing now could spend the same funds twice. Let the wallet finish, then try again.',
    );
  }
}

// Returns the txid if this is a payment that may still be mined, null once nothing is left to wait for.
async function settleOne(
  wallet: Wallet,
  flushOrThrow: () => Promise<void>,
  record: PendingBroadcast,
  scannedToTip: boolean,
): Promise<string | null> {
  const stateOf = async (txid: string) => {
    const history = await readFullHistory(wallet, record.accountId);
    const entry = history.find((tx) => tx.txid === txid);
    return entry ? classifySweepStatus(entry) : 'missing';
  };

  let txid = record.txid;
  let state = txid ? await stateOf(txid) : 'missing';
  if (state === 'missing') {
    const pczt = Pczt.from_bytes(new Uint8Array(record.txBytes));
    const outcome = (await wallet.pczt_send(pczt)) as { txid: string };
    txid = outcome.txid;
    await flushOrThrow();
    await recordPendingBroadcastTxid(record.id, txid);
    state = await stateOf(txid);
  }

  if ((record.opType ?? 'send') !== 'send') {
    // The user's own funds moving between their own accounts: once stored, the wallet tracks it. A
    // sweep also needs its marker back before its record (the last durable link to it) can go.
    if (record.opType === 'sweep' && !(await setPendingMigrationTxid(txid!))) {
      throw new Error('could not restore the sweep marker');
    }
    await clearPendingBroadcast(record.id);
    return null;
  }

  if (state === 'expired' && !scannedToTip) {
    throw new Error('cannot confirm expiry until the wallet has caught up');
  }
  if (state === 'mined' || state === 'expired') {
    await clearPendingBroadcast(record.id);
    return null;
  }
  return txid!;
}
