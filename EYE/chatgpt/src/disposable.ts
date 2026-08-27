// Small helper for collecting cleanup callbacks and running them in LIFO order
// when the MCP process is disposed. Disposing is idempotent: subsequent calls
// are no-ops, so callers don't need to guard against double-dispose.
// Ported from _legacy/chatgpt/src/disposable.ts.

export class DisposeBag {
  private fns: Array<() => void> = [];
  private disposed = false;

  add(fn: () => void): void {
    if (this.disposed) {
      // Run immediately so the caller still gets cleanup semantics.
      try {
        fn();
      } catch {
        // Swallow — DisposeBag never throws.
      }
      return;
    }
    this.fns.push(fn);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Drain in reverse so dependents tear down before their prerequisites.
    while (this.fns.length > 0) {
      const fn = this.fns.pop();
      if (fn === undefined) break;
      try {
        fn();
      } catch {
        // Cleanup must not throw; if a teardown blows up we keep going so
        // every registered handler still gets a chance.
      }
    }
  }

  get isDisposed(): boolean {
    return this.disposed;
  }
}