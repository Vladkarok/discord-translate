import { Collection } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';
import { captureLogs, type LogLine } from './helpers/logs.js';

/** A forward has no text of its own; Discord puts it in the snapshot. */
const forwarded = (content: string) => ({
  content: '',
  messageSnapshots: new Collection([['1', { content }]]),
});

describe('forwarded messages', () => {
  let h: Harness;
  let logs: LogLine[];

  beforeEach(() => {
    logs = captureLogs();
    h = createHarness();
  });

  afterEach(() => {
    h.close();
    vi.restoreAllMocks();
  });

  it('translates the forwarded text, also after a panel change', async () => {
    const { screen, done } = h.translate({ message: forwarded('salut tout le monde') });
    await done;
    expect(screen.content).toContain('Original:\nsalut tout le monde');
    expect(logs.find((l) => l.msg === 'translate.invoked')).toMatchObject({ charCount: 19 });

    await h.click(screen, 'tgt', { value: 'uk' }).done;
    expect(screen.content).toContain('result auto-uk');
    expect(h.providerCalls.map((c) => c.text)).toEqual([
      'salut tout le monde',
      'salut tout le monde',
    ]);
  });

  it('prefers the text of the message itself', async () => {
    const { screen, done } = h.translate({
      message: { ...forwarded('forwarded'), content: 'own text' },
    });
    await done;
    expect(screen.content).toContain('Original:\nown text');
  });

  it('still refuses a forward without text', async () => {
    const { screen, done } = h.translate({ message: forwarded('') });
    await done;
    expect(screen.content).toBe('That message has no text to translate.');
    expect(h.providerCalls).toHaveLength(0);
  });
});
