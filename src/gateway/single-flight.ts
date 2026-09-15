/**
 * SingleFlight deduplicates concurrent asynchronous calls for the same key.
 * If multiple callers request the same key while an operation is already in flight,
 * they all await and receive the result of the single in-flight operation.
 */
export class SingleFlight {
  private inFlight = new Map<string, Promise<any>>();

  async do<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    const promise = (async () => {
      try {
        return await fn();
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }

  isExecuting(key: string): boolean {
    return this.inFlight.has(key);
  }

  activeKeys(): string[] {
    return Array.from(this.inFlight.keys());
  }
}
