import { InteractionContextType, MessageFlags } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../src/providers/types.js';
import {
  createHarness,
  flush,
  FRIEND,
  OWNER,
  sessionIdOf,
  STRANGER,
  viewOf,
  type FakeInteraction,
  type Harness,
  type HarnessOptions,
  type Screen,
  type UserInput,
} from './helpers/harness.js';
import { captureLogs, type LogLine } from './helpers/logs.js';

const GENERIC = 'Something went wrong. Please try again.';
const MINUTE = 60_000;

let h: Harness;
let logs: LogLine[];
let clock: number;

const start = (options: HarnessOptions = {}): void => {
  h = createHarness({ now: () => clock, ...options });
};

/** A message translated auto → en, with the panel open. */
const openPanel = async (who: UserInput = {}): Promise<Screen> => {
  const { screen, done } = h.translate(who);
  await done;
  await h.click(screen, 'show', who).done;
  expect(viewOf(screen)).toMatchObject({ expanded: true, source: 'auto', target: 'en' });
  return screen;
};

const session = (screen: Screen) => h.sessions.get(sessionIdOf(screen));

const followUps = (i: FakeInteraction): readonly (string | undefined)[] =>
  i.sent.filter((s) => s.method === 'followUp').map((s) => s.payload.content);

const edits = (i: FakeInteraction) => i.sent.filter((s) => s.method === 'editReply');

const failTranslation = (): Promise<void> =>
  h.next('providerCall').fail(new ProviderError('transient', 'HTTP 503'));

beforeEach(() => {
  logs = captureLogs();
  clock = 1_000_000;
  start();
});

afterEach(() => {
  h.close();
  vi.restoreAllMocks();
});

describe('rule 1: every click passes the access check', () => {
  const ACTIONS = ['src', 'tgt', 'sw', 'sv', 'show', 'hide'] as const;

  it.each(ACTIONS)('refuses %s from a removed friend and keeps the session', async (action) => {
    const screen = await openPanel({ user: FRIEND });
    h.users.removeFriend(FRIEND);
    const before = structuredClone({ screen, session: session(screen) });

    const click = h.click(screen, action, { user: FRIEND, value: 'uk' });
    await click.done;

    expect(click.sent).toEqual([
      {
        method: 'reply',
        payload: {
          content: 'You are not on the allowlist for this bot.',
          flags: MessageFlags.Ephemeral,
        },
      },
    ]);
    expect({ screen, session: session(screen) }).toEqual(before);
    expect(h.providerCalls).toHaveLength(1);

    h.users.addFriend(FRIEND);
    await h.click(screen, 'tgt', { user: FRIEND, value: 'uk' }).done;
    expect(screen.content).toContain('result auto-uk');
  });

  it('refuses a friend in a server once server use is disabled', async () => {
    const who = { user: FRIEND, context: InteractionContextType.Guild };
    h.users.setServerUsage(FRIEND, true);
    const screen = await openPanel(who);
    h.users.setServerUsage(FRIEND, false);

    const click = h.click(screen, 'tgt', { ...who, value: 'uk' });
    await click.done;
    expect(click.sent[0]?.payload.content).toMatch(/DMs only/);
    expect(h.providerCalls).toHaveLength(1);
  });

  it('tells a foreign user the panel is not theirs before judging their access', async () => {
    const screen = await openPanel();
    const click = h.click(screen, 'tgt', { user: STRANGER, value: 'uk' });
    await click.done;
    expect(click.sent[0]?.payload.content).toBe('These controls belong to someone else.');
  });

  it('shows a call that was already sent when access was revoked', async () => {
    const screen = await openPanel({ user: FRIEND });
    h.held.add('providerCall');
    const click = h.click(screen, 'tgt', { user: FRIEND, value: 'uk' });
    await flush();
    h.users.removeFriend(FRIEND);
    await h.next('providerCall').succeed();
    await click.done;
    expect(screen.content).toContain('result auto-uk');
  });
});

describe('rule 2: state changes at click time', () => {
  it('saves the target just picked, while its translation is still running', async () => {
    const screen = await openPanel();
    h.held.add('providerCall');
    const pick = h.click(screen, 'tgt', { value: 'uk' });
    await h.click(screen, 'sv').done;
    expect(h.ownerPrefs.get().target_language).toBe('uk');

    await h.next('providerCall').succeed();
    await pick.done;
    expect(screen.content).toContain('result auto-uk');
    expect(viewOf(screen).saveLabel).toBe('Saved: UK');
  });

  it('combines a source and a target picked in quick succession', async () => {
    const screen = await openPanel();
    const clicks = [
      h.click(screen, 'src', { value: 'ru' }),
      h.click(screen, 'tgt', { value: 'uk' }),
    ];
    await Promise.all(clicks.map((c) => c.done));
    expect(screen.content).toContain('result ru-uk');
    expect(viewOf(screen)).toMatchObject({ source: 'ru', target: 'uk' });
  });

  it.each([
    ['src', 'ru'],
    ['tgt', 'uk'],
    ['sw', undefined],
    ['sv', undefined],
    ['hide', undefined],
  ] as const)('extends the session on %s', async (action, value) => {
    const screen = await openPanel();
    clock += 15 * MINUTE;
    await h.click(screen, action, value === undefined ? {} : { value }).done;
    clock += 15 * MINUTE;
    expect(session(screen)).toBeDefined();
    clock += 5 * MINUTE;
    expect(session(screen)).toBeUndefined();
  });

  it('does not extend the session for a refused click', async () => {
    const screen = await openPanel();
    clock += 15 * MINUTE;
    await h.click(screen, 'hide', { user: FRIEND }).done;
    clock += 5 * MINUTE;
    expect(session(screen)).toBeUndefined();
  });
});

describe('rule 3: the latest selection wins', () => {
  it.each([
    ['slower', 'succeeds'],
    ['slower', 'fails'],
    ['faster', 'succeeds'],
    ['faster', 'fails'],
  ])('drops an older click that is %s and %s', async (speed, result) => {
    const screen = await openPanel();
    h.held.add('providerCall');
    const older = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    const newer = h.click(screen, 'tgt', { value: 'fr' });
    await flush();
    const [olderCall, newerCall] = [...h.pending];

    const settleOlder = (): Promise<void> =>
      result === 'fails'
        ? olderCall!.fail(new ProviderError('transient', 'HTTP 503'))
        : olderCall!.succeed();
    if (speed === 'faster') await settleOlder();
    await newerCall!.succeed();
    if (speed === 'slower') await settleOlder();
    await Promise.all([older.done, newer.done]);

    expect(screen.content).toContain('result auto-fr');
    expect(viewOf(screen)).toMatchObject({ source: 'auto', target: 'fr' });
    expect(older.sent.map((s) => s.method)).toEqual(['deferUpdate']);
    expect(session(screen)?.shown).toEqual({ source: 'auto', target: 'fr' });
  });

  it.each<[string, { value: string; action: 'src' | 'tgt'; fault?: () => void; logged?: string }]>([
    ['same-language warning', { action: 'src', value: 'en' }],
    [
      'translation failure',
      {
        action: 'tgt',
        value: 'uk',
        fault: () => {
          vi.spyOn(h.provider, 'respond').mockImplementationOnce(() => {
            throw new ProviderError('transient', 'HTTP 503');
          });
        },
        logged: 'panel.translate_failed',
      },
    ],
    [
      'unexpected exception',
      {
        action: 'tgt',
        value: 'uk',
        fault: () => {
          vi.spyOn(h.cache, 'get').mockImplementationOnce(() => {
            throw new Error('database is locked');
          });
        },
        logged: 'panel.superseded_click_failed',
      },
    ],
  ])(
    'drops a stale %s when overtaken during its last edit',
    async (_name, { action, value, ...rest }) => {
      const screen = await openPanel();
      rest.fault?.();
      h.held.add('editReply');
      const older = h.click(screen, action, { value });
      await flush();
      const newer = h.click(screen, 'tgt', { value: 'fr' });
      await flush();
      h.held.clear();
      await h.next('editReply').succeed();
      await Promise.all([older.done, newer.done]);

      expect(older.sent.map((s) => s.method)).toEqual(['deferUpdate', 'editReply']);
      expect(viewOf(screen).target).toBe('fr');
      if (rest.logged) expect(logs.map((l) => l.msg)).toContain(rest.logged);
    },
  );

  it('does not call Google for a click that was overtaken before it was sent', async () => {
    const screen = await openPanel();
    h.held.add('deferUpdate');
    const older = h.click(screen, 'tgt', { value: 'uk' });
    const newer = h.click(screen, 'tgt', { value: 'fr' });
    await h.next('deferUpdate').succeed();
    await h.next('deferUpdate').succeed();
    await Promise.all([older.done, newer.done]);
    expect(h.providerCalls.map((c) => c.targetLanguage)).toEqual(['en', 'fr']);
  });

  it('drops the result when the session is gone', async () => {
    const screen = await openPanel();
    const before = structuredClone(screen);
    h.held.add('providerCall');
    const click = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    h.sessions.delete(sessionIdOf(screen));
    await h.next('providerCall').succeed();
    await click.done;
    expect(click.sent.map((s) => s.method)).toEqual(['deferUpdate']);
    expect(screen).toEqual(before);
  });
});

describe('rules 4 and 5: one edit at a time, built when it is sent', () => {
  it('never has two edits of one message in flight', async () => {
    const screen = await openPanel();
    h.held.add('editReply');
    const clicks = [
      h.click(screen, 'tgt', { value: 'uk' }),
      h.click(screen, 'sv'),
      h.click(screen, 'hide'),
    ];
    await flush();
    let sent = 0;
    while (h.pending.length > 0) {
      expect(h.pending).toHaveLength(1);
      await h.next('editReply').succeed();
      sent++;
    }
    await Promise.all(clicks.map((c) => c.done));
    expect(sent).toBeGreaterThanOrEqual(3);
    expect(screen.content).toContain('result auto-uk');
    expect(viewOf(screen).expanded).toBe(false);
  });

  it('goes on after a failed edit', async () => {
    const screen = await openPanel();
    h.held.add('editReply');
    const hide = h.click(screen, 'hide');
    const save = h.click(screen, 'sv');
    await flush();
    await h.next('editReply').fail();
    await h.next('editReply').succeed();
    await Promise.all([hide.done, save.done]);
    expect(viewOf(screen).expanded).toBe(false);
    expect(followUps(hide)).toEqual([GENERIC]);
  });

  it('decides what is on screen only after the running edit has landed', async () => {
    const screen = await openPanel();
    h.held.add('editReply');
    const away = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    // auto-uk is being painted; "back to en" must not be mistaken for a no-op.
    const back = h.click(screen, 'tgt', { value: 'en' });
    await flush();
    h.held.delete('editReply');
    await h.next('editReply').succeed();
    await Promise.all([away.done, back.done]);
    expect(screen.content).toContain('result auto-en');
    expect(viewOf(screen).target).toBe('en');
  });
});

describe('rule 6: only translations write content', () => {
  it('sends components alone for Hide, Show and Save', async () => {
    const screen = await openPanel();
    for (const action of ['hide', 'show', 'sv'] as const) {
      const click = h.click(screen, action);
      await click.done;
      expect(edits(click).map((e) => Object.keys(e.payload))).toEqual([['components']]);
    }
  });

  it('clears embeds of a long translation when a short one replaces it', async () => {
    const respond = h.provider.respond;
    h.provider.respond = (input) => ({ ...respond(input), translatedText: 'z'.repeat(1600) });
    const screen = await openPanel();
    expect(screen.embeds).toHaveLength(2);
    h.provider.respond = respond;
    await h.click(screen, 'tgt', { value: 'uk' }).done;
    expect(screen.embeds).toEqual([]);
  });
});

describe('rules 7 and 8: failures leave the last good translation', () => {
  const expectRolledBack = (screen: Screen, before: Screen): void => {
    expect(screen).toEqual(before);
    expect(session(screen)).toMatchObject({
      currentSource: 'auto',
      currentTarget: 'en',
      shown: { source: 'auto', target: 'en' },
    });
  };

  it('keeps the translation and puts the menus back when Google fails', async () => {
    const screen = await openPanel();
    const before = structuredClone(screen);
    h.held.add('providerCall');
    const click = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    await failTranslation();
    await click.done;

    expectRolledBack(screen, before);
    expect(click.sent.at(-1)).toEqual({
      method: 'followUp',
      payload: {
        content: 'The translation service did not respond properly. Please try again.',
        flags: MessageFlags.Ephemeral,
      },
    });

    // The next choice starts from what is on screen, not from the failed one.
    h.held.clear();
    await h.click(screen, 'src', { value: 'ru' }).done;
    expect(screen.content).toContain('result ru-en');
  });

  it('does the same when the quota is used up', async () => {
    h.close();
    start({ monthlyLimit: 7 });
    const screen = await openPanel();
    const before = structuredClone(screen);
    const click = h.click(screen, 'tgt', { value: 'uk' });
    await click.done;
    expectRolledBack(screen, before);
    expect(followUps(click)).toEqual(['Monthly translation quota reached. Try again next month.']);
  });

  it('rolls back when Discord rejects the translation edit', async () => {
    const screen = await openPanel();
    const before = structuredClone(screen);
    h.held.add('editReply');
    const click = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    await h.next('editReply').fail();
    await h.next('editReply').succeed();
    await click.done;
    expectRolledBack(screen, before);
    expect(followUps(click)).toEqual([GENERIC]);
  });

  describe('when Discord applies a translation but its answer is lost', () => {
    /** Picks Ukrainian over a long English translation, which uses embeds. */
    const loseEdit = async () => {
      const respond = h.provider.respond;
      h.provider.respond = (input) => ({ ...respond(input), translatedText: 'z'.repeat(1600) });
      const screen = await openPanel();
      h.provider.respond = respond;
      const before = structuredClone(screen);
      expect(before.embeds).toHaveLength(2);
      h.held.add('editReply');
      const click = h.click(screen, 'tgt', { value: 'uk' });
      await flush();
      const lose = async (): Promise<void> => {
        await h.next('editReply').loseResponse();
        expect(screen.content).toContain('result auto-uk');
      };
      return { screen, before, click, lose };
    };

    it('puts the text back together with the menus', async () => {
      const { screen, before, click, lose } = await loseEdit();
      await lose();
      h.held.clear();
      await h.next('editReply').succeed();
      await click.done;
      expectRolledBack(screen, before);
      expect(followUps(click)).toEqual([GENERIC]);

      // No longer in doubt: back to repainting the controls alone.
      const hide = h.click(screen, 'hide');
      await hide.done;
      expect(edits(hide).map((e) => Object.keys(e.payload))).toEqual([['components']]);
    });

    it.each([
      ['sv', undefined, { target: 'en', saveLabel: 'Save target' }],
      ['show', undefined, { target: 'en' }],
      ['hide', undefined, { expanded: false }],
      ['src', 'en', { source: 'en', target: 'en' }],
      ['tgt', 'en', { source: 'auto', target: 'en' }],
    ] as const)('repairs the text on %s %s if that fails too', async (action, value, view) => {
      const { screen, before, click, lose } = await loseEdit();
      await lose();
      h.held.clear();
      await h.next('editReply').fail();
      await click.done;
      expect(screen.content).toContain('result auto-uk');

      await h.click(screen, action, value === undefined ? {} : { value }).done;
      expect(screen).toMatchObject({ content: before.content, embeds: before.embeds });
      expect(viewOf(screen)).toMatchObject(view);
      expect(h.providerCalls).toHaveLength(2);

      // The user saw Ukrainian, so the first Save only repairs the panel.
      expect(h.ownerPrefs.get().target_language).toBeNull();
      if (action !== 'hide') {
        await h.click(screen, 'sv').done;
        expect(h.ownerPrefs.get().target_language).toBe('en');
      }
    });

    it('leaves the repair to a newer selection, even one that fails', async () => {
      const { screen, before, click, lose } = await loseEdit();
      h.held.add('providerCall');
      const newer = h.click(screen, 'tgt', { value: 'fr' });
      await lose();
      h.held.delete('editReply');
      await failTranslation();
      await Promise.all([click.done, newer.done]);
      expect(click.sent.map((s) => s.method)).toEqual(['deferUpdate', 'editReply']);
      expectRolledBack(screen, before);
    });

    it('lets clicks wait for the answer to the first translation', async () => {
      h.held.add('editReply');
      const { screen, done } = h.translate();
      await flush();
      const first = h.next('editReply');
      first.apply();
      const click = h.click(screen, 'tgt', { value: 'uk' });
      await flush();
      expect(h.pending).toEqual([first]);
      h.held.clear();
      await first.fail();
      await Promise.all([done, click.done]);
      expect(click.sent.map((s) => s.method)).toEqual(['deferUpdate']);
      expect(h.providerCalls).toHaveLength(1);
      expect(screen).toMatchObject({ content: GENERIC, embeds: [], components: [] });
    });

    it('replaces a first translation as a whole, even if it is clicked meanwhile', async () => {
      h.held.add('editReply');
      const { screen, done } = h.translate();
      await flush();
      await h.next('editReply').loseResponse();
      const click = h.click(screen, 'show');
      await click.done;
      expect(click.sent.map((s) => s.method)).toEqual(['reply']);
      await h.next('editReply').succeed();
      await done;
      expect(screen).toMatchObject({ content: GENERIC, embeds: [], components: [] });
    });

    it('keeps the detected language of the translation that stays on screen', async () => {
      const screen = await openPanel();
      const respond = h.provider.respond;
      h.provider.respond = (input) => ({ ...respond(input), sourceLanguage: 'en' });
      h.held.add('editReply');
      const click = h.click(screen, 'tgt', { value: 'uk' });
      await flush();
      await h.next('editReply').fail();
      h.held.clear();
      await h.next('editReply').succeed();
      await click.done;
      expect(session(screen)?.detectedSource).toBe('fr');
      expect(viewOf(screen)).toMatchObject({ target: 'en', swapDisabled: false });
    });
  });

  it('rolls back when Discord rejects the acknowledgement', async () => {
    const screen = await openPanel();
    const before = structuredClone(screen);
    h.held.add('deferUpdate');
    const click = h.click(screen, 'tgt', { value: 'uk' });
    await h.next('deferUpdate').fail();
    await click.done;
    expectRolledBack(screen, before);
    expect(h.providerCalls).toHaveLength(1);
    expect(click.sent).toEqual([
      { method: 'reply', payload: { content: GENERIC, flags: MessageFlags.Ephemeral } },
    ]);
  });

  it('rolls back and reports an unexpected exception without touching the translation', async () => {
    const screen = await openPanel();
    const before = structuredClone(screen);
    vi.spyOn(h.cache, 'get').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    const click = h.click(screen, 'tgt', { value: 'uk' });
    await click.done;
    expectRolledBack(screen, before);
    expect(followUps(click)).toEqual([GENERIC]);
    expect(logs.find((l) => l.msg === 'interaction.handler_failed')).toMatchObject({
      err: 'database is locked',
    });
  });

  it('stays quiet about an exception in a click that was overtaken', async () => {
    const screen = await openPanel();
    h.held.add('deferUpdate');
    const older = h.click(screen, 'tgt', { value: 'uk' });
    const newer = h.click(screen, 'tgt', { value: 'fr' });
    await h.next('deferUpdate').fail();
    await h.next('deferUpdate').succeed();
    await Promise.all([older.done, newer.done]);
    expect(older.sent).toEqual([]);
    expect(screen.content).toContain('result auto-fr');
  });

  it('still reports the failure when the menus cannot be put back', async () => {
    const screen = await openPanel();
    h.held.add('providerCall').add('editReply');
    const click = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    await failTranslation();
    await h.next('editReply').fail();
    await click.done;
    expect(followUps(click)).toHaveLength(1);
    expect(session(screen)?.currentTarget).toBe('en');
  });
});

describe('rule 9: source and target the same', () => {
  it('keeps the choice, calls nobody and asks for a different one', async () => {
    const screen = await openPanel();
    const content = screen.content;
    const click = h.click(screen, 'src', { value: 'en' });
    await click.done;

    expect(followUps(click)).toEqual(['Source and target are both English. Pick a different one.']);
    expect(h.providerCalls).toHaveLength(1);
    expect(screen.content).toBe(content);
    expect(viewOf(screen)).toMatchObject({ source: 'en', target: 'en', swapDisabled: true });

    // The kept choice is what makes the next click give en → uk.
    await h.click(screen, 'tgt', { value: 'uk' }).done;
    expect(screen.content).toContain('result en-uk');
  });

  it('says nothing once a different language has been picked', async () => {
    const screen = await openPanel();
    h.held.add('deferUpdate');
    const older = h.click(screen, 'src', { value: 'en' });
    const newer = h.click(screen, 'tgt', { value: 'uk' });
    await h.next('deferUpdate').succeed();
    await h.next('deferUpdate').succeed();
    await Promise.all([older.done, newer.done]);

    expect(older.sent.map((s) => s.method)).toEqual(['deferUpdate']);
    expect(screen.content).toContain('result en-uk');
  });
});

describe('rule 10: back to what is shown', () => {
  it('repaints without a new request', async () => {
    const screen = await openPanel();
    await h.click(screen, 'src', { value: 'en' }).done;
    const back = h.click(screen, 'src', { value: 'auto' });
    await back.done;
    expect(back.sent.map((s) => s.method)).toEqual(['deferUpdate', 'editReply']);
    expect(edits(back).map((e) => Object.keys(e.payload))).toEqual([['components']]);
    expect(viewOf(screen)).toMatchObject({ source: 'auto', target: 'en' });
    // Not even a cache lookup, which would be logged as a success.
    expect(logs.filter((l) => l.msg === 'translate.success')).toHaveLength(1);
  });
});

describe('rule 11: Swap', () => {
  it('uses the detected language when the source is Auto', async () => {
    const screen = await openPanel();
    expect(viewOf(screen).swapDisabled).toBe(false);
    await h.click(screen, 'sw').done;
    expect(screen.content).toContain('result en-fr');
    expect(viewOf(screen)).toMatchObject({ source: 'en', target: 'fr', swapDisabled: false });
  });

  it('keeps the detected language when a result was not auto-detected', async () => {
    const screen = await openPanel();
    await h.click(screen, 'src', { value: 'ru' }).done;
    expect(session(screen)?.detectedSource).toBe('fr');
    h.held.add('providerCall');
    const auto = h.click(screen, 'src', { value: 'auto' });
    const swap = h.click(screen, 'sw');
    await flush();
    h.held.clear();
    for (const op of [...h.pending]) await op.succeed();
    await Promise.all([auto.done, swap.done]);
    expect(screen.content).toContain('result en-fr');
  });

  it.each([
    ['equal to the target', 'en'],
    ['unsupported', 'de'],
    ['unknown', null],
  ])('is disabled and does nothing when the detected language is %s', async (_n, language) => {
    const respond = h.provider.respond;
    h.provider.respond = (input) => ({ ...respond(input), sourceLanguage: language });
    const screen = await openPanel();
    const before = structuredClone(screen);
    expect(viewOf(screen).swapDisabled).toBe(true);

    clock += 15 * MINUTE;
    const click = h.click(screen, 'sw'); // from a stale client
    await click.done;
    expect(screen).toEqual(before);
    clock += 15 * MINUTE;
    expect(session(screen)).toBeDefined(); // still an accepted click
    expect(followUps(click)).toEqual([]);
    expect(h.providerCalls).toHaveLength(1);
  });

  it('does not drop a running translation when it can do nothing', async () => {
    const respond = h.provider.respond;
    h.provider.respond = (input) => ({ ...respond(input), sourceLanguage: 'uk' });
    const screen = await openPanel();
    h.held.add('providerCall');
    const pick = h.click(screen, 'tgt', { value: 'uk' }); // the detected language
    await flush();
    await h.click(screen, 'sw').done;
    await h.next('providerCall').succeed();
    await pick.done;
    expect(screen.content).toContain('result auto-uk');
    expect(h.providerCalls).toHaveLength(2);
  });
});

describe('rule 12: Show and Hide', () => {
  it('do not cancel a running translation, which respects them', async () => {
    const screen = await openPanel();
    h.held.add('providerCall');
    const pick = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    await h.click(screen, 'hide').done;
    await h.next('providerCall').succeed();
    await pick.done;
    expect(screen.content).toContain('result auto-uk');
    expect(viewOf(screen).expanded).toBe(false);
  });
});

describe('rule 13: Save', () => {
  it('confirms on the button only while the saved target is selected', async () => {
    const screen = await openPanel();
    const content = screen.content;
    expect(viewOf(screen).saveLabel).toBe('Save target');
    await h.click(screen, 'sv').done;
    expect(viewOf(screen).saveLabel).toBe('Saved: EN');
    expect(screen.content).toBe(content);

    await h.click(screen, 'tgt', { value: 'uk' }).done;
    expect(viewOf(screen).saveLabel).toBe('Save target');
    await h.click(screen, 'tgt', { value: 'en' }).done;
    expect(viewOf(screen).saveLabel).toBe('Saved: EN');
  });

  it('is not undone by a translation that fails later', async () => {
    const screen = await openPanel();
    h.held.add('providerCall');
    const pick = h.click(screen, 'tgt', { value: 'uk' });
    await flush();
    await h.click(screen, 'sv').done;
    await failTranslation();
    await pick.done;
    expect(h.ownerPrefs.get().target_language).toBe('uk');
    expect(viewOf(screen)).toMatchObject({ target: 'en', saveLabel: 'Save target' });
  });

  it('stores a friend’s target for that friend', async () => {
    const screen = await openPanel({ user: FRIEND });
    await h.click(screen, 'sv', { user: FRIEND }).done;
    expect(h.users.getFriend(FRIEND)?.target_language).toBe('en');
    expect(h.ownerPrefs.get().target_language).toBeNull();
  });

  it('does not confirm when the write fails', async () => {
    const screen = await openPanel();
    vi.spyOn(h.ownerPrefs, 'setTargetLanguage').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const click = h.click(screen, 'sv');
    await click.done;
    expect(click.sent).toEqual([
      { method: 'reply', payload: { content: GENERIC, flags: MessageFlags.Ephemeral } },
    ]);
    expect(viewOf(screen).saveLabel).toBe('Save target');
  });
});

describe('errors in commands', () => {
  it('replaces the whole reply, embeds included', async () => {
    h.held.add('editReply');
    const { sent, done } = h.translate({ user: OWNER });
    await flush();
    await h.next('editReply').fail();
    await h.next('editReply').succeed();
    await done;
    expect(sent.at(-1)).toEqual({
      method: 'editReply',
      payload: { content: GENERIC, embeds: [], components: [] },
    });
  });
});

describe('idle invariant', () => {
  const random = (seed: number) => (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  /**
   * Fires random clicks and settles the requests they cause in random order,
   * some of them with a failure. Once nothing is running, the message, the
   * session and the database have to agree.
   */
  const interleave = async (seed: number): Promise<void> => {
    const next = random(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const screen = await openPanel();
    h.held.add('deferUpdate').add('editReply').add('providerCall');

    const running: FakeInteraction[] = [];
    const trace: string[] = [`seed ${String(seed)}`];
    let clicksLeft = 2 + Math.floor(next() * 5);
    let failures = 0;
    let discordFailures = 0;
    let saved: string | null = null;
    let chosen = { source: 'auto', target: 'en' };

    while (clicksLeft > 0 || h.pending.length > 0) {
      if (clicksLeft > 0 && (h.pending.length === 0 || next() < 0.35)) {
        clicksLeft--;
        const action = pick(['src', 'src', 'tgt', 'tgt', 'sw', 'sv', 'show', 'hide'] as const);
        const value = pick(action === 'src' ? ['auto', 'en', 'uk'] : ['en', 'uk', 'fr']);
        trace.push(`click ${action} ${value}`);
        const saves = action === 'sv' && !session(screen)!.shownInDoubt;
        running.push(h.click(screen, action, { value }));
        const now = session(screen)!;
        if (saves) saved = now.currentTarget;
        if (action === 'src' || action === 'tgt' || action === 'sw') {
          chosen = { source: now.currentSource, target: now.currentTarget };
        }
        await flush();
        continue;
      }
      const op = pick(h.pending);
      const fails = next() < 0.15;
      const loses = fails && op.kind === 'editReply' && next() < 0.5;
      trace.push(`${op.kind} ${loses ? 'loses its answer' : fails ? 'fails' : 'succeeds'}`);
      if (fails) {
        failures++;
        if (op.kind !== 'providerCall') discordFailures++;
      }
      await (loses ? op.loseResponse() : fails ? op.fail() : op.succeed());
      expect(h.pending.filter((p) => p.kind === 'editReply').length).toBeLessThanOrEqual(1);
    }
    await Promise.all(running.map((r) => r.done));

    // A failed edit cannot repair itself; the next click has to.
    h.held.clear();
    if (discordFailures > 0) await h.click(screen, 'show').done;

    const now = session(screen)!;
    const selection = { source: now.currentSource, target: now.currentTarget };
    const swapFrom = now.currentSource === 'auto' ? now.detectedSource : now.currentSource;
    const context = trace.join('\n');
    expect(screen.content, context).toContain(`result ${now.shown.source}-${now.shown.target}`);
    if (selection.source !== selection.target) expect(selection, context).toEqual(now.shown);
    if (failures === 0) expect(selection, context).toEqual(chosen);
    expect(h.ownerPrefs.get().target_language, context).toBe(saved);
    expect(now.savedTarget, context).toBe(saved);
    expect(viewOf(screen), context).toEqual(
      now.panelExpanded
        ? {
            expanded: true,
            ...selection,
            swapDisabled: swapFrom === now.currentTarget,
            saveLabel:
              saved !== null && saved === now.currentTarget
                ? `Saved: ${saved.toUpperCase()}`
                : 'Save target',
          }
        : {
            expanded: false,
            source: undefined,
            target: undefined,
            swapDisabled: undefined,
            saveLabel: undefined,
          },
    );
  };

  const RUNS = Number(process.env.PANEL_RUNS ?? 1000);

  it(`holds after ${String(RUNS)} random interleavings`, { timeout: 600_000 }, async () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      h.close();
      start();
      await interleave(seed);
    }
  });
});
