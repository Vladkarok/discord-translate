import { describe, expect, it } from 'vitest';
import { createPaintQueue } from '../src/interactions/paint-queue.js';
import { flush } from './helpers/harness.js';

const deferred = () => {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('paint queue', () => {
  it('runs jobs of one message in order and other messages independently', async () => {
    const queue = createPaintQueue();
    const started: string[] = [];
    const first = deferred();
    const job =
      (name: string, wait: Promise<void> = Promise.resolve()) =>
      async (): Promise<string> => {
        started.push(name);
        await wait;
        return name;
      };

    const a1 = queue.run('a', job('a1', first.promise));
    const a2 = queue.run('a', job('a2'));
    const b1 = queue.run('b', job('b1'));
    await flush();
    expect(started).toEqual(['a1', 'b1']);

    first.resolve();
    expect(await Promise.all([a1, a2, b1])).toEqual(['a1', 'a2', 'b1']);
  });

  it('rejects only the job that failed, and forgets idle messages', async () => {
    const queue = createPaintQueue();
    const first = deferred();
    const failed = queue.run('a', () => first.promise);
    const after = queue.run('a', () => Promise.resolve('ok'));
    expect(queue.size()).toBe(1);

    first.reject(new Error('edit failed'));
    await expect(failed).rejects.toThrow('edit failed');
    await expect(after).resolves.toBe('ok');
    await flush();
    expect(queue.size()).toBe(0);
  });
});
