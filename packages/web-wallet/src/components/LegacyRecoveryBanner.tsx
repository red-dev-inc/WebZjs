import { useEffect, useRef } from 'react';
import { useLegacyRecovery } from '../hooks/useLegacyRecovery';
import { zatsToZec } from '../utils/zatsToZec';
import { SHIELDING_THRESHOLD_ZATS } from '../config/constants';

/**
 * Post-migration banner. Silently probes the legacy (v1) account for funds that arrived after the
 * switch and offers a consent-gated sweep into the portable (v2) account. Renders nothing unless
 * the wallet has migrated (`enabled`) and there is something to show.
 */
export default function LegacyRecoveryBanner({ enabled }: { enabled: boolean }) {
  const {
    status,
    error,
    shieldedZats,
    transparentZats,
    probe,
    recover,
    shieldTransparent,
  } = useLegacyRecovery();

  // One silent detection pass per enablement (uses a cached view-only key; no dialog unless enabled).
  // Guarded by a ref so it fires exactly once: `probe`/`triggerRescan` change identity while a scan
  // runs, and re-running the effect on that would re-enroll and re-scan in a loop.
  const didProbe = useRef(false);
  useEffect(() => {
    if (enabled && !didProbe.current) {
      didProbe.current = true;
      void probe({ interactive: false });
    }
    if (!enabled) didProbe.current = false;
  }, [enabled, probe]);

  if (!enabled) return null;
  if (status === 'idle' || status === 'done') return null;

  const card =
    'w-full p-6 bg-white rounded-xl border border-[#afafaf] flex flex-col gap-3';
  const heading = 'text-black text-lg font-semibold font-inter';
  const body = 'text-[#595959] text-sm font-inter';
  const btn =
    'self-start px-4 py-2 bg-black text-white rounded-lg text-sm font-medium disabled:opacity-50';

  if (status === 'needs-consent') {
    return (
      <div className={card}>
        <div className={heading}>Check your old account for leftover funds</div>
        <div className={body}>
          Funds sent to your pre-migration addresses stay in your old (legacy)
          account and are not shown here. Check it for any balance so it can be
          recovered into your portable account.
        </div>
        <button className={btn} onClick={() => void probe({ interactive: true })}>
          Check old account
        </button>
      </div>
    );
  }

  if (status === 'probing') {
    return (
      <div className={card}>
        <div className={heading}>Checking your old account…</div>
        <div className={body}>Scanning the legacy account for funds.</div>
      </div>
    );
  }

  if (status === 'shield-submitted') {
    return (
      <div className={card}>
        <div className={heading}>Shielding submitted</div>
        <div className={body}>
          Your transparent legacy funds are being shielded. Once the transaction
          confirms, re-check your old account to recover the shielded balance
          into your portable account.
        </div>
        <button className={btn} onClick={() => void probe({ interactive: true })}>
          Re-check old account
        </button>
      </div>
    );
  }

  const shielded = Number(shieldedZats);
  const transparent = Number(transparentZats);
  const busy = status === 'recovering' || status === 'shielding';

  return (
    <div className={card}>
      <div className={heading}>Legacy funds detected</div>
      <div className={body}>
        {shielded > 0 ? (
          <>
            Your old account holds about <b>{zatsToZec(shielded)} ZEC</b> of
            shielded funds. Recover them into your portable account.
          </>
        ) : (
          'Your old account holds transparent funds only.'
        )}
      </div>
      <div className="text-[#595959] text-xs font-inter">
        Privacy note: this moves the balance in one transaction and may combine
        funds across Zcash&apos;s shielded pools, so the amount moved can be
        visible on the public blockchain.
      </div>
      {status === 'error' && error && (
        <div className="text-red-600 text-sm font-inter">{error}</div>
      )}
      <button
        className={btn}
        disabled={busy || shielded <= 0}
        onClick={() => void recover()}
      >
        {status === 'recovering'
          ? 'Recovering…'
          : 'Recover to my portable account'}
      </button>
      {transparent > SHIELDING_THRESHOLD_ZATS && (
        <div className="flex flex-col gap-2 border-t border-[#ededed] pt-3">
          <div className="text-amber-700 text-xs font-inter">
            It also holds about {zatsToZec(transparent)} ZEC of transparent
            funds. These must be shielded first; afterwards they can be recovered
            like the shielded balance.
          </div>
          <button
            className={btn}
            disabled={busy}
            onClick={() => void shieldTransparent()}
          >
            {status === 'shielding'
              ? 'Shielding…'
              : 'Shield transparent funds'}
          </button>
        </div>
      )}
      {transparent > 0 && transparent <= SHIELDING_THRESHOLD_ZATS && (
        <div className="text-[#595959] text-xs font-inter border-t border-[#ededed] pt-3">
          It also holds about {zatsToZec(transparent)} ZEC of transparent funds,
          too small to shield economically, so they are left in the legacy
          account.
        </div>
      )}
    </div>
  );
}
