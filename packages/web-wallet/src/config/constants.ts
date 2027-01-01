// Zcash network this build targets: 'main' (default) or 'test' (NETWORK=test).
// The Snap MUST target the same network, or derived keys/addresses won't align.
export const NETWORK: 'main' | 'test' =
  process.env.NETWORK === 'test' ? 'test' : 'main';

const MAINNET_PROXY = 'https://zjs.zec.rocks/mainnet';
const TESTNET_PROXY = 'https://zjs.zec.rocks/testnet';

// The lightwalletd gRPC-web proxy for the selected network.
// Override via LIGHTWALLETD_PROXY env var for local dev (e.g. in .env.local).
export const LIGHTWALLETD_PROXY =
  process.env.LIGHTWALLETD_PROXY ||
  (NETWORK === 'test' ? TESTNET_PROXY : MAINNET_PROXY);

export const ZATOSHI_PER_ZEC = 1e8;
export const RESCAN_INTERVAL = 35000;          // 35s sync interval
export const NU5_ACTIVATION = 1687104;

// Confirmation policy (ZIP 315 defaults): wait 3 confirmations for our own change and
// 10 for funds received from others before treating them as spendable or confirmed.
export const MIN_CONFIRMATIONS_TRUSTED = 3;
export const MIN_CONFIRMATIONS_UNTRUSTED = 10;

// Minimum transparent balance (zatoshis) that can be shielded — just above the ZIP 317
// shielding fee. Below it, shielding is not worthwhile and is not offered. MUST match the
// Rust `SHIELDING_THRESHOLD` in crates/webzjs-wallet/src/wallet.rs.
export const SHIELDING_THRESHOLD_ZATS = 20000;

// Lowest possible ZIP 317 fees: 15,000 zats to shield one transparent input, 10,000 to sweep shielded
// notes. A balance that cannot pay them cannot be moved, so the migration leaves it in the legacy account.
export const MIN_SHIELDING_FEE_ZATS = 15000;
export const MIN_SWEEP_FEE_ZATS = 10000;

// Minimum Snap version; passed to wallet_requestSnaps so an outdated Snap updates on
// connect instead of failing with "Method not found" on the new RPCs.
export const REQUIRED_SNAP_VERSION = '1.1.0';
