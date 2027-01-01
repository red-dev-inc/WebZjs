/**
 * Serializes read-modify-write access to Snap state.
 *
 * Snap RPC handlers share one JavaScript realm and interleave only at `await` points, so two
 * handlers that each `get` then `update` the whole state can clobber each other — e.g. a write
 * that read the state before `completeMigration` committed `derivationVersion` would restore the
 * old value and silently revert the v1 → v2 switch. A module-level promise chain forces every
 * mutation to run to completion before the next begins.
 */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Atomically read the current Snap state, apply `mutate`, and persist the result. Runs under the
 * shared lock, so no other `mutateSnapState` call can observe or overwrite an intermediate state.
 */
export async function mutateSnapState(
  mutate: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const run = queue.then(async () => {
    const existing =
      ((await snap.request({
        method: 'snap_manageState',
        params: { operation: 'get' },
      })) as Record<string, unknown> | null) ?? {};

    const next = mutate(existing);

    await snap.request({
      method: 'snap_manageState',
      params: { operation: 'update', newState: next as Record<string, never> },
    });

    return next;
  });

  // Keep the chain alive whether or not this mutation succeeds, without leaking its error to the
  // next waiter.
  queue = run.then(
    () => undefined,
    () => undefined,
  );

  return run;
}
