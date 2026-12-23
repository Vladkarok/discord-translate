import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database as DatabaseType } from 'better-sqlite3';
import { createTranslationCacheRepository } from '../src/db/cache.js';
import { runMigrations } from '../src/db/migrate.js';
import { createProviderUsageRepository } from '../src/db/provider-usage.js';
import { ProviderError, type ProviderErrorKind } from '../src/providers/types.js';
import type {
  TranslateInput,
  TranslateResult,
  TranslationProvider,
} from '../src/providers/types.js';
import { createTranslateService } from '../src/services/translate.js';
import { captureLogs } from './helpers/logs.js';

const LIMIT = 10_000;

const echoProvider = (
  translateImpl?: (input: TranslateInput) => Promise<TranslateResult>,
): { provider: TranslationProvider; calls: TranslateInput[] } => {
  const calls: TranslateInput[] = [];
  const defaultImpl = (input: TranslateInput): Promise<TranslateResult> =>
    Promise.resolve({
      translatedText: input.text, // echo — placeholders survive
      detectedLanguage: input.sourceLanguage ? null : 'fr',
    });
  return {
    provider: {
      name: 'fake',
      translate: (input) => {
        calls.push(input);
        return (translateImpl ?? defaultImpl)(input);
      },
    },
    calls,
  };
};

describe('translate service', () => {
  let db: DatabaseType;

  const buildService = (
    provider: TranslationProvider,
    monthlyLimit = LIMIT,
  ): ReturnType<typeof createTranslateService> => {
    const usage = createProviderUsageRepository(db);
    const cache = createTranslationCacheRepository(db);
    return createTranslateService({
      provider,
      usage,
      cache,
      providerMonthlyLimit: monthlyLimit,
      storeSourceText: false,
    });
  };

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('rejects empty input without calling the provider', async () => {
    const { provider, calls } = echoProvider();
    const service = buildService(provider);
    const outcome = await service({ text: '   ', targetLanguage: 'en' });
    expect(outcome).toMatchObject({ ok: false, kind: 'empty_input' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a link', 'https://example.com/a'],
    ['mentions and custom emoji', '<@123> <#45> <:wave:111>'],
    ['code', '```ts\nconst a = 1;\n```'],
    ['emoji, digits and punctuation', '👍🏽 100% — 12:30!'],
    ['a literal placeholder token', '⟦7⟧'],
  ])('skips the provider and the quota for %s', async (_name, text) => {
    const { provider, calls } = echoProvider();
    const outcome = await buildService(provider)({ text, targetLanguage: 'en' });
    expect(outcome).toEqual({
      ok: false,
      kind: 'nothing_to_translate',
      message: 'There is nothing to translate here.',
    });
    expect(calls).toHaveLength(0);
    expect(createProviderUsageRepository(db).get('fake')?.characters_used).toBe(0);
  });

  it.each(['д', 'a https://example.com', '你好 <@123>', 'مرحبا'])(
    'still translates %s',
    async (text) => {
      const outcome = await buildService(echoProvider().provider)({ text, targetLanguage: 'en' });
      expect(outcome).toMatchObject({ ok: true, translatedText: text });
    },
  );

  it('translates, bills the payload, and rehydrates placeholders', async () => {
    const { provider, calls } = echoProvider();
    const service = buildService(provider);
    const outcome = await service({ text: 'hi <@123> & `code`', targetLanguage: 'en' });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.translatedText).toBe('hi <@123> & `code`');
    expect(outcome.fromCache).toBe(false);
    expect(outcome.billedCharacters).toBeGreaterThan(0);
    // Provider saw masked + escaped payload, not the raw message.
    expect(calls[0]!.text).not.toContain('<@123>');
    expect(calls[0]!.text).toContain('&amp;');
  });

  it('serves the second identical request from cache with zero billing', async () => {
    const { provider, calls } = echoProvider();
    const service = buildService(provider);
    const usage = createProviderUsageRepository(db);

    const first = await service({ text: 'hello world', targetLanguage: 'en' });
    const second = await service({ text: 'hello world', targetLanguage: 'en' });

    expect(first.ok && !first.fromCache).toBe(true);
    expect(second.ok && second.fromCache).toBe(true);
    if (!second.ok) return;
    expect(second.billedCharacters).toBe(0);
    expect(calls).toHaveLength(1);
    expect(usage.get('fake')?.characters_used).toBe('hello world'.length);
  });

  it("treats 'auto' and undefined source as the same cache entry", async () => {
    const { provider, calls } = echoProvider();
    const service = buildService(provider);

    await service({ text: 'hello world', targetLanguage: 'en' });
    const viaAuto = await service({
      text: 'hello world',
      sourceLanguage: 'auto',
      targetLanguage: 'en',
    });

    expect(viaAuto.ok && viaAuto.fromCache).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('fails with quota_exceeded before calling the provider when the cap is hit', async () => {
    const { provider, calls } = echoProvider();
    const service = buildService(provider, 3); // payload 'hello' (5 chars) > 3
    const outcome = await service({ text: 'hello', targetLanguage: 'en' });
    expect(outcome).toMatchObject({ ok: false, kind: 'quota_exceeded' });
    expect(calls).toHaveLength(0);
  });

  it('refunds the reservation on refund-safe provider errors', async () => {
    const { provider } = echoProvider(() =>
      Promise.reject(new ProviderError('rate_limited', 'slow down')),
    );
    const service = buildService(provider);
    const usage = createProviderUsageRepository(db);

    const outcome = await service({ text: 'hello', targetLanguage: 'en' });
    expect(outcome).toMatchObject({ ok: false, kind: 'rate_limited' });
    expect(usage.get('fake')?.characters_used).toBe(0);
  });

  it('keeps the reservation on ambiguous (transient) provider errors', async () => {
    const { provider } = echoProvider(() =>
      Promise.reject(new ProviderError('transient', 'http 500')),
    );
    const service = buildService(provider);
    const usage = createProviderUsageRepository(db);

    const outcome = await service({ text: 'hello', targetLanguage: 'en' });
    expect(outcome).toMatchObject({ ok: false, kind: 'transient_error' });
    expect(usage.get('fake')?.characters_used).toBe('hello'.length);
  });

  describe('when the month ends during a request', () => {
    const JANUARY = new Date('2026-01-31T23:59:59.900Z');
    const FEBRUARY = new Date('2026-02-01T00:00:00.100Z');

    const used = (): unknown =>
      db
        .prepare('SELECT billing_month, characters_used FROM provider_usage ORDER BY billing_month')
        .all();

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: JANUARY });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('refunds the month that was charged', async () => {
      const rejectInFebruary = vi.fn((): Promise<TranslateResult> => {
        vi.setSystemTime(FEBRUARY);
        return Promise.reject(new ProviderError('rate_limited', 'slow down'));
      });
      const service = buildService(echoProvider(rejectInFebruary).provider);
      // Someone else's request has already been charged to February.
      const usage = createProviderUsageRepository(db);
      usage.ensure('fake', LIMIT, '2026-02');
      usage.reserve('fake', 100, '2026-02');

      await service({ text: 'hello', targetLanguage: 'en' });
      expect(rejectInFebruary).toHaveBeenCalledOnce();
      expect(used()).toEqual([
        { billing_month: '2026-01', characters_used: 0 },
        { billing_month: '2026-02', characters_used: 100 },
      ]);
    });

    it('does not mistake a month without a row for a used-up quota', async () => {
      const usage = createProviderUsageRepository(db);
      let ready = false; // the service also calls ensure when it is created
      const service = createTranslateService({
        provider: echoProvider().provider,
        usage: {
          ...usage,
          ensure: (...args) => {
            usage.ensure(...args);
            if (ready) vi.setSystemTime(FEBRUARY);
          },
        },
        cache: createTranslationCacheRepository(db),
        providerMonthlyLimit: LIMIT,
        storeSourceText: false,
      });
      ready = true;

      const outcome = await service({ text: 'hello', targetLanguage: 'en' });
      expect(outcome).toMatchObject({ ok: true });
      expect(used()).toEqual([{ billing_month: '2026-01', characters_used: 5 }]);
    });
  });

  it('fails with placeholder_corruption when the provider loses a placeholder', async () => {
    const { provider } = echoProvider(() =>
      Promise.resolve({ translatedText: 'placeholder went missing', detectedLanguage: 'fr' }),
    );
    const service = buildService(provider);

    const outcome = await service({ text: 'hi <@123>', targetLanguage: 'en' });
    expect(outcome).toMatchObject({ ok: false, kind: 'placeholder_corruption' });
  });

  describe('provider failures', () => {
    const RAW = 'Requests from 203.0.113.7 to project 4242 are blocked. ' + 'x'.repeat(400);

    it.each<[ProviderErrorKind, string, string]>([
      ['auth', 'auth_error', 'translate.refunded'],
      ['unsupported_language', 'unsupported_language', 'translate.refunded'],
      ['pre_send_validation', 'unknown_error', 'translate.refunded'],
      ['rate_limited', 'rate_limited', 'translate.refunded'],
      ['transient', 'transient_error', 'translate.kept_reservation'],
      ['unknown', 'unknown_error', 'translate.kept_reservation'],
    ])('%s is shown as %s, with the raw reason only in the log', async (kind, shown, event) => {
      const logs = captureLogs();
      const { provider } = echoProvider(() => Promise.reject(new ProviderError(kind, RAW)));
      const outcome = await buildService(provider)({ text: 'hello', targetLanguage: 'en' });

      expect(outcome).toMatchObject({ ok: false, kind: shown });
      if (outcome.ok) return;
      expect(outcome.message).not.toBe('');
      expect(outcome.message).not.toContain('203.0.113.7');
      expect(logs.find((l) => l.msg === event)).toMatchObject({ kind, detail: RAW.slice(0, 300) });
    });
  });

  it('logs every success with what it cost and where it came from', async () => {
    const logs = captureLogs();
    const service = buildService(echoProvider().provider);
    await service({ text: 'hello', targetLanguage: 'en' });
    await service({ text: 'hello', targetLanguage: 'en' });

    expect(logs.filter((l) => l.msg === 'translate.success')).toMatchObject([
      { provider: 'fake', source: 'fr', target: 'en', billed: 5, fromCache: false },
      { provider: 'fake', source: 'fr', target: 'en', billed: 0, fromCache: true },
    ]);
  });

  describe('text that is already in the target language', () => {
    const text = 'hi <@123>, \n see `code`'; // spaces that HTML does not keep
    const answers =
      (detectedLanguage: string | null, change = (html: string): string => html) =>
      (input: TranslateInput): Promise<TranslateResult> =>
        Promise.resolve({ translatedText: change(input.text), detectedLanguage });

    it('is recognised, from the cache too', async () => {
      const service = buildService(echoProvider(answers('en')).provider);
      for (const fromCache of [false, true]) {
        expect(await service({ text, targetLanguage: 'en' })).toMatchObject({
          ok: true,
          alreadyInTarget: true,
          fromCache,
        });
      }
    });

    it.each([
      [
        'the text changed, so the detection was wrong',
        answers('en', (s) => s.replace('hi', 'hello')),
      ],
      ['another language was detected', answers('fr')],
      ['no language was detected', answers(null)],
    ])('is not assumed when %s', async (_name, answer) => {
      const service = buildService(echoProvider(answer).provider);
      expect(await service({ text, targetLanguage: 'en' })).toMatchObject({
        ok: true,
        alreadyInTarget: false,
      });
    });
  });

  it('names the chosen source when it was not detected', async () => {
    const service = buildService(echoProvider().provider);
    const request = { text: 'hello', sourceLanguage: 'ru', targetLanguage: 'en' };
    for (let i = 0; i < 2; i++) {
      expect(await service(request)).toMatchObject({ sourceLanguage: 'ru', detected: false });
    }
  });

  it('returns a paid translation even when it cannot be cached', async () => {
    const logs = captureLogs();
    const cache = createTranslationCacheRepository(db);
    const service = createTranslateService({
      provider: echoProvider().provider,
      usage: createProviderUsageRepository(db),
      cache: {
        ...cache,
        put: () => {
          throw new Error('disk full');
        },
      },
      providerMonthlyLimit: LIMIT,
      storeSourceText: false,
    });

    const outcome = await service({ text: 'hello', targetLanguage: 'en' });
    expect(outcome).toMatchObject({ ok: true, translatedText: 'hello' });
    expect(logs.find((l) => l.msg === 'translate.cache_put_failed')).toMatchObject({
      level: 'warn',
      err: 'disk full',
    });
  });
});
