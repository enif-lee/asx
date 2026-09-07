import { describe, it, expect, vi } from 'vitest';
import { SingleFlight } from './single-flight.js';

describe('SingleFlight Deduplication', () => {
  it('deduplicates multiple concurrent calls into a single invocation', async () => {
    const sf = new SingleFlight();
    let invocationCount = 0;

    const slowOperation = async () => {
      invocationCount++;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return `result-${invocationCount}`;
    };

    // Run 10 parallel requests with the same key
    const promises = Array.from({ length: 10 }).map(() =>
      sf.do('account:work.codex', slowOperation)
    );

    const results = await Promise.all(promises);

    // All results must be identical
    expect(results.every((r) => r === 'result-1')).toBe(true);
    // Operation must be executed exactly once
    expect(invocationCount).toBe(1);
    expect(sf.isExecuting('account:work.codex')).toBe(false);
  });

  it('allows subsequent calls after first one completes', async () => {
    const sf = new SingleFlight();
    let count = 0;

    const op = async () => {
      count++;
      return `count-${count}`;
    };

    const first = await sf.do('key-1', op);
    expect(first).toBe('count-1');

    const second = await sf.do('key-1', op);
    expect(second).toBe('count-2');
    expect(count).toBe(2);
  });

  it('properly cleans up key even if operation throws', async () => {
    const sf = new SingleFlight();

    const failingOp = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error('boom');
    };

    await expect(sf.do('fail-key', failingOp)).rejects.toThrow('boom');
    expect(sf.isExecuting('fail-key')).toBe(false);
  });
});
