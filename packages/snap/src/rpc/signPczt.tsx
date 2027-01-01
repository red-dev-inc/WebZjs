import {
  SeedFingerprint,
  UnifiedSpendingKey,
  decode_address_receivers,
  pczt_describe,
  pczt_validate,
  pczt_sign,
  Pczt,
} from '@zcashcommunitygrants/webzjs-keys';
import type { SignPcztParams } from 'src/types';

import { NETWORK } from '../config';
import { getSeed, getActiveDerivationVersion } from '../utils/getSeed';
import { assessOutputs } from '../utils/pcztDisplay';

import { buildSignPcztContent } from './signDialogContent';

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
 * `crates/webzjs-common/src/pczt_summary.rs`. Present only when the PCZT moves the user's own
 * shielded funds to their own Ironwood balance, never for a payment or a shield.
 */
type MigrationSummary = {
  amount: number | bigint;
  source_pool: string;
};

/** Trusted-display summary recovered from a PCZT. Mirrors `PcztSummary`. */
type PcztSummary = {
  network: string;
  outputs: PcztOutputSummary[];
  total_in: number | bigint;
  total_out: number | bigint;
  fee: number | bigint;
  sapling_in: number | bigint;
  orchard_in: number | bigint;
  ironwood_in: number | bigint;
  transparent_in: number | bigint;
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

  // The claimed-recipient cross-check and the self-transfer flag need the verified outputs. A
  // split payment can match the claimed total while routing value to an attacker, so the
  // recipient count matters too, not just the aggregate amount.
  const recipientOutputs = summary.outputs.filter((o) => !o.is_change);
  const { selfTransfer } = assessOutputs(
    summary.outputs,
    signDetails.amount,
    BigInt(summary.fee),
  );

  // Defense in depth: the site also names who it intends to pay. Warn if no output pays that
  // address, so a single-recipient substitution is not left entirely to the user's eye. The
  // claimed address is untrusted text; if it cannot be decoded, leave the comparison to the user.
  let recipientMismatch = false;
  const claimedRecipient = signDetails.recipient?.trim();
  if (
    claimedRecipient &&
    !selfTransfer &&
    !summary.migration &&
    recipientOutputs.length > 0
  ) {
    try {
      const claimed = JSON.parse(
        decode_address_receivers(NETWORK, claimedRecipient),
      ) as {
        orchard: string | null;
        sapling: string | null;
        transparent: string | null;
      };
      const paysClaimed = recipientOutputs.some((o) => {
        const want =
          o.pool === 'orchard' || o.pool === 'ironwood'
            ? claimed.orchard
            : o.pool === 'sapling'
              ? claimed.sapling
              : o.pool === 'transparent'
                ? claimed.transparent
                : null;
        return want !== null && o.recipient === want;
      });
      recipientMismatch = !paysClaimed;
    } catch {
      recipientMismatch = false;
    }
  }

  const content = buildSignPcztContent(
    summary,
    signDetails,
    pcztHexTring,
    origin,
    recipientMismatch,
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
