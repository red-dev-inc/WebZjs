import { useNavigate } from 'react-router-dom';
import { TransferBalanceFormType } from '../../pages/TransferBalance/useTransferBalanceForm';
import React from 'react';
import { CheckSVG, WarningSVG } from '../../assets';
import Button from '../Button/Button';
import TransactionStatusCard from '../TransactionStatusCard/TransactionStatusCard';
import { PcztTransferStatus } from 'src/hooks/usePCZT';
import Loader from 'src/components/Loader/Loader';

interface TransferResultProps {
  pcztTransferStatus: PcztTransferStatus;
  resetForm: TransferBalanceFormType['resetForm'];
  isShieldTransaction?: boolean;
  errorMessage?: string | null;
  broadcastTxid?: string | null;
  onRebroadcast?: () => void | Promise<void>;
}

export function TransferResult({
  pcztTransferStatus,
  resetForm,
  isShieldTransaction,
  errorMessage,
  broadcastTxid,
  onRebroadcast,
}: TransferResultProps): React.JSX.Element {
  const navigate = useNavigate();

  const actionWord = isShieldTransaction ? 'Shielding' : 'Transfer';

  switch (pcztTransferStatus) {
    case PcztTransferStatus.SEND_SUCCESSFUL:
      return <TransactionStatusCard
        headText={`${actionWord} complete`}
        statusMessage={`Your transaction has been sent.`}
        icon={<CheckSVG />}
      >
        <Button
          onClick={() =>
            navigate('/dashboard/account-summary', { replace: true })
          }
          label={`Back to Account Summary`}
        />
        {!isShieldTransaction && (
          <Button
            variant="secondary"
            classNames="border-[#0e0e0e]"
            onClick={() => resetForm()}
            label={'Make Another Transfer'}
          />
        )}
      </TransactionStatusCard>

    case PcztTransferStatus.SEND_ERROR:
      return <TransactionStatusCard
        headText={`${actionWord} incomplete`}
        statusMessage={errorMessage || 'Your transaction has not been sent.'}
        icon={<WarningSVG />}
      >

        {!isShieldTransaction && (
          <Button
            variant="primary"
            onClick={() => resetForm()}
            label={'Try Again'}
          />
        )}
      </TransactionStatusCard>

    case PcztTransferStatus.BROADCAST_UNKNOWN:
      // The tx is stored and may already be on-chain. Offer a rebroadcast of the SAME tx
      // (idempotent) — never a fresh payment, which could pay the recipient twice.
      return <TransactionStatusCard
        headText={`${actionWord} still pending`}
        statusMessage={
          errorMessage ||
          'This transaction may have been broadcast and could still be mined. Rebroadcast it ' +
            'or wait — do not create a new payment.'
        }
        icon={<WarningSVG />}
      >
        {broadcastTxid && (
          <>
            <div className="text-center text-[#4f4f4f] text-sm font-['Roboto'] break-all">
              Pending transaction: {broadcastTxid}
            </div>
            <Button
              variant="primary"
              onClick={() => onRebroadcast?.()}
              label={'Rebroadcast transaction'}
            />
          </>
        )}
        <Button
          variant="secondary"
          classNames="border-[#0e0e0e]"
          onClick={() =>
            navigate('/dashboard/account-summary', { replace: true })
          }
          label={'Check status in Account Summary'}
        />
      </TransactionStatusCard>

    case PcztTransferStatus.SEND_BLOCKED:
      // Nothing was built, so there is nothing to rebroadcast; every new attempt is checked again.
      return <TransactionStatusCard
        headText={`${actionWord} not started`}
        statusMessage={errorMessage || 'Nothing was sent.'}
        icon={<WarningSVG />}
      >
        <Button
          variant="primary"
          onClick={() =>
            navigate('/dashboard/account-summary', { replace: true })
          }
          label={'Check status in Account Summary'}
        />
        {!isShieldTransaction && (
          <Button
            variant="secondary"
            classNames="border-[#0e0e0e]"
            onClick={() => resetForm()}
            label={'Back to Transfer'}
          />
        )}
      </TransactionStatusCard>

    default:
      return <TransactionStatusCard
        headText={`${actionWord} in progress...`}
        statusMessage={pcztTransferStatus}
        icon={<Loader />}
      />
  }

}

