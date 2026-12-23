/**
 * Drives the real interaction router with fake Discord interactions.
 *
 * Everything behind the router is real (repositories on an in-memory
 * database, translate service, session store). Only the two network edges are
 * fake: Discord's REST calls and the translation provider. Both record what
 * they were asked and, for the kinds listed in `held`, wait until the test
 * settles them, so a test can choose any ordering or failure.
 */
import Database from 'better-sqlite3';
import { Collection, InteractionContextType, type Interaction } from 'discord.js';
import type { Config } from '../../src/config.js';
import {
  createTranslationCacheRepository,
  type TranslationCacheRepository,
} from '../../src/db/cache.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createOwnerPrefsRepository, type OwnerPrefsRepository } from '../../src/db/owner-prefs.js';
import {
  createProviderUsageRepository,
  type ProviderUsageRepository,
} from '../../src/db/provider-usage.js';
import { createUsersRepository, type UsersRepository } from '../../src/db/users.js';
import { buildInteractionRouter } from '../../src/interactions/router.js';
import type { TranslateInput, TranslateResult } from '../../src/providers/types.js';
import { createTranslateService } from '../../src/services/translate.js';
import { createSessionStore, type SessionStore } from '../../src/sessions/store.js';

export const OWNER = '100000000000000001';
export const FRIEND = '100000000000000002';
export const STRANGER = '100000000000000003';

export type OpKind =
  | 'deferReply'
  | 'deferUpdate'
  | 'reply'
  | 'editReply'
  | 'followUp'
  | 'providerCall';

/** One network request, waiting for the test unless its kind is not held. */
export interface Op {
  readonly kind: OpKind;
  readonly payload: unknown;
  succeed(): Promise<void>;
  /** The server acted on the request; its answer is still on the way. */
  apply(): void;
  fail(err?: Error): Promise<void>;
  /** The server acted on the request, but its answer never came back. */
  loseResponse(): Promise<void>;
}

export interface MessagePayload {
  readonly content?: string;
  readonly embeds?: readonly unknown[];
  readonly components?: readonly unknown[];
  readonly flags?: number;
}

export interface Sent {
  readonly method: Exclude<OpKind, 'providerCall'>;
  readonly payload: MessagePayload;
}

export interface FakeInteraction {
  readonly sent: readonly Sent[];
  /** Resolves when the router has finished with this interaction. */
  readonly done: Promise<void>;
}

/** What the user sees in the ephemeral translation message. */
export interface Screen {
  content: string;
  embeds: readonly unknown[];
  components: readonly unknown[];
}

export interface PanelView {
  readonly expanded: boolean;
  readonly source: string | undefined;
  readonly target: string | undefined;
  readonly swapDisabled: boolean | undefined;
  readonly saveLabel: string | undefined;
}

interface ComponentJson {
  readonly custom_id: string;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly options?: ReadonlyArray<{ readonly value: string; readonly default?: boolean }>;
}

const toJson = (values: readonly unknown[]): readonly unknown[] =>
  JSON.parse(JSON.stringify(values)) as unknown[];

const componentsOf = (screen: Screen): readonly ComponentJson[] =>
  (screen.components as ReadonlyArray<{ components: readonly ComponentJson[] }>).flatMap(
    (row) => row.components,
  );

/** Lets every already-resolved promise chain run to its next real wait. */
export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export interface UserInput {
  readonly user?: string;
  readonly context?: InteractionContextType | null;
}

export type ClickAction = 'src' | 'tgt' | 'sw' | 'sv' | 'show' | 'hide';

export interface HarnessOptions {
  readonly monthlyLimit?: number;
  readonly held?: readonly OpKind[];
  readonly now?: () => number;
}

export const createHarness = (options: HarnessOptions = {}) => {
  const db = new Database(':memory:');
  runMigrations(db);
  const users: UsersRepository = createUsersRepository(db);
  const ownerPrefs: OwnerPrefsRepository = createOwnerPrefsRepository(db);
  const usage: ProviderUsageRepository = createProviderUsageRepository(db);
  const cache: TranslationCacheRepository = createTranslationCacheRepository(db);
  const sessions: SessionStore = createSessionStore(options.now);
  users.addFriend(FRIEND);

  const monthlyLimit = options.monthlyLimit ?? 500_000;
  const config: Config = {
    DISCORD_TOKEN: 'token',
    DISCORD_CLIENT_ID: 'client',
    OWNER_DISCORD_ID: OWNER,
    GOOGLE_TRANSLATE_API_KEY: 'key',
    GOOGLE_MONTHLY_CHAR_LIMIT: monthlyLimit,
    CACHE_STORE_SOURCE_TEXT: false,
    DEFAULT_TARGET_LANGUAGE: 'en',
    DATABASE_PATH: ':memory:',
    LOG_LEVEL: 'info',
    SKIP_COMMAND_REGISTRATION: true,
  };

  const held = new Set<OpKind>(options.held ?? []);
  const pending: Op[] = [];

  /** Runs `effect` once the request is allowed to succeed. */
  const request = <T>(kind: OpKind, payload: unknown, effect: () => T): Promise<T> => {
    if (!held.has(kind)) return Promise.resolve().then(effect);
    return new Promise<T>((resolve, reject) => {
      const settle = (finish: () => void) => (): Promise<void> => {
        pending.splice(pending.indexOf(op), 1);
        finish();
        return flush();
      };
      const op: Op = {
        kind,
        payload,
        succeed: settle(() => {
          resolve(effect());
        }),
        apply: () => {
          effect();
        },
        fail: (err = new Error(`${kind} failed`)) =>
          settle(() => {
            reject(err);
          })(),
        loseResponse: settle(() => {
          effect();
          reject(new Error(`${kind} timed out`));
        }),
      };
      pending.push(op);
    });
  };

  const providerCalls: TranslateInput[] = [];
  /** Replace to change what "Google" answers. The default names the pair. */
  const provider = {
    respond: (input: TranslateInput): TranslateResult => ({
      provider: 'google',
      sourceLanguage: input.sourceLanguage ?? 'fr',
      targetLanguage: input.targetLanguage,
      translatedText: `result ${input.sourceLanguage ?? 'auto'}-${input.targetLanguage}`,
      detected: input.sourceLanguage === undefined,
      billedCharacters: input.text.length,
    }),
  };

  const translateService = createTranslateService({
    provider: {
      name: 'google',
      supports: () => true,
      translate: (input) => {
        providerCalls.push(input);
        return request('providerCall', input, () => provider.respond(input));
      },
    },
    usage,
    cache,
    providerMonthlyLimit: monthlyLimit,
    storeSourceText: false,
  });

  const router = buildInteractionRouter({
    config,
    users,
    ownerPrefs,
    usage,
    cache,
    translateService,
    sessions,
  });

  /** Same preconditions as discord.js: one initial response, then edits. */
  const dispatch = (
    kind: 'translate' | 'chat' | 'component',
    fields: Record<string, unknown>,
    who: UserInput,
    screen: Screen | undefined,
  ): FakeInteraction => {
    const sent: Sent[] = [];
    const state = { deferred: false, replied: false };

    const send = async (
      method: Sent['method'],
      payload: MessagePayload,
      effect: () => void,
    ): Promise<void> => {
      const initial = method !== 'editReply' && method !== 'followUp';
      if (initial === (state.deferred || state.replied)) {
        throw new Error(initial ? 'InteractionAlreadyReplied' : 'InteractionNotReplied');
      }
      await request(method, payload, () => {
        sent.push({ method, payload });
        effect();
      });
    };

    const interaction = {
      user: { id: who.user ?? OWNER },
      context: who.context === undefined ? InteractionContextType.BotDM : who.context,
      locale: 'en-US',
      get deferred() {
        return state.deferred;
      },
      get replied() {
        return state.replied;
      },
      isRepliable: () => true,
      isMessageContextMenuCommand: () => kind === 'translate',
      isChatInputCommand: () => kind === 'chat',
      isMessageComponent: () => kind === 'component',
      isCommand: () => kind !== 'component',
      deferReply: (payload: MessagePayload = {}) =>
        send('deferReply', payload, () => {
          state.deferred = true;
        }),
      deferUpdate: () =>
        send('deferUpdate', {}, () => {
          state.deferred = true;
        }),
      reply: (payload: MessagePayload) =>
        send('reply', payload, () => {
          state.replied = true;
        }),
      followUp: (payload: MessagePayload) => send('followUp', payload, () => undefined),
      editReply: (payload: MessagePayload) => {
        // Serialised when sent, as a real request would be.
        const patch: Partial<Screen> = {
          ...(payload.content === undefined ? {} : { content: payload.content }),
          ...(payload.embeds === undefined ? {} : { embeds: toJson(payload.embeds) }),
          ...(payload.components === undefined ? {} : { components: toJson(payload.components) }),
        };
        return send('editReply', payload, () => {
          state.replied = true;
          if (screen) Object.assign(screen, patch);
        });
      },
      ...fields,
    };

    return { sent, done: router(interaction as unknown as Interaction) };
  };

  return {
    config,
    db,
    users,
    ownerPrefs,
    usage,
    cache,
    sessions,
    provider,
    providerCalls,
    held,
    pending,

    /** Next waiting request of this kind; fails loudly when there is none. */
    next(kind: OpKind): Op {
      const op = pending.find((p) => p.kind === kind);
      if (!op) throw new Error(`no pending ${kind}; have: ${pending.map((p) => p.kind).join()}`);
      return op;
    },

    command(
      name: string,
      input: UserInput & {
        readonly group?: string;
        readonly sub?: string;
        readonly userId?: string;
      } = {},
    ): FakeInteraction {
      return dispatch(
        'chat',
        {
          commandName: name,
          commandType: 1,
          options: {
            getSubcommandGroup: () => input.group ?? null,
            getSubcommand: () => input.sub ?? '',
            getString: () => input.userId ?? null,
          },
        },
        input,
        undefined,
      );
    },

    /** Runs Apps → Translate. `message` overrides fields of the target. */
    translate(input: UserInput & { readonly message?: Record<string, unknown> } = {}) {
      const screen: Screen = { content: '', embeds: [], components: [] };
      const interaction = dispatch(
        'translate',
        {
          commandName: 'Translate',
          commandType: 3,
          targetMessage: {
            id: '900000000000000001',
            content: 'bonjour',
            messageSnapshots: new Collection(),
            ...input.message,
          },
        },
        input,
        screen,
      );
      return { ...interaction, screen };
    },

    /** Clicks a control of a translation message. */
    click(
      screen: Screen,
      action: ClickAction,
      input: UserInput & { readonly value?: string } = {},
    ): FakeInteraction {
      return dispatch(
        'component',
        {
          customId: `dt:${action}:${sessionIdOf(screen)}`,
          values: input.value === undefined ? [] : [input.value],
          message: { content: screen.content, components: screen.components },
        },
        input,
        screen,
      );
    },

    close(): void {
      sessions.stop();
      db.close();
    },
  };
};

export type Harness = ReturnType<typeof createHarness>;

export const sessionIdOf = (screen: Screen): string => {
  const id = componentsOf(screen)[0]?.custom_id.split(':')[2];
  if (!id) throw new Error('screen has no panel');
  return id;
};

export const viewOf = (screen: Screen): PanelView => {
  const all = componentsOf(screen);
  const find = (action: string): ComponentJson | undefined =>
    all.find((c) => c.custom_id.startsWith(`dt:${action}:`));
  const selected = (action: string): string | undefined =>
    find(action)?.options?.find((o) => o.default)?.value;
  return {
    expanded: find('hide') !== undefined,
    source: selected('src'),
    target: selected('tgt'),
    swapDisabled: find('sw')?.disabled,
    saveLabel: find('sv')?.label,
  };
};
