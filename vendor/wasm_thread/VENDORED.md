# Vendored `wasm_thread`, with the `eval` calls removed

This is `wasm_thread` 0.3.0 from the `ec2/wasm_thread` fork at rev
`9e432077948d927d49373d1d039c23447d3648df` (Apache-2.0 OR MIT, see the licence files) with the change
in `no-eval.patch`, wired in through `[patch."https://github.com/ec2/wasm_thread"]` in the workspace
`Cargo.toml`.

## Why

`wasm_thread` bootstraps its web-worker pool with `js_sys::eval(...)` in six places. Any page that
loads a dependent (the web wallet's `webzjs-wallet` WASM uses it for parallel sync) therefore needs a
Content-Security-Policy that allows `'unsafe-eval'`, which is a broad relaxation we would rather not
ship. Removing the eval calls lets `packages/web-wallet/scripts/inject-csp.js` drop `'unsafe-eval'`
and keep only `'wasm-unsafe-eval'`.

## The change

Three edits, all behaviour-preserving:

1. **`eval("self")` → `js_sys::global()`** in `src/wasm32/utils.rs` (×2) and `src/wasm32/mod.rs`
   (×3). Both resolve the worker's global scope; `global()` returns the same `WorkerGlobalScope` in a
   worker (and the window on the main thread, where the surrounding code already discriminates), so
   the `dyn_into::<WorkerGlobalScope>()` / `DedicatedWorkerGlobalScope` casts behave identically — no
   eval.
2. **`eval(include_str!("js/script_path.js"))` → a module import.** `src/wasm32/js/script_path.js`
   now `export`s its `script_path()` function, bound via
   `#[wasm_bindgen(module = "/src/wasm32/js/script_path.js")]` in `utils.rs`. wasm-bindgen emits it
   as a module snippet the generated glue imports, instead of evaluating the file's source at runtime.
3. The `es_modules` worker polyfill's `new Function` path is self-guarding (it only installs when the
   browser lacks native module workers), so it needs no change; a strict deployment should run on a
   browser with native module-worker support.

## Verified

The generated `webzjs_wallet.js` imports `script_path.js` as a module snippet and contains **zero**
`eval(` calls; the crate builds for `wasm32-unknown-unknown` with the wallet's
`es_modules,keep_worker_alive` features and the full wallet WASM builds against this copy.

## To remove

Drop this directory, the `[patch."https://github.com/ec2/wasm_thread"]` entry and the `exclude`
entry once an eval-free `wasm_thread` is available upstream. `no-eval.patch` is a ready-made change
(apply with `git apply` from a `wasm_thread` checkout at the rev above).
