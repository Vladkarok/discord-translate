/**
 * Runs message edits one at a time per translation message.
 *
 * Discord applies concurrent edits in whatever order they arrive, so two
 * overlapping clicks could otherwise leave an older screen on top. Jobs build
 * their payload when their turn comes, which makes the last edit the current
 * one. A failed job rejects for its caller only.
 */
export interface PaintQueue {
  run<T>(key: string, job: () => Promise<T>): Promise<T>;
  /** Messages with work outstanding. */
  size(): number;
}

export const createPaintQueue = (): PaintQueue => {
  const tails = new Map<string, Promise<void>>();

  return {
    run(key, job) {
      const result = (tails.get(key) ?? Promise.resolve()).then(job);
      const done = (): void => {
        if (tails.get(key) === tail) tails.delete(key);
      };
      const tail: Promise<void> = result.then(done, done);
      tails.set(key, tail);
      return result;
    },
    size() {
      return tails.size;
    },
  };
};
