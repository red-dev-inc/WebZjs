// Inject a Content-Security-Policy <meta> into the production build only, so the policy ships
// with the static bundle. Dev (server.js + Parcel HMR) is left untouched on purpose.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexPath = path.join(__dirname, '../dist/index.html');

// Keep `connect-src` in sync with MAINNET_PROXY in src/config/constants.ts, and `style-src`/
// `font-src` with the Google Fonts @import in src/styles/index.css. `script-src` needs
// 'wasm-unsafe-eval' for the WebAssembly wallet; the vendored eval-free wasm_thread lets us omit
// 'unsafe-eval'. `worker-src blob:` for the prover worker.
const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://zjs.zec.rocks",
  "worker-src 'self' blob:",
  "form-action 'self'",
  'upgrade-insecure-requests',
].join('; ');

const META = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;

if (!fs.existsSync(indexPath)) {
  console.error(`inject-csp: ${indexPath} not found — run the Parcel build first.`);
  process.exit(1);
}

let html = fs.readFileSync(indexPath, 'utf8');

if (html.includes('Content-Security-Policy')) {
  console.log('inject-csp: CSP meta already present, skipping.');
  process.exit(0);
}

// Insert after the charset meta (kept first per spec), else right after <head>.
let updated = html.replace(/(<meta charset=[^>]*>)/i, `$1\n    ${META}`);
if (updated === html) {
  updated = html.replace(/<head>/i, `<head>\n    ${META}`);
}
if (updated === html) {
  console.error('inject-csp: no <head>/charset tag found; CSP meta not injected.');
  process.exit(1);
}

fs.writeFileSync(indexPath, updated);
console.log('inject-csp: Content-Security-Policy meta injected into dist/index.html.');
