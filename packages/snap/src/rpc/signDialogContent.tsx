import {
  Bold,
  Box,
  Copyable,
  Divider,
  Heading,
  Text,
} from '@metamask/snaps-sdk/jsx';

import {
  assessOutputs,
  capitalizePool,
  discloseSummary,
  privacySentence,
  shieldedInflow,
  zatsToZec,
} from '../utils/pcztDisplay';

// Pure presentation for the signing dialogs: build the confirmation content from the
// PCZT-derived summary and the site's claim, with no key material or Wasm calls, so the exact
// text and warnings the user sees can be unit-tested. Any value that needs a viewing key (the
// recipient-substitution check, the destination derivation) is computed by the caller and passed in.

type PcztOutputSummary = {
  pool: string;
  recipient: string | null;
  user_address?: string | null;
  value: number | bigint;
  memo: string | null;
  is_change: boolean;
  is_ours: boolean;
  verified: boolean;
};

type MigrationSummary = {
  amount: number | bigint;
  source_pool: string;
};

type SignPcztSummary = {
  outputs: PcztOutputSummary[];
  total_in: number | bigint;
  fee: number | bigint;
  sapling_in: number | bigint;
  orchard_in: number | bigint;
  ironwood_in: number | bigint;
  transparent_in: number | bigint;
  expiry_height: number;
  lock_time: number;
  migration: MigrationSummary | null;
};

/** Build the ordinary / migration-payment signing dialog. `recipientMismatch` is the caller's
 * verdict from the claimed-recipient cross-check (which needs a viewing key). */
export function buildSignPcztContent(
  summary: SignPcztSummary,
  signDetails: { amount: string },
  pcztHexTring: string,
  origin: string,
  recipientMismatch: boolean,
): ReturnType<typeof Box> {
  const recipientOutputs = summary.outputs.filter((o) => !o.is_change);
  const {
    verifiedOutgoing,
    claimedZats,
    claimMatches,
    selfTransfer,
    multiplePayments,
  } = assessOutputs(summary.outputs, signDetails.amount, BigInt(summary.fee));
  // Only the parsed amount is ever shown, never the site's own text.
  const claimedZec = zatsToZec(claimedZats);

  // A self-transfer (e.g. shielding) moves funds only within the user's own shielded balance, so
  // show what lands there instead of an amount "sent".
  const shieldedIntoWallet = shieldedInflow(summary.outputs);

  // What this transaction makes public, from the verified per-pool amounts.
  const disclosure = discloseSummary(summary);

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

  // Lead with the migration view only when the user's own funds move to their own Ironwood balance.
  // The amount and source pool come from the PCZT itself, not the caller.
  const migration = summary.migration;
  const migrationSection = migration ? (
    <Box>
      <Heading>Migrate to Ironwood</Heading>
      <Text>
        Moving <Bold>{`${zatsToZec(migration.amount)} ZEC`}</Bold> from your{' '}
        {capitalizePool(migration.source_pool)} balance into your Ironwood
        balance.
      </Text>
      <Text>✓ Destination is your own wallet (self-migration).</Text>
      <Divider />
    </Box>
  ) : (
    <Text> </Text>
  );

  return (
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
          Into your shielded balance:{' '}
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
        <Bold>Privacy:</Bold> {privacySentence(disclosure, summary.fee)}
      </Text>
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
            The site described this as <Bold>{`${claimedZec} ZEC`}</Bold>.
            Approve only if you meant a self-transfer, not a payment to someone
            else.
          </Text>
          {!claimMatches ? (
            <Text>
              ⚠ <Bold>WARNING</Bold>: the site requested {claimedZec} ZEC but
              the PCZT moves{' '}
              {zatsToZec(
                recipientOutputs.length > 0
                  ? verifiedOutgoing
                  : shieldedIntoWallet,
              )}{' '}
              ZEC within your shielded balance. Do not approve unless you trust
              this.
            </Text>
          ) : (
            <Text> </Text>
          )}
        </Box>
      ) : (
        <Box>
          <Heading>Requested by site</Heading>
          <Text>Amount: {`${claimedZec} ZEC`}</Text>
          {!claimMatches ? (
            <Text>
              ⚠ <Bold>WARNING</Bold>: the site requested {claimedZec} ZEC but
              the PCZT actually sends {zatsToZec(verifiedOutgoing)} ZEC. Do not
              approve unless you trust this.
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
          {recipientMismatch ? (
            <Text>
              ⚠ <Bold>WARNING</Bold>: the site said it would pay a specific
              address, but no payment in this transaction goes to that address.
              Check every "Pays:" line above before approving.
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
}

type SweepSummary = {
  outputs: { pool: string; value: number | bigint; memo: string | null }[];
  total_in: number | bigint;
  fee: number | bigint;
  sapling_in: number | bigint;
  orchard_in: number | bigint;
  ironwood_in: number | bigint;
  transparent_in: number | bigint;
  expiry_height: number;
};

/** Build the migration / legacy-recovery sweep dialog. The destination address, pools and swept
 * amount are derived by the caller (they need the Snap-derived portable key). */
export function buildSweepContent({
  active,
  origin,
  pcztHexTring,
  heading,
  v2Address,
  destinationPools,
  sweptToPortable,
}: {
  active: SweepSummary;
  origin: string;
  pcztHexTring: string;
  heading: string;
  v2Address: string;
  destinationPools: string[];
  sweptToPortable: number | bigint;
}): ReturnType<typeof Box> {
  const disclosure = discloseSummary(active);
  const sourceRows = disclosure.sources.map((s) => (
    <Text>
      {`  ${capitalizePool(s.pool)}: `}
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
    .filter((m): m is string => typeof m === 'string' && m.length > 0);
  return (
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
      <Text>Spending from your old account:</Text>
      {sourceRows}
      <Text>
        If any of these is less than the balance you hold, the rest stays in
        your old account.
      </Text>
      <Text>
        Into your portable account:{' '}
        <Bold>{`${zatsToZec(sweptToPortable)} ZEC`}</Bold> · Fee:{' '}
        <Bold>{`${zatsToZec(active.fee)} ZEC`}</Bold>
      </Text>
      {memos.map((m) => (
        <Text>
          Memo: <Bold>{m}</Bold>
        </Text>
      ))}
      {disclosure.crossesPools && (
        <Box>
          <Text>Public on-chain (balance change per pool):</Text>
          {netRows}
        </Box>
      )}
      <Text>
        <Bold>Privacy:</Bold> {privacySentence(disclosure, active.fee)}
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
}

type LegacyShieldSummary = {
  outputs: { pool: string; value: number | bigint; memo?: string | null }[];
  total_in: number | bigint;
  fee: number | bigint;
  sapling_in: number | bigint;
  orchard_in: number | bigint;
  ironwood_in: number | bigint;
  transparent_in: number | bigint;
  expiry_height: number;
};

/** Build the legacy-transparent-shield dialog. The self-shield enforcement runs in the caller; this
 * only presents the shielded amount, any memo, the disclosure and the expiry. */
export function buildLegacyShieldContent(
  summary: LegacyShieldSummary,
  origin: string,
  pcztHexTring: string,
): ReturnType<typeof Box> {
  const disclosure = discloseSummary(summary);
  const transparentIn = BigInt(summary.transparent_in);
  // Surface any memo attached to an output. A genuine shield carries none; anything present is shown
  // so the user can review it (binary/unsupported memos are already rejected by validation above).
  const memos = summary.outputs
    .map((o) => o.memo)
    .filter((m): m is string => typeof m === 'string' && m.length > 0);
  return (
    <Box>
      <Heading>Shield legacy transparent funds</Heading>
      <Text>Origin: {origin}</Text>
      <Divider />
      <Text>
        ✓{' '}
        <Bold>
          This shields transparent funds within your own legacy account.
        </Bold>{' '}
        No funds leave your wallet.
      </Text>
      <Text>
        Shielding <Bold>{`${zatsToZec(transparentIn)} ZEC`}</Bold> of
        transparent funds into your shielded pool · Fee:{' '}
        <Bold>{`${zatsToZec(summary.fee)} ZEC`}</Bold>
      </Text>
      {memos.map((m) => (
        <Text>
          Memo: <Bold>{m}</Bold>
        </Text>
      ))}
      <Text>
        <Bold>Privacy:</Bold> {privacySentence(disclosure, summary.fee)}
      </Text>
      <Text>
        <Bold>Next step:</Bold> once this transaction confirms, recover the
        shielded funds to your portable account.
      </Text>
      <Text>
        Expires at block: <Bold>{String(summary.expiry_height)}</Bold>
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
}
