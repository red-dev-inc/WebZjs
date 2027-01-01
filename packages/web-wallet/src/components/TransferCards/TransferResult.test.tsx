import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('src/hooks/usePCZT', () => ({
  PcztTransferStatus: {
    SEND_SUCCESSFUL: 'ok',
    SEND_ERROR: 'error',
    BROADCAST_UNKNOWN: 'unknown',
    SEND_BLOCKED: 'blocked',
  },
}));
vi.mock('../../assets', () => ({
  CheckSVG: () => null,
  WarningSVG: () => null,
}));

import { TransferResult } from './TransferResult';

const show = (status: string, broadcastTxid: string | null = null) =>
  render(
    <MemoryRouter>
      <TransferResult
        pcztTransferStatus={status as never}
        resetForm={() => {}}
        errorMessage="reason"
        broadcastTxid={broadcastTxid}
      />
    </MemoryRouter>,
  );

describe('TransferResult', () => {
  it('shows the pending transaction with its rebroadcast action', () => {
    show('unknown', 'abc123');
    expect(screen.getByText(/abc123/)).toBeInTheDocument();
    expect(screen.getByText('Rebroadcast transaction')).toBeInTheDocument();
    expect(screen.queryByText('Try Again')).toBeNull();
  });

  it('offers no rebroadcast when the send never started', () => {
    show('blocked');
    expect(screen.getByText('Transfer not started')).toBeInTheDocument();
    expect(screen.queryByText('Rebroadcast transaction')).toBeNull();
  });
});
