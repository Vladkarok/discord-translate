import { InteractionContextType, MessageFlags } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHarness,
  FRIEND,
  OWNER,
  STRANGER,
  type FakeInteraction,
  type Harness,
} from './helpers/harness.js';
import { captureLogs } from './helpers/logs.js';

const NEW_FRIEND = '100000000000000009';

const ROLES = { owner: OWNER, friend: FRIEND, stranger: STRANGER } as const;
type Role = keyof typeof ROLES;

let h: Harness;

beforeEach(() => {
  captureLogs();
  h = createHarness();
});

afterEach(() => {
  h.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const finalText = (i: FakeInteraction): string => i.sent.at(-1)?.payload.content ?? '';

describe('commands by role', () => {
  const OWNER_ONLY = /owner-only/;
  const NOT_LISTED = /not on the allowlist/;

  const commands: ReadonlyArray<{
    name: string;
    run: (user: string) => FakeInteraction;
    expected: Record<Role, RegExp>;
  }> = [
    {
      name: 'Translate',
      run: (user) => h.translate({ user }),
      expected: { owner: /result auto-en/, friend: /result auto-en/, stranger: NOT_LISTED },
    },
    {
      name: '/settings show',
      run: (user) => h.command('settings', { user, sub: 'show' }),
      expected: { owner: /\*\*Settings\*\*/, friend: OWNER_ONLY, stranger: OWNER_ONLY },
    },
    {
      name: '/friends list',
      run: (user) => h.command('friends', { user, sub: 'list' }),
      expected: { owner: /Allowlist \(1\)/, friend: OWNER_ONLY, stranger: OWNER_ONLY },
    },
    {
      name: '/friends add',
      run: (user) => h.command('friends', { user, sub: 'add', userId: NEW_FRIEND }),
      expected: { owner: /^Added/, friend: OWNER_ONLY, stranger: OWNER_ONLY },
    },
    {
      name: '/friends remove',
      run: (user) => h.command('friends', { user, sub: 'remove', userId: FRIEND }),
      expected: { owner: /^Removed/, friend: OWNER_ONLY, stranger: OWNER_ONLY },
    },
    {
      name: '/access server enable',
      run: (user) => h.command('access', { user, group: 'server', sub: 'enable', userId: FRIEND }),
      expected: { owner: /\*\*enabled\*\*/, friend: OWNER_ONLY, stranger: OWNER_ONLY },
    },
    {
      name: '/access server disable',
      run: (user) => h.command('access', { user, group: 'server', sub: 'disable', userId: FRIEND }),
      expected: { owner: /\*\*disabled\*\*/, friend: OWNER_ONLY, stranger: OWNER_ONLY },
    },
    {
      name: '/quota status',
      run: (user) => h.command('quota', { user, sub: 'status' }),
      expected: {
        owner: /Translation quota/,
        friend: /Translation quota/,
        stranger: NOT_LISTED,
      },
    },
  ];

  const cases = commands.flatMap((c) =>
    (Object.keys(ROLES) as Role[]).map((role) => ({ ...c, role, text: c.expected[role] })),
  );

  it.each(cases)('$name as $role', async ({ run, role, text }) => {
    const i = run(ROLES[role]);
    await i.done;
    expect(finalText(i)).toMatch(text);
    // The first response decides visibility; every one must be private.
    expect(i.sent[0]).toEqual({
      method: 'deferReply',
      payload: { flags: MessageFlags.Ephemeral },
    });
  });

  it.each(commands.filter((c) => c.expected.friend === OWNER_ONLY))(
    '$name changes nothing for a friend',
    async ({ run }) => {
      await run(FRIEND).done;
      expect(h.users.listFriends()).toMatchObject([
        { discord_user_id: FRIEND, server_usage_enabled: 0 },
      ]);
    },
  );

  it('a stranger never reaches the provider', async () => {
    await h.translate({ user: STRANGER }).done;
    expect(h.providerCalls).toHaveLength(0);
    expect(h.sessions.size()).toBe(0);
  });

  it('a friend can translate in a server only after the owner enables it', async () => {
    const inServer = { user: FRIEND, context: InteractionContextType.Guild };
    const before = h.translate(inServer);
    await before.done;
    expect(finalText(before)).toMatch(/DMs only/);
    expect(h.providerCalls).toHaveLength(0);

    await h.command('access', { group: 'server', sub: 'enable', userId: FRIEND }).done;
    const after = h.translate(inServer);
    await after.done;
    expect(finalText(after)).toMatch(/result auto-en/);
  });

  it('uses the saved target of whoever runs the command', async () => {
    h.ownerPrefs.setTargetLanguage('uk');
    h.users.setTargetLanguage(FRIEND, 'ru');
    await h.translate({ user: OWNER }).done;
    await h.translate({ user: FRIEND }).done;
    expect(h.providerCalls.map((c) => c.targetLanguage)).toEqual(['uk', 'ru']);
  });
});

describe('/settings show', () => {
  it('tells the saved target apart from the fallback', async () => {
    const before = h.command('settings', { sub: 'show' });
    await before.done;
    expect(finalText(before)).toContain('- your saved target language: `not set`');
    expect(finalText(before)).toContain('- fallback target language: `en`');

    h.ownerPrefs.setTargetLanguage('uk');
    const after = h.command('settings', { sub: 'show' });
    await after.done;
    expect(finalText(after)).toContain('- your saved target language: `uk`');
    expect(finalText(after)).toContain('- fallback target language: `en`');
  });
});

describe('panel ownership', () => {
  it.each(['src', 'tgt', 'sw', 'sv', 'show', 'hide'] as const)(
    'a foreign %s click is refused privately and has no effect',
    async (action) => {
      const { screen, done } = h.translate();
      await done;
      const before = structuredClone(screen);

      const click = h.click(screen, action, { user: FRIEND, value: 'uk' });
      await click.done;

      expect(click.sent).toEqual([
        {
          method: 'reply',
          payload: {
            content: 'These controls belong to someone else.',
            flags: MessageFlags.Ephemeral,
          },
        },
      ]);
      expect(screen).toEqual(before);
      expect(h.providerCalls).toHaveLength(1);
      expect(h.users.getFriend(FRIEND)?.target_language).toBeNull();
      expect(h.ownerPrefs.get().target_language).toBeNull();
    },
  );
});

describe('cache and quota through the router', () => {
  it('logs panel translations like first ones', async () => {
    const logs = captureLogs();
    const { screen, done } = h.translate();
    await done;
    await h.click(screen, 'tgt', { value: 'uk' }).done;
    expect(logs.filter((l) => l.msg === 'translate.success')).toMatchObject([
      { target: 'en', fromCache: false },
      { target: 'uk', fromCache: false },
    ]);
  });

  it('keeps cached translations apart by source and target', async () => {
    const { screen, done } = h.translate();
    await done;
    await h.click(screen, 'tgt', { value: 'uk' }).done;
    expect(screen.content).toContain('result auto-uk');
    await h.click(screen, 'src', { value: 'ru' }).done;
    expect(screen.content).toContain('result ru-uk');
    expect(h.providerCalls).toHaveLength(3);

    // A second identical request is free and shows the same pair.
    const again = h.translate();
    await again.done;
    expect(again.screen.content).toContain('result auto-en');
    expect(h.providerCalls).toHaveLength(3);
  });

  it('opens a fresh allowance when the billing month changes', async () => {
    h.close();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-30T23:00:00Z') });
    h = createHarness({ monthlyLimit: 10 });

    await h.translate({ message: { content: 'bonjour' } }).done;
    const refused = h.translate({ message: { content: 'bonsoir' } });
    await refused.done;
    expect(finalText(refused)).toMatch(/quota/i);
    expect(h.providerCalls).toHaveLength(1);

    vi.setSystemTime(new Date('2026-07-01T00:00:01Z'));
    const allowed = h.translate({ message: { content: 'bonsoir' } });
    await allowed.done;
    expect(finalText(allowed)).toMatch(/result auto-en/);
    expect(h.usage.get('google')).toMatchObject({ billing_month: '2026-07', characters_used: 7 });
  });
});
