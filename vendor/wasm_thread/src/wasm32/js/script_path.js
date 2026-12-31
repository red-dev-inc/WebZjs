// Extracts current script file path from an artificially generated stack trace.
// Exported as a module function and bound via #[wasm_bindgen(module = ...)] so it runs as a
// normal import rather than through eval(), letting a strict CSP drop 'unsafe-eval'.
export function script_path() {
    try {
        throw new Error();
    } catch (e) {
        let parts = e.stack.match(/(?:\(|@)(\S+):\d+:\d+/);
        return parts[1];
    }
}
