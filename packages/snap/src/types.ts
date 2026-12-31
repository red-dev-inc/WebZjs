import type { Json } from '@metamask/snaps-sdk';

export type SetBirthdayBlockParams = { latestBlock: number };

export type SignPcztParams = {
  pcztHexTring: string;
  signDetails: {
    recipient: string;
    amount: string;
  };
};

/**
 * Cached balance stored in snap state for recovery after cookie/IndexedDB clears.
 * All fields are Json-compatible (number extends Json).
 */
export type LastKnownBalance = {
  shielded: number; // sapling + orchard (in zats)
  unshielded: number; // transparent (in zats)
  timestamp: number; // When last updated (ms)
};

/**
 * Snap persistent state stored via snap_manageState.
 * Must be Json-serializable (no undefined values).
 * Optional fields use `| null` instead of `?` to maintain Json compatibility.
 */
export type SnapState = {
  webWalletSyncStartBlock: string;
  lastKnownBalance: LastKnownBalance | null;
  hasPendingTx: boolean | null;
  // Key-derivation version for this account (see utils/getSeed.ts).
  // Absent → legacy v1 (never silently switch an existing account).
  derivationVersion?: number;
  // Txid of an in-flight migration sweep (durable mirror of the dApp's IndexedDB marker).
  // Writable only via the dedicated setPendingMigration op, and only after a sweep was approved.
  pendingMigrationTxid?: string | null;
  // The expected txid of a sweep the Snap just approved (signMigration), computed from the signed
  // PCZT's effecting data. Gates setPendingMigration so the recorded marker can only be the exact
  // transaction the user approved, not any txid the page supplies. Cleared on completeMigration.
  migrationSweepApproved?: string | null;
  // Set when completeMigration switches this account to v2: the legacy (v1) seed fingerprint this
  // account migrated FROM. Lets the dApp verify that a browser wallet still holding the legacy identity
  // is this account's own legacy counterpart before auto-rebuilding it onto the portable account, so an
  // unrelated wallet is never mistaken for the migration's legacy side. Not secret (an account label).
  migratedFromFingerprint?: string | null;
} & Record<string, Json>;
