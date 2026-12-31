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
  Pczt,
} from '@zcashcommunitygrants/webzjs-keys';
import type { SignPcztParams } from 'src/types';

import { NETWORK } from '../config';
import { getSeed, getActiveDerivationVersion } from '../utils/getSeed';
import { classifyMigration } from '../utils/migrationDecision';
import {
  assessOutputs,
  capitalizePool,
  isSelfTransfer,
  selfTransferClaimMatches,
  shieldedInflow,
  zatsToZec,
} from '../utils/pcztDisplay';

/**
 * A single output recovered from a PCZT by `pczt_describe`. Mirrors
 * `PcztOutputSummary` in `crates/webzjs-common/src/pczt_summary.rs`.
 */
type PcztOutputSummary = {
  pool: string;
  recipient: string | null;
  user_address: string | null;
  value: number | bigint;
  memo: string | null;
  is_change: boolean;
  is_ours: boolean;
  verified: boolean;
};

/**
 * NU6.3 Path-A migration recognition. Mirrors `MigrationSummary` in
 * `crates/webzjs-common/src/pczt_summary.rs`. Present when the PCZT moves value
 * into the Ironwood pool.
 */
type MigrationSummary = {
  amount: number | bigint;
  source_pool: string;
  to_self: boolean;
  is_clean_path_a: boolean;
};

/** Trusted-display summary recovered from a PCZT. Mirrors `PcztSummary`. */
type PcztSummary = {
  network: string;
  outputs: PcztOutputSummary[];
  total_in: number | bigint;
  total_out: number | bigint;
  fee: number | bigint;
  expiry_height: number;
  lock_time: number;
  migration: MigrationSummary | null;
};

export async function signPczt(
  { pcztHexTring, signDetails }: SignPcztParams,
  origin: string,
): Promise<string> {
  // Odd-length hex would be silently truncated by Buffer.from.
  if (!/^[0-9a-fA-F]+$/.test(pcztHexTring) || pcztHexTring.length % 2 !== 0) {
    throw new Error('pcztHexTring must be valid, even-length hex');
  }
  const pcztUint8Array = new Uint8Array(Buffer.from(pcztHexTring, 'hex'));
  const pczt = Pczt.from_bytes(pcztUint8Array);

  const seed = await getSeed(await getActiveDerivationVersion());
  const spendingKey = new UnifiedSpendingKey(NETWORK, seed, 0);
  const seedFp = new SeedFingerprint(seed);
  const ufvk = spendingKey.to_unified_full_viewing_key();

  // --- Layer B: hard gate. Refuse structurally-unsafe PCZTs before prompting.
  // (`pczt_describe` / `pczt_validate` borrow the PCZT; `pczt_sign` consumes it,
  // so both inspections must run before signing.)
  try {
    pczt_validate(NETWORK, pczt, ufvk);
  } catch (e) {
    throw new Error(
      `This transaction failed safety validation and will not be signed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }

  // --- Layer A: trusted display. Recover what the PCZT ACTUALLY does, bound to
  // the note commitments that will be signed — never the caller's signDetails.
  let summary: PcztSummary;
  try {
    summary = pczt_describe(NETWORK, pczt, ufvk) as PcztSummary;
  } catch (e) {
    throw new Error(
      `Unable to read the transaction from the PCZT: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }

  // Decision facts derived from the verified outputs and the site's claim. A split
  // payment can match the claimed total while routing value to an attacker, so the
  // recipient count is checked too, not just the aggregate amount.
  const recipientOutputs = summary.outputs.filter((o) => !o.is_change);
  const { verifiedOutgoing, claimedZats, amountMatches, multiplePayments } =
    assessOutputs(summary.outputs, signDetails.amount);

  // A self-transfer (e.g. shielding) moves funds only within the user's own wallet:
  // every output is ours, so nothing leaves and the external-payment amount check
  // does not apply. Show the value entering the shielded pool, and still check the
  // site's claim against that verified inflow so a grossly wrong amount is flagged.
  const selfTransfer = isSelfTransfer(summary.outputs);
  const shieldedIntoWallet = shieldedInflow(summary.outputs);
  const selfTransferClaimOk = selfTransferClaimMatches(
    shieldedIntoWallet,
    claimedZats,
    BigInt(summary.fee),
  );

  // Show the full user-entered address (verified in the core to pay the real receiver)
  // so the user can compare it with who they meant to pay.
  const verifiedSection = summary.outputs.flatMap((o) => {
    if (o.is_change) {
      return [
        <Text>Change → your wallet</Text>,
        <Text>{`  ${zatsToZec(o.value)} ZEC (${o.pool})`}</Text>,
        ...(o.memo ? [<Text>{`  Memo: ${o.memo}`}</Text>] : []),
      ];
    }
    const addr = o.user_address ?? o.recipient ?? '(unrecoverable — refused)';
    return [
      <Text>Pays:</Text>,
      <Copyable value={addr} />,
      <Text>
        {`  ${zatsToZec(o.value)} ZEC (${o.pool})${
          o.verified ? ' ✓ verified' : ' ⚠ UNVERIFIED'
        }`}
      </Text>,
      ...(o.memo ? [<Text>{`  Memo: ${o.memo}`}</Text>] : []),
    ];
  });

  // NU6.3 Path-A migration: when the PCZT moves value into Ironwood, lead with a
  // migration-specific consent view carrying the authoritative (Layer A) amount and
  // the mandatory ZIP-315 public-amount warning. `migration.amount` comes from the
  // PCZT itself, not the caller. A destination that is not our own wallet is a hard
  // red flag (funds would leave to a third party under the guise of "migration").
  const migration = summary.migration;
  const migrationClass = classifyMigration(migration);
  const migrationSection = migration ? (
    <Box>
      <Heading>Migrate to Ironwood</Heading>
      <Text>
        Moving <Bold>{`${zatsToZec(migration.amount)} ZEC`}</Bold> from your{' '}
        {capitalizePool(migration.source_pool)} balance into the Ironwood pool.
      </Text>
      <Text>
        ⚠ <Bold>This amount will be revealed publicly on-chain.</Bold> Crossing
        the pool boundary exposes the transfer amount; approving is your consent
        to make it public.
      </Text>
      {migrationClass === 'clean-self' ? (
        <Text>✓ Destination is your own wallet (self-migration).</Text>
      ) : migrationClass === 'not-self' ? (
        <Text>
          ⚠ <Bold>WARNING: this does NOT migrate to your own wallet.</Bold> The
          Ironwood funds go to another address. Do not approve unless you intend
          to send them away.
        </Text>
      ) : (
        <Text>
          ⚠ <Bold>WARNING: this is not a clean self-migration.</Bold> Besides
          the migration to your own wallet, this transaction carries additional
          payments. Check every "Pays:" line above and do not approve unless you
          intend them.
        </Text>
      )}
      <Divider />
    </Box>
  ) : (
    <Text> </Text>
  );

  const content = (
    <Box>
      <Heading>
        {migration ? 'Migrate Zcash to Ironwood' : 'Sign Zcash transaction'}
      </Heading>
      <Text>Origin: {origin}</Text>
      <Divider />
      {migrationSection}
      <Heading>Verified from the PCZT</Heading>
      {verifiedSection}
      {selfTransfer ? (
        <Text>
          Into your shielded pool:{' '}
          <Bold>{`${zatsToZec(shieldedIntoWallet)} ZEC`}</Bold> · Fee:{' '}
          <Bold>{`${zatsToZec(summary.fee)} ZEC`}</Bold>
        </Text>
      ) : (
        <Text>
          Total sent: <Bold>{`${zatsToZec(verifiedOutgoing)} ZEC`}</Bold> · Fee:{' '}
          <Bold>{`${zatsToZec(summary.fee)} ZEC`}</Bold>
        </Text>
      )}
      <Text>
        Expires at block: <Bold>{String(summary.expiry_height)}</Bold>
      </Text>
      <Text>
        Compare each "Pays" address above with the address you intended to pay.
      </Text>
      <Divider />
      {selfTransfer ? (
        <Box>
          <Heading>Stays in your wallet</Heading>
          <Text>
            Every output pays your own wallet — no funds leave to another party.
            This is a self-transfer, such as shielding.
          </Text>
          <Text>
            The site described this as{' '}
            <Bold>{`${signDetails.amount} ZEC`}</Bold>. Approve only if you
            meant a self-transfer, not a payment to someone else.
          </Text>
          {!selfTransferClaimOk ? (
            <Text>
              ⚠ <Bold>WARNING</Bold>: the site requested {signDetails.amount}{' '}
              ZEC but the PCZT moves {zatsToZec(shieldedIntoWallet)} ZEC into
              your shielded pool. Do not approve unless you trust this.
            </Text>
          ) : (
            <Text> </Text>
          )}
        </Box>
      ) : (
        <Box>
          <Heading>Requested by site</Heading>
          <Text>Amount: {`${signDetails.amount} ZEC`}</Text>
          {!amountMatches ? (
            <Text>
              ⚠ <Bold>WARNING</Bold>: the site requested {signDetails.amount}{' '}
              ZEC but the PCZT actually sends {zatsToZec(verifiedOutgoing)} ZEC.
              Do not approve unless you trust this.
            </Text>
          ) : (
            <Text> </Text>
          )}
          {multiplePayments ? (
            <Text>
              ⚠ <Bold>WARNING</Bold>: this transaction has{' '}
              {String(recipientOutputs.length)} separate payments, but the site
              described a single recipient. Check every "Pays:" line above —
              funds may be going somewhere you did not intend.
            </Text>
          ) : (
            <Text> </Text>
          )}
        </Box>
      )}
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

  const pcztSigned = await pczt_sign(NETWORK, pczt, spendingKey, seedFp);
  return Buffer.from(pcztSigned.serialize()).toString('hex');
}
