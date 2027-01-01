export type GetSnapsResponse = Record<string, Snap>;

export type Snap = {
  permissionName: string;
  id: string;
  version: string;
  initialPermissions: Record<string, unknown>;
};

export type SignPcztDetails = {
  pcztHexTring: string;
  signDetails: {
    recipient: string;
    amount: string;
  };
};

/**
 * Cached balance stored in snap state for recovery after cookie/IndexedDB clears.
 */
export type LastKnownBalance = {
  shielded: number;     // sapling + orchard (in zats)
  unshielded: number;   // transparent (in zats)
  timestamp: number;    // When last updated (ms)
};

/**
 * Snap persistent state stored via snap_manageState.
 * Uses `| null` instead of optional to match snap's Json-compatible type.
 */
export interface SnapState {
  webWalletSyncStartBlock: string;
  lastKnownBalance: LastKnownBalance | null;
  hasPendingTx: boolean | null;
  // Key-derivation version for this account. Absent → legacy v1. Set to 2 by the
  // Snap's completeMigration; the dApp cannot change it (see snap setSnapState.tsx).
  derivationVersion?: 1 | 2;
  // Txid of an in-flight migration sweep (durable mirror of the IndexedDB marker).
  pendingMigrationTxid?: string | null;
  // Legacy (v1) seed fingerprint this account migrated FROM, recorded by the Snap's completeMigration.
  // Lets the dApp confirm a browser wallet still on this fingerprint is this account's own legacy side
  // before auto-rebuilding it onto the portable account. Not secret (an account label).
  migratedFromFingerprint?: string | null;
}
