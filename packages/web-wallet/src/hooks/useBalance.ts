import { useMemo } from 'react';
import { useWebZjsContext } from '../context/WebzjsContext';
import { useMetaMaskContext } from '../context/MetamaskContext';
import { deriveBalances } from '../utils/balanceDerivation';

const useBalance = () => {
  const { state } = useWebZjsContext();
  const { snapState } = useMetaMaskContext();

  const activeBalanceReport = useMemo(() => {
    return state.summary?.account_balances.find(
      ([accountId]: [number]) => accountId === state.activeAccount,
    );
  }, [state.activeAccount, state.summary?.account_balances]);

  // Account summary balances; the ZIP-315 derivation and cache fallback live in deriveBalances.
  const balances = useMemo(
    () =>
      deriveBalances(
        activeBalanceReport?.[1],
        snapState?.lastKnownBalance,
        !!state.webWallet,
      ),
    [activeBalanceReport, snapState?.lastKnownBalance, state.webWallet],
  );

  return balances;
};

export default useBalance;
