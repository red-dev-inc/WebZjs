import { getViewingKey } from './rpc/getViewingKey';
import { InitOutput } from '@zcashcommunitygrants/webzjs-keys';
import { initialiseWasm } from './utils/initialiseWasm';
import {
  OnRpcRequestHandler,
  OnUserInputHandler,
  UserInputEventType,
} from '@metamask/snaps-sdk';
import { setBirthdayBlock } from './rpc/setBirthdayBlock';
import { getSnapState } from './rpc/getSnapState';
import { SetBirthdayBlockParams, SignPcztParams, SnapState } from './types';
import { setSnapState } from './rpc/setSnapState';
import { signPczt } from './rpc/signPczt'

import { assert, object, number, optional, string, boolean, nullable } from 'superstruct';
import { getSeedFingerprint } from './rpc/getSeedFingerprint';
import { exportZcashSecret } from './rpc/exportSecret';
import {
  getPortableAddress,
  completeMigration,
  commitEmptySwitch,
  setPendingMigration,
  migrationRole,
} from './rpc/migrate';
import { signMigration, SignMigrationParams } from './rpc/signMigration';
import { getLegacyViewingKey } from './rpc/getLegacyViewingKey';
import {
  signLegacyRecovery,
  type SignLegacyRecoveryParams,
} from './rpc/signLegacyRecovery';
import {
  signLegacyShield,
  type SignLegacyShieldParams,
} from './rpc/signLegacyShield';
import type { OnInstallHandler, Json } from '@metamask/snaps-sdk';
import { installDialog } from './utils/dialogs';

let wasm: InitOutput;

/**
 * Handle incoming JSON-RPC requests, sent through `wallet_invokeSnap`.
 *
 *
 * invoked the snap.
 * @param args.request - A validated JSON-RPC request object.
 * @returns The ViewingKey
 * @throws If the request method is not valid for this snap.
 */
export const onRpcRequest: OnRpcRequestHandler = async ({ request, origin }) => {
  if (!wasm) {
    wasm = initialiseWasm();
  }

  switch (request.method) {
    case 'getViewingKey':
      return await getViewingKey(origin);
    case 'signPczt':
      assert(request.params, object({
        pcztHexTring: string(),
        signDetails: object({
          recipient: string(),
          amount: string()
        }),
      }));
      return await signPczt(request.params as SignPcztParams, origin);
    case 'signMigration':
      assert(request.params, object({ pcztHexTring: string() }));
      return await signMigration(request.params as unknown as SignMigrationParams, origin);
    case 'getLegacyViewingKey':
      return await getLegacyViewingKey(origin);
    case 'signLegacyRecovery':
      assert(request.params, object({ pcztHexTring: string() }));
      return await signLegacyRecovery(request.params as unknown as SignLegacyRecoveryParams, origin);
    case 'signLegacyShield':
      assert(request.params, object({ pcztHexTring: string() }));
      return await signLegacyShield(request.params as unknown as SignLegacyShieldParams, origin);
    case 'getSeedFingerprint':
      return await getSeedFingerprint(origin);
    case 'exportZcashSecret':
      return await exportZcashSecret(origin);
    case 'getPortableAddress':
      return await getPortableAddress(origin);
    case 'completeMigration':
      assert(request.params, object({ expectedTxid: string() }));
      return await completeMigration(
        origin,
        (request.params as unknown as { expectedTxid: string }).expectedTxid,
      );
    case 'commitEmptySwitch':
      // No params: an empty-balance v1 -> v2 flip that moves no funds. Origin-gated by a dialog.
      return await commitEmptySwitch(origin);
    case 'setBirthdayBlock':
      // latestBlock is required: an absent value put NaN into the sync-start height.
      assert(request.params, object({ latestBlock: number() }));
      return await setBirthdayBlock(request.params as SetBirthdayBlockParams);
    case 'getSnapStete': {
      // Redact the legacy seed fingerprint from this ungated read: it is a per-seed identifier gated
      // elsewhere behind a consent dialog, so it must not be disclosed here (and redacting it also keeps
      // a fresh client from echoing it back into setSnapStete). The dApp classifies the migration pair
      // via the dedicated migrationRole op instead (which bucket a fingerprint it supplies falls into).
      const snapState = (await getSnapState()) as SnapState | null;
      if (snapState && 'migratedFromFingerprint' in snapState) {
        const { migratedFromFingerprint: _redacted, ...rest } = snapState;
        return rest as unknown as Json;
      }
      return snapState as unknown as Json;
    }
    case 'migrationRole': {
      // Consent-free: classifies a fingerprint the caller supplies as this account's legacy origin,
      // its current portable identity, unrelated, or none. Reveals only the bucket, never a fingerprint.
      assert(request.params, object({ fingerprint: string() }));
      return await migrationRole(
        (request.params as unknown as { fingerprint: string }).fingerprint,
      );
    }
    case 'setSnapStete': {
      // The migration fields (derivationVersion, pendingMigrationTxid, migrationSweepApproved,
      // migratedFromFingerprint) are accepted here only so the dApp's full-state spread validates;
      // setSnapState DISCARDS the caller's values and preserves the stored ones. They change only via
      // dedicated, gated ops (completeMigration / setPendingMigration). migratedFromFingerprint is also
      // redacted from getSnapStete, so a fresh client never echoes it back; it is accepted here for a
      // client still holding a cached full state.
      assert(
        request.params,
        object({
          webWalletSyncStartBlock: string(),
          lastKnownBalance: nullable(
            object({
              shielded: number(),
              unshielded: number(),
              timestamp: number(),
            }),
          ),
          hasPendingTx: nullable(boolean()),
          derivationVersion: optional(number()),
          pendingMigrationTxid: optional(nullable(string())),
          migrationSweepApproved: optional(nullable(string())),
          migratedFromFingerprint: optional(nullable(string())),
        }),
      );
      return await setSnapState(request.params as unknown as SnapState, origin);
    }
    case 'setPendingMigration':
      assert(request.params, object({ txid: nullable(string()) }));
      return await setPendingMigration(
        (request.params as unknown as { txid: string | null }).txid,
      );
    default:
      throw new Error('Method not found.');
  }
};

export const onUserInput: OnUserInputHandler = async ({ id, event }) => {
  if (event.type === UserInputEventType.FormSubmitEvent) {
    switch (event.name) {
      case 'birthday-block-form':
        await snap.request({
          method: 'snap_resolveInterface',
          params: {
            id,
            value: event.value,
          },
        });
        break;

      default:
        break;
    }
  }
};

export const onInstall: OnInstallHandler = async (args) => {
  if (args.origin === 'https://webzjs.red.dev') return;

  await installDialog();
};
