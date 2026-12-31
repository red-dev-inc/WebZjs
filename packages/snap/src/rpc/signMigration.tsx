import {
  Bold,
  Box,
  Copyable,
  Divider,
  Heading,
  Text,
} from '@metamask/snaps-sdk/jsx';
import {
  SeedFingerprint,
  UnifiedSpendingKey,
  pczt_describe,
  pczt_validate,
  pczt_sign,
  pczt_txid,
  decode_address_receivers,
  Pczt,
} from '@zcashcommunitygrants/webzjs-keys';

import { NETWORK } from '../config';
import {
  getSeed,
  getActiveDerivationVersion,
  PORTABLE_DERIVATION_VERSION,
  type DerivationVersion,
} from '../utils/getSeed';
import {
  assessMigrationSweep,
  type PortableReceivers,
} from '../utils/migrationDecision';
import {
  assessMigrationDisclosure,
  capitalizePool,
  zatsToZec,
} from '../utils/pcztDisplay';

import { armMigrationSweep } from './migrate';

export type SignMigrationParams = {
  pcztHexTring: string;
};

/** A single output recovered from a PCZT by `pczt_describe`. */
type PcztOutputSummary = {
  pool: string;
  recipient: string | null;
  value: number | bigint;
  memo: string | null;
  is_change: boolean;
  is_ours: boolean;
  verified: boolean;
};

type PcztSummary = {
  network: string;
  outputs: PcztOutputSummary[];
  total_in: number | bigint;
  total_out: number | bigint;
  fee: number | bigint;
  sapling_in?: number | bigint;
  orchard_in?: number | bigint;
  ironwood_in?: number | bigint;
  transparent_in?: number | bigint;
  expiry_height: number;
  lock_time: number;
  migration: unknown;
};

/**
 * Sign a sweep of `sourceVersion`'s notes into the Snap-derived portable (v2) account. The Snap
 * re-derives v2 itself and refuses unless every output is change or a payment to v2 — the dApp
 * cannot swap the destination. Shared by the migration sweep and post-switch legacy recovery.
 */
export async function signSweepToPortable(
  pcztHexTring: string,
  origin: string,
  sourceVersion: DerivationVersion,
  heading: string,
): Promise<string> {
  // Odd-length hex would be silently truncated by Buffer.from.
  if (!/^[0-9a-fA-F]+$/.test(pcztHexTring) || pcztHexTring.length % 2 !== 0) {
    throw new Error('pcztHexTring must be valid, even-length hex');
  }
  const pczt = Pczt.from_bytes(
    new Uint8Array(Buffer.from(pcztHexTring, 'hex')),
  );

  // Signing key = the account that owns the spent notes.
  const seedActive = await getSeed(sourceVersion);
  const uskActive = new UnifiedSpendingKey(NETWORK, seedActive, 0);
  const ufvkActive = uskActive.to_unified_full_viewing_key();
  const seedFp = new SeedFingerprint(seedActive);

  // Portable (v2) account — the only permitted destination for the sweep. The Snap
  // derives its address itself (the same one `getPortableAddress` hands the dApp), so the
  // sweep can be pinned to this account's own receivers rather than any v2-owned address.
  const seedV2 = await getSeed(PORTABLE_DERIVATION_VERSION);
  const ufvkV2 = new UnifiedSpendingKey(
    NETWORK,
    seedV2,
    0,
  ).to_unified_full_viewing_key();
  const v2Address = ufvkV2.get_unified_address(NETWORK);
  const v2Receivers = JSON.parse(
    decode_address_receivers(NETWORK, v2Address),
  ) as PortableReceivers;

  // --- Layer B: hard gate under the signing key (spends are ours, value
  // balances, fee is sane). Same protection the ordinary signing path applies.
  try {
    pczt_validate(NETWORK, pczt, ufvkActive);
  } catch (e) {
    throw new Error(
      `This migration failed safety validation and will not be signed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }

  // Describe the SAME PCZT under both keys; the deterministic walk lines up outputs by
  // index: `active` flags change to the signer, `v2` flags payments to the portable account.
  let active: PcztSummary;
  let v2: PcztSummary;
  try {
    active = pczt_describe(NETWORK, pczt, ufvkActive) as PcztSummary;
    v2 = pczt_describe(NETWORK, pczt, ufvkV2) as PcztSummary;
  } catch (e) {
    throw new Error(
      `Unable to read the migration transaction: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  // Enforce the destination: every output must be a shielded payment to the Snap-derived
  // portable (v2) address, with no change and no transparent output; anything else is a
  // swapped or unmonitored destination.
  const { sweptToPortable, destinationPools } = assessMigrationSweep(
    active.outputs,
    v2.outputs,
    v2Receivers,
  );

  // Per-source breakdown + conditional public-exposure note, from the PCZT-derived per-pool input
  // AND output amounts (never a caller-supplied figure) plus the fee, so the disclosed figure is the
  // net value that actually becomes public and the signed per-pool balances the chain reveals.
  const sumOutputs = (pool: string): bigint =>
    active.outputs
      .filter((o) => o.pool === pool)
      .reduce((acc, o) => acc + BigInt(o.value), 0n);
  const disclosure = assessMigrationDisclosure(
    {
      sapling: BigInt(active.sapling_in ?? 0),
      orchard: BigInt(active.orchard_in ?? 0),
      ironwood: BigInt(active.ironwood_in ?? 0),
      transparent: BigInt(active.transparent_in ?? 0),
    },
    {
      sapling: sumOutputs('sapling'),
      orchard: sumOutputs('orchard'),
      ironwood: sumOutputs('ironwood'),
      transparent: sumOutputs('transparent'),
    },
    BigInt(active.fee),
  );
  const sourceRows = disclosure.sources.map((s) => (
    <Text>
      {`  ${capitalizePool(s.pool)} balance: `}
      <Bold>{`${zatsToZec(s.zats)} ZEC`}</Bold>
    </Text>
  ));
  // Signed per-pool balances the turnstiles reveal on-chain (+ leaves the pool, − enters it).
  const netRows = disclosure.netChanges.map((c) => (
    <Text>
      {`  ${capitalizePool(c.pool)}: `}
      <Bold>{`${c.net > 0n ? '−' : '+'}${zatsToZec(c.net > 0n ? c.net : -c.net)} ZEC`}</Bold>
      {c.net > 0n ? ' leaves' : ' enters'}
    </Text>
  ));
  // Surface any output memo (a plain sweep carries none; unsupported memos are rejected upstream).
  const memos = active.outputs
    .map((o) => o.memo)
    .filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
  let privacySentence: string;
  if (disclosure.onlyFeePublic) {
    privacySentence = `this stays within one shielded pool, so only the network fee (${zatsToZec(active.fee)} ZEC) is revealed on-chain — the amount moved stays shielded.`;
  } else {
    const parts = [
      `about ${zatsToZec(disclosure.publicZats)} ZEC of this consolidation is visible on the public blockchain (beyond the ${zatsToZec(active.fee)} ZEC fee).`,
    ];
    if (disclosure.transparentZats > 0n) {
      parts.push(
        `Your transparent balance (${zatsToZec(disclosure.transparentZats)} ZEC) is already public.`,
      );
    }
    if (disclosure.crossesPools) {
      parts.push(
        'Moving shielded funds between pools reveals the amount crossing on-chain.',
      );
    }
    privacySentence = parts.join(' ');
  }

  const content = (
    <Box>
      <Heading>{heading}</Heading>
      <Text>Origin: {origin}</Text>
      <Divider />
      <Text>
        ✓ <Bold>Destination verified as your own portable account.</Bold> The
        Snap derived it and confirmed every payment lands there.
      </Text>
      <Text>
        Destination ({destinationPools.map(capitalizePool).join(', ')}):
      </Text>
      <Copyable value={v2Address} />
      <Text>Moving from:</Text>
      {sourceRows}
      <Text>
        Into your portable account:{' '}
        <Bold>{`${zatsToZec(sweptToPortable)} ZEC`}</Bold> · Fee:{' '}
        <Bold>{`${zatsToZec(active.fee)} ZEC`}</Bold>
      </Text>
      {memos.length > 0 && (
        <Text>
          Memo: <Bold>{memos.join(' · ')}</Bold>
        </Text>
      )}
      {disclosure.crossesPools && (
        <Box>
          <Text>Public on-chain (per pool, after the fee):</Text>
          {netRows}
        </Box>
      )}
      <Text>
        <Bold>Privacy:</Bold> {privacySentence}
      </Text>
      <Text>
        Expires at block: <Bold>{String(active.expiry_height)}</Bold>
      </Text>
      <Text>
        After you approve, your browser may freeze for a few minutes while the
        transaction is proved. This is normal — keep the tab open until it
        finishes.
      </Text>
      <Divider />
      <Text>Raw PCZT</Text>
      <Copyable value={pcztHexTring} />
    </Box>
  );

  const approved = await snap.request({
    method: 'snap_dialog',
    params: { type: 'confirmation', content },
  });

  if (!approved) {
    throw new Error('User rejected');
  }

  const pcztSigned = await pczt_sign(NETWORK, pczt, uskActive, seedFp);
  return Buffer.from(pcztSigned.serialize()).toString('hex');
}

/**
 * Sign the one-time v1 → v2 migration sweep. Signs with the active version, which is still v1
 * while the switch is pending.
 */
export async function signMigration(
  { pcztHexTring }: SignMigrationParams,
  origin: string,
): Promise<string> {
  const activeVersion = await getActiveDerivationVersion();
  const signed = await signSweepToPortable(
    pcztHexTring,
    origin,
    activeVersion,
    'Move funds to your portable Zcash account',
  );
  // The sweep is approved and signed: compute the canonical txid from the signed PCZT (independent of
  // the still-pending proof) and arm the marker with it, so the dApp may record only THIS exact
  // transaction's txid. Legacy recovery goes through signSweepToPortable directly and never arms.
  const signedPczt = Pczt.from_bytes(
    new Uint8Array(Buffer.from(signed, 'hex')),
  );
  const expectedTxid = pczt_txid(signedPczt);
  await armMigrationSweep(expectedTxid);
  return signed;
}
