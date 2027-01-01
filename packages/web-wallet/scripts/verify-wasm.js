// Fail the production build if a WebAssembly module bundled into dist is not byte-identical to the
// current generated package it came from. A stale bundler cache can otherwise ship an old .wasm
// alongside fresh JS glue, and a mismatch between the JS's initial memory and the WASM's declared
// minimum then crashes the wallet before it initializes. Pairs with the cache clean in the build
// script: this is the backstop that proves the shipped assets match the intended build.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, '../dist');

const sha256 = (file) =>
  crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The wasm packages whose bundled copy must match the current generated source.
const PACKAGES = [
  '@zcashcommunitygrants/webzjs-wallet',
  '@zcashcommunitygrants/webzjs-keys',
];

if (!fs.existsSync(distDir)) {
  console.error(`verify-wasm: ${distDir} not found — run the Parcel build first.`);
  process.exit(1);
}

const distWasm = fs
  .readdirSync(distDir)
  .filter((f) => f.endsWith('.wasm'))
  .map((f) => ({ name: f, sha: sha256(path.join(distDir, f)) }));
const distShas = new Set(distWasm.map((w) => w.sha));

const problems = [];
// Every generated source sha, so a bundled .wasm matching none of them (a stale leftover sitting
// beside the valid copies) can be rejected, not just a source copy that failed to make it in.
const srcShas = new Set();
for (const pkg of PACKAGES) {
  const pkgDir = path.dirname(require.resolve(pkg));
  const srcWasm = fs
    .readdirSync(pkgDir)
    .filter((f) => f.endsWith('_bg.wasm'));
  if (srcWasm.length === 0) {
    problems.push(`${pkg}: no generated _bg.wasm found at ${pkgDir}`);
    continue;
  }
  for (const f of srcWasm) {
    const srcSha = sha256(path.join(pkgDir, f));
    srcShas.add(srcSha);
    if (!distShas.has(srcSha)) {
      problems.push(
        `${pkg}/${f} (sha256 ${srcSha.slice(0, 8)}…) was not found among the bundled ` +
          `.wasm files — the build likely bundled a stale copy. Bundled: ${
            distWasm.map((w) => `${w.name}=${w.sha.slice(0, 8)}…`).join(', ') || '(none)'
          }`,
      );
    }
  }
}

// Reject the reverse too: a bundled .wasm that matches no generated source is a stale artifact the
// cache clean should have removed — ship only wasm we can trace to a current package.
for (const w of distWasm) {
  if (!srcShas.has(w.sha)) {
    problems.push(
      `bundled ${w.name} (sha256 ${w.sha.slice(0, 8)}…) matches no generated wasm package — ` +
        `likely a stale leftover in dist.`,
    );
  }
}

if (problems.length) {
  console.error('verify-wasm: bundled WebAssembly does not match the generated packages:');
  for (const p of problems) console.error(`  - ${p}`);
  console.error(
    'verify-wasm: rebuild the wasm packages and run a clean build (the build script clears ' +
      '.parcel-cache). Do not ship these assets.',
  );
  process.exit(1);
}

console.log(
  `verify-wasm: OK — ${PACKAGES.length} generated wasm package(s) match the bundled output.`,
);
