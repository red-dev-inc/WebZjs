import React, { useEffect, useRef, useState } from 'react';
import { zatsToZec } from '../utils';
import { CoinsSvg, ShieldDividedSvg, ShieldSvg } from '../assets';
import useBalance from '../hooks/useBalance';
import { usePendingTransactions } from '../hooks/usePendingTransactions';
import { useWebZjsContext } from 'src/context/WebzjsContext';
import { BlockHeightCard } from 'src/components/BlockHeightCard/BlockHeightCard';
import { useMetaMaskContext } from 'src/context/MetamaskContext';
import { useWebZjsActions } from '../hooks/useWebzjsActions';
import { useInvokeSnap } from '../hooks/snaps/useInvokeSnap';
import { useMigration, MigrationStatus } from '../hooks/useMigration';
import LegacyRecoveryBanner from '../components/LegacyRecoveryBanner';

interface BalanceCard {
  name: string;
  icon: React.JSX.Element;
  balance: number;
}

function AccountSummary() {
  const { totalBalance, spendableBalance, unshieldedBalance, shieldedBalance, hasPending } = useBalance();
  const { pendingTxs } = usePendingTransactions();
  const { state } = useWebZjsContext();
  const { snapState, installedSnap } = useMetaMaskContext();
  const { fullResync, conservativeRescan, rehydrateUncertainRecovery } =
    useWebZjsActions();
  const invokeSnap = useInvokeSnap();
  const [exporting, setExporting] = useState(false);
  const [rebroadcasting, setRebroadcasting] = useState<string | null>(null);
  const [rebroadcastMsg, setRebroadcastMsg] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);

  // Restore the ambiguous-recovery offer from durable storage after a reload (the wallet then loads
  // from stored bytes without re-running the recovery decision). Once per mount.
  const rehydratedRef = useRef(false);
  useEffect(() => {
    if (rehydratedRef.current || !state.webWallet) return;
    rehydratedRef.current = true;
    void rehydrateUncertainRecovery();
  }, [state.webWallet, rehydrateUncertainRecovery]);

  const handleConservativeRescan = async () => {
    setRescanning(true);
    try {
      await conservativeRescan();
    } catch (e) {
      console.error('Conservative rescan failed:', e);
    } finally {
      setRescanning(false);
    }
  };

  // Resend a pending tx by txid. Idempotent — cannot create a second payment.
  const handleRebroadcast = async (txid: string) => {
    if (!state.webWallet) return;
    setRebroadcasting(txid);
    setRebroadcastMsg(null);
    try {
      const outcome = (await state.webWallet.rebroadcast_transaction(
        new Uint8Array(Buffer.from(txid, 'hex')),
      )) as { status: string; reason?: string };
      setRebroadcastMsg(
        outcome.status === 'sent'
          ? 'Rebroadcast sent — waiting for confirmation.'
          : `Rebroadcast did not confirm${outcome.reason ? `: ${outcome.reason}` : ''}. It may still mine; try again or wait.`,
      );
    } catch (e) {
      console.error('Rebroadcast failed:', e);
      setRebroadcastMsg('Rebroadcast failed. Please try again.');
    } finally {
      setRebroadcasting(null);
    }
  };
  const {
    migrateToPortable,
    finishSwitching,
    migrationStatus,
    migrationError,
    migrationWarning,
    switchWithoutSweep,
    hasPendingMigration,
  } = useMigration();

  // Show the migration prompt only while the account is still on the legacy (v1)
  // derivation. Once switched to the portable account (v2) it is hidden.
  const onLegacyDerivation = snapState?.derivationVersion !== 2;
  const migrationInProgress =
    migrationStatus !== MigrationStatus.IDLE &&
    migrationStatus !== MigrationStatus.DONE &&
    migrationStatus !== MigrationStatus.ERROR &&
    // A mined partial sweep is not "in progress": the user must start a fresh follow-up sweep.
    migrationStatus !== MigrationStatus.PARTIAL_SWEEP;

  const handleMigrate = async () => {
    const ok = window.confirm(
      switchWithoutSweep
        ? 'This switches your wallet to a new portable account whose recovery ' +
            'phrase you can export. No funds are moved.' +
            (migrationWarning ? `\n\n${migrationWarning}` : '') +
            '\n\nContinue?'
        : 'This moves your funds from your current (legacy) Zcash account to ' +
        'a new portable account whose recovery phrase you can export. You will ' +
        'approve the transaction in MetaMask.\n\n' +
        (migrationWarning ? `${migrationWarning}\n\n` : '') +
        'This can take a few minutes and your browser may freeze while the ' +
        'transaction is being proved — this is normal. Please keep this tab open ' +
        'and do not close it until the migration finishes. Continue?',
    );
    if (!ok) return;
    await migrateToPortable();
  };

  const handleFinishSwitching = async () => {
    await finishSwitching();
  };

  // Triggers the Snap's secure reveal dialog. The secret is shown by MetaMask
  // itself and is never returned to this page.
  const handleExportKeys = async () => {
    setExporting(true);
    try {
      await invokeSnap({ method: 'exportZcashSecret' });
    } catch (err) {
      console.warn('Key export cancelled or failed:', err);
    } finally {
      setExporting(false);
    }
  };

  const BalanceCards: BalanceCard[] = [
    {
      name: 'Total Balance',
      icon: <CoinsSvg />,
      balance: totalBalance,
    },
    {
      name: 'Shielded Balance',
      icon: <ShieldSvg />,
      balance: shieldedBalance,
    },
    {
      name: 'Unshielded Balance',
      icon: <ShieldDividedSvg />,
      balance: unshieldedBalance,
    },
  ];

  const renderBalanceCard = ({ name, balance, icon }: BalanceCard) => {
    return (
      <div
        key={name}
        className="grow shrink min-w-[317px] basis-0 p-6 bg-white rounded-xl border border-[#afafaf] flex-col justify-start items-start gap-2 inline-flex"
      >
        {icon}
        <div className="self-stretch text-[#595959] text-sm font-semibold font-inter leading-[21px]">
          {name}
        </div>
        <div className="self-stretch justify-start items-center gap-2 inline-flex">
          <div className="text-black text-2xl font-medium font-['Inter'] leading-9">
            {zatsToZec(balance)} ZEC
          </div>
        </div>
        {name === 'Total Balance' && hasPending && (
          <div className="text-[#595959] text-sm font-inter">
            {zatsToZec(spendableBalance)} ZEC spendable
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="pb-[72px] mt-[46px] flex-col justify-center items-center gap-6 inline-flex">
      <div className="py-6 self-start  gap-3 inline-flex">
        <div className="grow shrink basis-0 flex-col justify-start items-start gap-2 inline-flex">
          <div className="self-stretch text-black text-[44px] font-semibold leading-[52.80px]">
            Account summary
          </div>
        </div>
      </div>
      <div
        className={
          'rounded-2xl justify-start items-center gap-6 flex flex-col min-[1000px]:flex-row'
        }
      >
        {BalanceCards.map((card) => renderBalanceCard(card))}
      </div>
      {pendingTxs.length > 0 && (
        <div className="w-full p-4 bg-amber-50 border border-amber-200 rounded-xl flex flex-col gap-2">
          {pendingTxs.map((tx) => (
            <div key={tx.txid} className="flex items-center gap-3">
              <span className="text-amber-600 text-lg">⏳</span>
              <span className="text-amber-800 font-medium">
                {tx.tx_type} {zatsToZec(tx.value)} ZEC — pending (may be on-chain)
              </span>
              <button
                onClick={() => handleRebroadcast(tx.txid)}
                disabled={rebroadcasting === tx.txid}
                className="ml-auto text-sm text-amber-700 underline disabled:opacity-50"
              >
                {rebroadcasting === tx.txid ? 'Rebroadcasting…' : 'Rebroadcast'}
              </button>
            </div>
          ))}
          {rebroadcastMsg && (
            <div className="text-amber-800 text-sm">{rebroadcastMsg}</div>
          )}
        </div>
      )}
      <BlockHeightCard
        state={state}
        syncedFrom={snapState?.webWalletSyncStartBlock}
        onFullResync={fullResync}
      />
      <div className="w-full p-6 bg-white rounded-xl border border-[#afafaf] flex flex-col gap-3">
        <div className="text-black text-lg font-semibold font-inter">
          Export Zcash keys
        </div>
        <div className="text-[#595959] text-sm font-inter">
          Reveal your Zcash wallet&apos;s recovery phrase to import this wallet
          into another Zcash wallet (e.g. Zodl or Zkool). The phrase is shown
          securely inside MetaMask and is different from your MetaMask Secret
          Recovery Phrase.
        </div>
        <button
          onClick={handleExportKeys}
          disabled={exporting || !installedSnap}
          className="self-start px-4 py-2 bg-black text-white rounded-lg text-sm font-medium disabled:opacity-50"
        >
          {exporting ? 'Opening MetaMask…' : 'Export Zcash keys'}
        </button>
      </div>
      {/* Legacy recovery applies only once the browser is genuinely on the portable account —
          i.e. v2 AND no switch still being finished (a committed-but-unfinished switch still shows
          the legacy wallet, so recovery would run against the wrong account). */}
      <LegacyRecoveryBanner
        enabled={!onLegacyDerivation && !hasPendingMigration && !!installedSnap}
      />

      {/* Ambiguous returning-vs-new wallet: nothing indicated prior use, so scanning started at the
          chain tip. Offer a conservative full-history rescan so a returning user's earlier funds
          aren't missed, without forcing a slow scan on a genuinely new wallet. */}
      {state.uncertainRecovery && installedSnap && (
        <div className="w-full p-6 bg-white rounded-xl border border-[#afafaf] flex flex-col gap-3">
          <div className="text-black text-lg font-semibold font-inter">
            Have you used this wallet before?
          </div>
          <div className="text-amber-700 text-sm font-inter">
            We found no local history for this wallet, so syncing started from
            the latest block. If you&apos;ve used it before on another device or
            browser, scan the full history to recover your earlier funds. This
            can take a while.
          </div>
          <button
            onClick={handleConservativeRescan}
            disabled={rescanning || state.syncInProgress}
            className="self-start px-4 py-2 bg-black text-white rounded-lg text-sm font-medium disabled:opacity-50"
          >
            {rescanning ? 'Scanning full history…' : 'Scan full history'}
          </button>
        </div>
      )}

      {/* Finishing an in-flight switch. Shown independently of the legacy prompt: once the Snap
          flips to v2 the prompt is hidden, which would otherwise strand a switch whose browser
          rebuild never finished. */}
      {hasPendingMigration && installedSnap && (
        <div className="w-full p-6 bg-white rounded-xl border border-[#afafaf] flex flex-col gap-3">
          <div className="text-black text-lg font-semibold font-inter">
            Finish switching to your portable account
          </div>
          <div className="text-amber-700 text-sm font-inter">
            The switch to your portable account has started but wasn&apos;t
            finished. Complete it below — do not migrate again. Until it finishes, the balance and addresses shown may still
            be your legacy account&apos;s, so finish switching before receiving
            new funds.
          </div>
          <button
            onClick={handleFinishSwitching}
            disabled={migrationInProgress}
            className="self-start px-4 py-2 bg-black text-white rounded-lg text-sm font-medium disabled:opacity-50"
          >
            {migrationInProgress ? migrationStatus : 'Finish switching'}
          </button>
          {migrationStatus === MigrationStatus.DONE && (
            <div className="text-green-700 text-sm font-inter">
              Migration complete — this wallet now uses your portable account.
            </div>
          )}
          {migrationError && (
            <div className="text-red-600 text-sm font-inter">
              {migrationError}
            </div>
          )}
        </div>
      )}

      {/* Initial upgrade offer: only while still on the legacy account and nothing already in flight. */}
      {onLegacyDerivation && installedSnap && !hasPendingMigration && (
        <div className="w-full p-6 bg-white rounded-xl border border-[#afafaf] flex flex-col gap-3">
          <div className="text-black text-lg font-semibold font-inter">
            Upgrade to a portable Zcash account
          </div>
          <div className="text-[#595959] text-sm font-inter">
            Your current Zcash account cannot be exported to other wallets. Move
            your funds to a new portable account to get a recovery phrase you can
            import anywhere. This sends a transaction you approve in MetaMask.
          </div>
          <div className="text-[#595959] text-xs font-inter">
            Privacy note: this moves your whole balance in one transaction and
            may combine funds across Zcash&apos;s shielded pools, so the amount
            moved can be visible on the public blockchain.
          </div>
          {migrationWarning && !migrationInProgress && (
            <div className="text-amber-700 text-sm font-inter">
              {migrationWarning}
            </div>
          )}
          <button
            onClick={handleMigrate}
            disabled={migrationInProgress}
            className="self-start px-4 py-2 bg-black text-white rounded-lg text-sm font-medium disabled:opacity-50"
          >
            {migrationInProgress
              ? migrationStatus
              : switchWithoutSweep
                ? 'Switch to portable account'
                : 'Move funds to portable account'}
          </button>
          {migrationStatus === MigrationStatus.DONE && (
            <div className="text-green-700 text-sm font-inter">
              Migration complete — this wallet now uses your portable account.
            </div>
          )}
          {migrationError && (
            <div className="text-red-600 text-sm font-inter">
              {migrationError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default AccountSummary;
