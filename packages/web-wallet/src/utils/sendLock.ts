import { NETWORK } from '../config/constants';
import { getWalletIdentity } from './pendingBroadcast';

// Cross-tab exclusive lock around every build → sign → prove → broadcast section. Checking for an
// unresolved payment and recording a new one are separate async steps with a long gap between them,
// so without mutual exclusion two tabs of one wallet could both pass the check and both broadcast.
//
// It fails closed: if exclusion can't be guaranteed (no Web Locks API, or the wallet identity that
// names the lock can't be read) the send is refused before anything is built. The wallet already
// needs a cross-origin-isolated secure context, where every supported browser provides Web Locks.
//
// The lock only serializes callers. It does not refresh another tab's in-memory wallet, so holders
// must reconcile the durable payment records (settlePendingBroadcasts) before building a payment.

export type SendLockFailure = 'held' | 'unavailable' | 'no-identity';

const FAILURE_MESSAGE: Record<SendLockFailure, string> = {
  held:
    'Another transaction from this wallet is already in progress, possibly in another tab. ' +
    'Nothing was sent from here. Check its status before trying again.',
  unavailable:
    'Nothing was sent. This browser could not confirm that no other tab is sending from this ' +
    'wallet. Reload the page and try again.',
  'no-identity':
    'Nothing was sent. The wallet could not confirm which account is active in this browser. ' +
    'Reload the page and try again. If this keeps happening, run a Full Resync.',
};

/** The send never started: nothing was built, signed or broadcast by this caller. */
export class SendLockError extends Error {
  readonly reason: SendLockFailure;

  constructor(reason: SendLockFailure) {
    super(FAILURE_MESSAGE[reason]);
    this.name = 'SendLockError';
    this.reason = reason;
  }
}

async function sendLockName(): Promise<string> {
  const fp = await getWalletIdentity().catch(() => '');
  if (!fp) throw new SendLockError('no-identity');
  return `zcash-send:${NETWORK}:${fp}`;
}

/**
 * Run `section` while holding this wallet's send lock, releasing it however `section` ends. Throws
 * SendLockError without running it if the lock can't be taken right now. Not reentrant.
 */
export async function withSendLock<T>(section: () => Promise<T>): Promise<T> {
  const name = await sendLockName();
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) throw new SendLockError('unavailable');

  let entered = false;
  try {
    return (await locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new SendLockError('held');
      entered = true;
      return section();
    })) as T;
  } catch (e) {
    // A rejection from before the section ran is a failure of the lock service itself.
    if (entered || e instanceof SendLockError) throw e;
    console.warn('Send lock request failed:', e);
    throw new SendLockError('unavailable');
  }
}
