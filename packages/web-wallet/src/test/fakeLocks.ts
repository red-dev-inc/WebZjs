// Minimal Web Locks stand-in: one holder per name, `ifAvailable` calls back with null when held.
export function installFakeLocks(): Set<string> {
  const held = new Set<string>();
  setNavigatorLocks({
    async request(
      name: string,
      _opts: { ifAvailable?: boolean },
      cb: (lock: unknown) => unknown,
    ) {
      if (held.has(name)) return cb(null);
      held.add(name);
      try {
        return await cb({ name });
      } finally {
        held.delete(name);
      }
    },
  });
  return held;
}

export function setNavigatorLocks(locks: unknown): void {
  Object.defineProperty(navigator, 'locks', {
    value: locks,
    configurable: true,
  });
}
