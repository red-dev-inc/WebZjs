// Pure birthday-selection logic for rebuilding a wallet, split out of useWebzjsActions so it can be
// unit-tested without the wallet/wasm module.

import { NU5_ACTIVATION } from '../config/constants';

/**
 * Pick the birthday for rebuilding a wallet, distinguishing a brand-new wallet from a returning one
 * whose local data was cleared. Prefer the earliest saved birthday (Snap state or the IndexedDB
 * mirror). With none saved: if the wallet shows signs of prior activity (a cached balance, or an
 * already-migrated account) it is a returning wallet, so scan conservatively from NU5 rather than the
 * tip — which would skip every earlier deposit; only a wallet with no history at all uses the tip.
 * Always clamped to >= NU5.
 */
export function resolveRebuildBirthday(args: {
  snapBirthday?: number;
  idbBirthday?: number;
  hasPriorActivity: boolean;
  latestBlock: number;
}): number {
  const candidates = [args.snapBirthday, args.idbBirthday].filter(
    (b): b is number => typeof b === 'number' && Number.isFinite(b) && b > 0,
  );
  let birthday: number;
  if (candidates.length) {
    birthday = Math.min(...candidates);
  } else if (args.hasPriorActivity) {
    birthday = NU5_ACTIVATION;
  } else {
    birthday = args.latestBlock;
  }
  return Math.max(Math.floor(birthday), NU5_ACTIVATION);
}
