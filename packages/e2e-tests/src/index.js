import initWasm, * as WebZJSWallet from '@zcashcommunitygrants/webzjs-wallet';
import { initThreadPool, WebWallet } from '@zcashcommunitygrants/webzjs-wallet';
import initKeys, * as WebZJSKeys from '@zcashcommunitygrants/webzjs-keys';
import initRequests, * as WebZJSRequests from '@zcashcommunitygrants/webzjs-requests';

window.WebZJSWallet = WebZJSWallet;
window.WebZJSKeys = WebZJSKeys;
window.WebZJSRequests = WebZJSRequests;

const N_THREADS = 10;
const MAINNET_LIGHTWALLETD_PROXY = 'https://zcash-mainnet.chainsafe.dev';

async function loadPage() {
  await new Promise((resolve) => {
    window.addEventListener('load', resolve);
  });

  // Code to executed once the page has loaded
  await initWasm();
  await initKeys();
  await initRequests();
  await initThreadPool(N_THREADS);

  window.webWallet = new WebWallet('main', MAINNET_LIGHTWALLETD_PROXY, 1, 1, null);
  window.initialized = true;
  console.log('WebWallet initialized');
  console.log(webWallet);
}

loadPage();
