import { set, get, update, del } from 'idb-keyval';
import { NETWORK } from '../config/constants';

// Durable records of transactions we are about to broadcast, written to IndexedDB *before* the
// network submission so that an interrupted tab or a failed post-broadcast DB flush cannot erase
// the evidence the double-pay guard relies on. On the next load `reconcilePendingBroadcasts`
// re-ingests and rebroadcasts these exact bytes (idempotent) rather than letting the wallet build
// a second, note-disjoint payment of the same funds.
//
// Stored as a map of independent reservations keyed by a fresh id, mutated atomically, so two tabs
// or a payment and a legacy recovery running at once never clobber each other's record. Each record
// is scoped to the network and the wallet identity that created it, so it is never rebroadcast under
// a different wallet or network.
const PENDING_BROADCASTS_KEY = 'pending-broadcasts';
const WALLET_IDENTITY_KEY = 'wallet-identity-fp';

// Durable txid of a broadcast-but-not-yet-committed migration sweep. Defined here (not only in the
// migration hook) so startup reconcile can restore it after rebroadcasting an interrupted sweep.
export const PENDING_MIGRATION_TXID_KEY = 'pendingMigrationTxid';

// Marks that the switch to v2 is recorded in the Snap but the browser wallet has not yet been
// rebuilt onto the portable account. Scoped like the txid so a second wallet sharing this storage
// can't see or clear another wallet's owed rebuild.
export const POST_SWITCH_RESYNC_KEY = 'postSwitchResyncPending';

// A v1 → v2 migration spans two wallet identities: the browser's active fingerprint flips from the
// legacy key to the portable key partway through the rebuild. Scoping the markers to the *current*
// fingerprint would orphan them the moment the identity changes; a single network-wide pin would let an
// unrelated wallet read and clear them, OR be overwritten when a second wallet starts its own migration.
// So each migration is its own record, keyed by its canonical (legacy) fingerprint, with a per-
// fingerprint POINTER from each participant (legacy, and portable once known) to that canonical key:
//   migrationParticipant:<net>:<fp>  ->  canonical legacy fp
//   migrationScope:<net>:<canonical> ->  { canonical, participants[] }   (for enumeration + cleanup)
// The active wallet's markers resolve through its own pointer only, so two migrations coexist, an
// unrelated wallet sees nothing, and cleanup touches only the records the active wallet actually owns.
const MIGRATION_SCOPE_KEY = 'migrationScope';
const MIGRATION_PARTICIPANT_KEY = 'migrationParticipant';

interface MigrationScope {
  // Canonical scope key for the markers (the legacy fp pinned first), stable across the transition.
  canonical: string;
  // Fingerprints that resolve to this record: the legacy fp, and the portable fp once it is known.
  participants: string[];
}

async function participantKey(fp: string): Promise<string> {
  return `${MIGRATION_PARTICIPANT_KEY}:${NETWORK}:${fp}`;
}

async function recordKey(canonical: string): Promise<string> {
  return `${MIGRATION_SCOPE_KEY}:${NETWORK}:${canonical}`;
}

// The canonical migration key the GIVEN fingerprint belongs to, or undefined if it is in none.
async function canonicalFor(fp: string): Promise<string | undefined> {
  return (await get(await participantKey(fp))) as string | undefined;
}

// Pin a migration to the active (legacy) fingerprint when the sweep is built. Each migration is its own
// record keyed by that fingerprint, so starting one never disturbs another already in flight. Idempotent
// on the same legacy fp (a follow-up sweep keeps the existing record and its participants).
export async function setMigrationScopeFp(fp: string): Promise<void> {
  if ((await canonicalFor(fp)) === fp) return; // already pinned as its own canonical
  await set(await participantKey(fp), fp);
  await set(await recordKey(fp), {
    canonical: fp,
    participants: [fp],
  } satisfies MigrationScope);
}

// Record the portable fingerprint as the migration's second participant, so marker reads/writes keep
// resolving after the browser identity flips to the portable account. Attaches to the migration the
// ACTIVE (legacy) wallet currently owns; no-op if the active wallet has no migration pinned.
// Returns false ONLY on an ownership conflict (the fingerprint already belongs to a DIFFERENT
// migration), so the caller can stop before changing the active wallet rather than rebuild onto a
// scope that would not resolve this account's markers. Attaching, already-ours, and no-migration-to-
// attach all return true (not conflicts).
export async function addMigrationParticipant(fp: string): Promise<boolean> {
  const canonical = await canonicalFor(await currentWalletFp());
  if (!canonical) return true;
  const owner = await canonicalFor(fp);
  if (owner === canonical) return true; // already ours
  // Ownership check: never steal a fingerprint that already belongs to a DIFFERENT migration — that
  // would corrupt the other record's resolution. Signal the conflict so the caller halts.
  if (owner !== undefined) {
    console.warn(
      'Migration: refusing to attach a participant already owned by another migration',
    );
    return false;
  }
  await set(await participantKey(fp), canonical);
  const rec = (await get(await recordKey(canonical))) as
    | MigrationScope
    | undefined;
  if (rec && !rec.participants.includes(fp)) {
    await set(await recordKey(canonical), {
      ...rec,
      participants: [...rec.participants, fp],
    } satisfies MigrationScope);
  }
  return true;
}

// The canonical marker scope for the ACTIVE wallet: the legacy fp of the migration it participates in,
// otherwise the active wallet's own fingerprint (full isolation from any other wallet's migration).
export async function getMigrationScopeFp(): Promise<string> {
  const current = await currentWalletFp();
  return (await canonicalFor(current)) ?? current;
}

// Clear ONLY the migration the active wallet owns (resolved through its own pointer): every participant
// pointer and the record. Another wallet's migration is never touched (ownership-checked cleanup).
export async function delMigrationScopeFp(): Promise<void> {
  const canonical = await canonicalFor(await currentWalletFp());
  if (!canonical) return;
  const rec = (await get(await recordKey(canonical))) as
    | MigrationScope
    | undefined;
  const participants = rec?.participants ?? [canonical];
  for (const p of participants) {
    // Ownership check: only delete a participant pointer that STILL points at this migration. A pointer
    // since reassigned to (or reclaimed by) another record must not be clobbered by this cleanup.
    if ((await canonicalFor(p)) === canonical) {
      await del(await participantKey(p)).catch(() => undefined);
    }
  }
  await del(await recordKey(canonical)).catch(() => undefined);
}

// Migration markers are scoped to the resolved migration identifier + network (see above), so they stay
// addressable across the v1 → v2 identity change yet invisible to unrelated wallets. The Snap holds the
// authoritative copy of the txid (per MetaMask account); these are the local mirror.
async function scopedKey(base: string): Promise<string> {
  return `${base}:${NETWORK}:${await getMigrationScopeFp()}`;
}

export async function getPendingMigrationTxid(): Promise<string | undefined> {
  const v = (await get(await scopedKey(PENDING_MIGRATION_TXID_KEY))) as
    | string
    | undefined;
  return v || undefined;
}

// Returns whether the write is durably stored, so the caller can keep its broadcast reservation
// (the only other durable link to the sweep) until at least one durable marker exists.
export async function setPendingMigrationTxid(txid: string): Promise<boolean> {
  try {
    await set(await scopedKey(PENDING_MIGRATION_TXID_KEY), txid);
    return true;
  } catch (e) {
    console.warn('Could not persist pending-migration txid to IndexedDB', e);
    return false;
  }
}

export async function delPendingMigrationTxid(): Promise<void> {
  await del(await scopedKey(PENDING_MIGRATION_TXID_KEY)).catch(() => undefined);
}

export async function getPostSwitchResync(): Promise<boolean> {
  return !!(await get(await scopedKey(POST_SWITCH_RESYNC_KEY)).catch(
    () => undefined,
  ));
}

// Returns whether the marker is durably stored. A dropped write must not be silently ignored: it is
// the record that a committed switch still owes a browser rebuild, so the caller keeps the wallet from
// being treated as finished.
export async function setPostSwitchResync(): Promise<boolean> {
  try {
    await set(await scopedKey(POST_SWITCH_RESYNC_KEY), '1');
    return true;
  } catch (e) {
    console.warn('Could not persist post-switch-resync marker to IndexedDB', e);
    return false;
  }
}

export async function delPostSwitchResync(): Promise<void> {
  await del(await scopedKey(POST_SWITCH_RESYNC_KEY)).catch(() => undefined);
}

// Chain height captured when the sweep was built — the birthday for rebuilding the browser onto the
// portable (v2) account. Scoped so one wallet's switch height can never drive another's rebuild.
const POST_SWITCH_BIRTHDAY_KEY = 'postSwitchBirthday';

export async function getPostSwitchBirthday(): Promise<number | undefined> {
  const v = Number(
    await get(await scopedKey(POST_SWITCH_BIRTHDAY_KEY)).catch(() => undefined),
  );
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

// Keep the EARLIEST height across all attempts: a partial sweep followed by a follow-up sweep must
// still rebuild v2 from before the first sweep mined, or the first sweep's funds (which predate the
// later attempt) would be scanned past and hidden. The read-modify-write is done through idb-keyval's
// atomic update() (one transaction), so a concurrent write can't race the min past each other; only
// ever lowers the stored value. Returns whether the value is durably stored (false on write failure),
// so a dropped write is surfaced rather than silently ignored.
export async function setPostSwitchBirthday(height: number): Promise<boolean> {
  if (!Number.isFinite(height) || height <= 0) return false;
  try {
    const key = await scopedKey(POST_SWITCH_BIRTHDAY_KEY);
    await update(key, (old) => {
      const prev = Number(old);
      return Number.isFinite(prev) && prev > 0 && prev <= height
        ? String(prev)
        : String(height);
    });
    return true;
  } catch (e) {
    console.warn('Could not persist post-switch birthday to IndexedDB', e);
    return false;
  }
}

export async function delPostSwitchBirthday(): Promise<void> {
  await del(await scopedKey(POST_SWITCH_BIRTHDAY_KEY)).catch(() => undefined);
}

// Set when the earliest switch-height could not be durably recorded. While it is set, the rebuild must
// NOT trust the stored switch height (a later attempt's larger height could otherwise become the start
// and scan past an earlier mined sweep); it falls back to a conservative scan instead. Cleared only when
// the rebuild succeeds (alongside the height).
const POST_SWITCH_BIRTHDAY_UNCERTAIN_KEY = 'postSwitchBirthdayUncertain';

// In-memory fallback for the window where the durable uncertainty write itself FAILS. If both the height
// write and this flag's write fail, nothing is persisted; were storage to recover, a later retry could
// store a (larger) height and read a clean absent flag — selecting a start AFTER an earlier mined sweep.
// Latching it in memory keeps the rebuild conservative for the rest of this session regardless. (A full
// page reload still clears it; the durable flag and the Snap-held sweep txid cover recovery across that.)
let sessionBirthdayUncertain = false;

// Returns whether the uncertainty flag was durably stored. On a failed write it is NOT silently
// swallowed: the in-memory latch is set so the rebuild still scans conservatively this session.
export async function markPostSwitchBirthdayUncertain(): Promise<boolean> {
  try {
    await set(await scopedKey(POST_SWITCH_BIRTHDAY_UNCERTAIN_KEY), '1');
    return true;
  } catch (e) {
    console.warn('Could not persist post-switch birthday uncertainty', e);
    sessionBirthdayUncertain = true;
    return false;
  }
}

export async function isPostSwitchBirthdayUncertain(): Promise<boolean> {
  if (sessionBirthdayUncertain) return true;
  try {
    return !!(await get(await scopedKey(POST_SWITCH_BIRTHDAY_UNCERTAIN_KEY)));
  } catch (e) {
    // Unreadable metadata is treated as uncertain (conservative): a persistent storage failure can
    // leave neither the height nor this flag, so the rebuild must fall back to a full scan rather than
    // trust a height it cannot verify.
    console.warn(
      'Could not read post-switch birthday uncertainty; assuming uncertain',
      e,
    );
    return true;
  }
}

export async function clearPostSwitchBirthdayUncertain(): Promise<void> {
  sessionBirthdayUncertain = false;
  await del(await scopedKey(POST_SWITCH_BIRTHDAY_UNCERTAIN_KEY)).catch(
    () => undefined,
  );
}

// Durable (per network) flag that a wallet was (re)built with no evidence of prior use, so it started
// scanning at the tip and the UI should offer a conservative full-history rescan. Persisted so the
// offer stays discoverable across a reload (which loads the stored wallet without re-deciding). Scoped
// by network only — not the wallet fingerprint, which may not be committed yet when this is written,
// and there is only one active wallet per browser — so rehydration after reload always finds it.
const UNCERTAIN_RECOVERY_KEY = 'uncertainRecovery';

async function uncertainRecoveryName(): Promise<string> {
  return `${UNCERTAIN_RECOVERY_KEY}:${NETWORK}`;
}

export async function setUncertainRecoveryFlag(value: boolean): Promise<void> {
  const key = await uncertainRecoveryName();
  if (value) await set(key, '1').catch(() => undefined);
  else await del(key).catch(() => undefined);
}

export async function getUncertainRecoveryFlag(): Promise<boolean> {
  return !!(await get(await uncertainRecoveryName()).catch(() => undefined));
}

// Which operation produced a reservation, so reconcile can treat a migration sweep specially
// (restore its marker after rebroadcast) rather than as an anonymous payment.
export type PendingOp = 'send' | 'shield' | 'sweep';

export interface PendingBroadcast {
  id: string;
  // Serialized, proved PCZT ready to submit (postcard bytes from `Pczt.serialize()`).
  txBytes: Uint8Array;
  accountId: number;
  network: 'main' | 'test';
  walletFp: string;
  createdAt: number;
  // Absent on older records → treated as an ordinary send.
  opType?: PendingOp;
}

type BroadcastMap = Record<string, PendingBroadcast>;

// Record the active wallet's identity (seed-fingerprint hex) once at setup, so reservations can be
// scoped to it. Absent (older wallets) it resolves to '' and reservations still match within a tab.
export async function setWalletIdentity(walletFp: string): Promise<void> {
  await set(WALLET_IDENTITY_KEY, walletFp);
}

async function currentWalletFp(): Promise<string> {
  return ((await get(WALLET_IDENTITY_KEY)) as string | undefined) ?? '';
}

// The active wallet's identity (seed-fingerprint hex), '' if not yet recorded. Used to scope other
// per-wallet local state (e.g. the legacy-recovery viewing-key cache) to the wallet that set it.
export async function getWalletIdentity(): Promise<string> {
  return currentWalletFp();
}

function freshId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// Persist the intent and return the reservation id (the handle used to clear exactly this record).
// Atomic insert into the map — there is no shared slot to overwrite. Intentionally does NOT swallow
// errors: the caller must fail closed and refuse to broadcast something it could not first record.
export async function persistPendingBroadcast(
  txBytes: Uint8Array,
  accountId: number,
  opType: PendingOp = 'send',
): Promise<string> {
  const id = freshId();
  const record: PendingBroadcast = {
    id,
    txBytes,
    accountId,
    network: NETWORK,
    walletFp: await currentWalletFp(),
    createdAt: Date.now(),
    opType,
  };
  await update<BroadcastMap>(PENDING_BROADCASTS_KEY, (old) => ({
    ...(old ?? {}),
    [id]: record,
  }));
  return id;
}

// Operation-specific cleanup: remove exactly this reservation, leaving any concurrent one intact.
export async function clearPendingBroadcast(id: string): Promise<void> {
  await update<BroadcastMap>(PENDING_BROADCASTS_KEY, (old) => {
    if (!old) return {};
    const next = { ...old };
    delete next[id];
    return next;
  });
}

// Unresolved reservations belonging to the current wallet + network (drives the pre-send guard and
// startup reconcile). Records from another wallet or network are intentionally excluded.
export async function getPendingBroadcasts(): Promise<PendingBroadcast[]> {
  const map = (await get(PENDING_BROADCASTS_KEY)) as BroadcastMap | undefined;
  if (!map) return [];
  const walletFp = await currentWalletFp();
  return Object.values(map).filter(
    (r) => r.network === NETWORK && r.walletFp === walletFp,
  );
}
