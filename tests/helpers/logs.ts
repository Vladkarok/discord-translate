import { vi } from 'vitest';

export interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly [key: string]: unknown;
}

/** Collects structured log lines. Call `vi.restoreAllMocks()` afterwards. */
export const captureLogs = (): LogLine[] => {
  const lines: LogLine[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.startsWith('{')) lines.push(JSON.parse(line) as LogLine);
    }
    return true;
  });
  return lines;
};
