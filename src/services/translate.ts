/**
 * Translation orchestrator. The Discord interaction layer calls this and
 * gets back either a finished render or a typed failure.
 *
 * Order of operations (per plan §"Translation Service Design"):
 *
 *   1. Protect non-translatable spans → masked text. Stop if no letters
 *      are left.
 *   2. Cache lookup; a hit costs nothing and ends here.
 *   3. Build provider payload (format=html) → know billed characters.
 *   4. Atomic quota reservation against provider monthly cap.
 *   5. Call the provider. On error, refund only if refund-safe.
 *   6. Rehydrate placeholders, verify integrity.
 *   7. Cache the result and return it.
 */
import {
  PlaceholderIntegrityError,
  fromHtmlPayload,
  hasTranslatableText,
  protect,
  rehydrate,
  toHtmlPayload,
} from '../text/placeholders.js';
import {
  ProviderError,
  isRefundSafe,
  type ProviderErrorKind,
  type TranslationProvider,
} from '../providers/types.js';
import { currentBillingMonth, type ProviderUsageRepository } from '../db/provider-usage.js';
import type { TranslationCacheRepository } from '../db/cache.js';
import { log } from '../logger.js';

export interface TranslateRequest {
  readonly text: string; // raw message content
  readonly sourceLanguage?: string; // 'auto' or ISO; undefined === auto
  readonly targetLanguage: string;
}

export interface TranslateSuccess {
  readonly ok: true;
  readonly provider: string;
  readonly sourceLanguage: string | null;
  readonly targetLanguage: string;
  readonly detected: boolean;
  readonly originalText: string;
  readonly translatedText: string;
  readonly alreadyInTarget: boolean; // detected as the target language and unchanged
  readonly billedCharacters: number;
  readonly fromCache: boolean;
}

export type TranslateFailureKind =
  | 'empty_input'
  | 'nothing_to_translate'
  | 'quota_exceeded'
  | 'unsupported_language'
  | 'auth_error'
  | 'rate_limited'
  | 'transient_error'
  | 'placeholder_corruption'
  | 'unknown_error';

export interface TranslateFailure {
  readonly ok: false;
  readonly kind: TranslateFailureKind;
  readonly message: string;
}

// What the user reads. The provider's own words can name the server's IP or
// the project number, so they go to the log (`detail`) and never to Discord.
const FAILURE_TEXT: Record<TranslateFailureKind, string> = {
  empty_input: 'That message has no text to translate.',
  nothing_to_translate: 'There is nothing to translate here.',
  quota_exceeded: 'Monthly translation quota reached. Try again next month.',
  unsupported_language: 'The translation service does not support this language pair.',
  auth_error: 'The translation service rejected the API key. Please tell the bot owner.',
  rate_limited: 'The translation service is limiting requests. Please try again later.',
  transient_error: 'The translation service did not respond properly. Please try again.',
  placeholder_corruption:
    'The translation came back malformed (mentions or code blocks were lost). Please try again.',
  unknown_error: 'The translation failed. Please try again later.',
};

const MAX_LOGGED_DETAIL = 300;

const failure = (kind: TranslateFailureKind): TranslateFailure => ({
  ok: false,
  kind,
  message: FAILURE_TEXT[kind],
});

const succeed = (result: Omit<TranslateSuccess, 'ok'>): TranslateSuccess => {
  log('info', 'translate.success', {
    provider: result.provider,
    source: result.sourceLanguage,
    target: result.targetLanguage,
    billed: result.billedCharacters,
    fromCache: result.fromCache,
  });
  return { ok: true, ...result };
};

export type TranslateOutcome = TranslateSuccess | TranslateFailure;

export interface TranslateServiceDeps {
  readonly provider: TranslationProvider;
  readonly usage: ProviderUsageRepository;
  readonly cache: TranslationCacheRepository;
  readonly providerMonthlyLimit: number;
  readonly storeSourceText: boolean;
}

export const createTranslateService = (deps: TranslateServiceDeps) => {
  // Ensure the current month's row exists once at startup. Subsequent
  // months will lazily ensure on first call.
  deps.usage.ensure(deps.provider.name, deps.providerMonthlyLimit, currentBillingMonth());
  let lastEnsuredMonth = '';

  return async (req: TranslateRequest): Promise<TranslateOutcome> => {
    if (!req.text.trim()) {
      return failure('empty_input');
    }

    // Protect non-translatable spans.
    const { masked, originals } = protect(req.text);
    if (!hasTranslatableText(masked)) {
      return failure('nothing_to_translate');
    }

    // Normalize auto-detect: callers pass either `'auto'` or `undefined`.
    // One representation from here down — `undefined` internally, `'auto'`
    // in the cache key.
    const source = req.sourceLanguage === 'auto' ? undefined : req.sourceLanguage;
    const sourceKey = source ?? 'auto';

    /** The last step for a cached and a fresh translation. Throws PlaceholderIntegrityError. */
    const finish = (
      maskedTranslation: string,
      sourceLanguage: string | null,
      cost: Pick<TranslateSuccess, 'billedCharacters' | 'fromCache'>,
    ): TranslateSuccess => {
      const translatedText = rehydrate(maskedTranslation, originals);
      return succeed({
        provider: deps.provider.name,
        sourceLanguage,
        targetLanguage: req.targetLanguage,
        detected: source === undefined,
        originalText: req.text,
        translatedText,
        // Detection alone can be wrong, for example for Russian and Ukrainian.
        // Then the text changes, and the user should see the translation.
        alreadyInTarget:
          source === undefined &&
          sourceLanguage === req.targetLanguage &&
          collapseSpace(translatedText) === collapseSpace(req.text),
        ...cost,
      });
    };

    // --- Cache lookup ---
    const cacheKey = deps.cache.computeKey({
      provider: deps.provider.name,
      sourceLanguage: sourceKey,
      targetLanguage: req.targetLanguage,
      maskedText: masked,
    });

    const hit = deps.cache.get(cacheKey);
    if (hit) {
      try {
        return finish(hit.translated_text, hit.source_language, {
          billedCharacters: 0,
          fromCache: true,
        });
      } catch (err: unknown) {
        // Cache entry's placeholder count doesn't match this request's
        // originals — treat as miss and continue.
        log('warn', 'translate.cache_placeholder_mismatch', {
          err: err instanceof PlaceholderIntegrityError ? err.detail : String(err),
        });
      }
    }

    // --- Quota reservation ---
    const payload = toHtmlPayload(masked);
    // Read once: the month can change before the reservation or the refund.
    const month = currentBillingMonth();
    if (month !== lastEnsuredMonth) {
      deps.usage.ensure(deps.provider.name, deps.providerMonthlyLimit, month);
      lastEnsuredMonth = month;
    }

    const billed = payload.length;
    const reserved = deps.usage.reserve(deps.provider.name, billed, month);
    if (!reserved) {
      log('warn', 'translate.quota_exceeded', { provider: deps.provider.name, billed });
      return failure('quota_exceeded');
    }

    // --- Provider call ---
    let providerResult;
    try {
      const providerInput =
        source === undefined
          ? { text: payload, targetLanguage: req.targetLanguage }
          : {
              text: payload,
              sourceLanguage: source,
              targetLanguage: req.targetLanguage,
            };
      providerResult = await deps.provider.translate(providerInput);
    } catch (err: unknown) {
      const kind: ProviderErrorKind = err instanceof ProviderError ? err.kind : 'unknown';
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, MAX_LOGGED_DETAIL);

      if (isRefundSafe(kind)) {
        deps.usage.refund(deps.provider.name, billed, month);
        log('warn', 'translate.refunded', { kind, billed, detail });
      } else {
        log('warn', 'translate.kept_reservation', { kind, billed, detail });
      }

      return failure(mapErrorKind(kind));
    }

    // --- Rehydrate + cache store ---
    const unwrapped = fromHtmlPayload(providerResult.translatedText);
    const sourceLanguage = providerResult.detectedLanguage ?? source ?? null;
    let result: TranslateSuccess;
    try {
      result = finish(unwrapped, sourceLanguage, { billedCharacters: billed, fromCache: false });
    } catch (err: unknown) {
      log('error', 'translate.placeholder_corruption', {
        err: err instanceof PlaceholderIntegrityError ? err.detail : String(err),
        billed,
      });
      return failure('placeholder_corruption');
    }

    // Cache the pre-rehydrate translation. Different users hitting the
    // same masked text will get a hit and rehydrate with their own
    // originals. The translation is already paid for, so a failed write
    // must not lose it.
    try {
      deps.cache.put({
        key: cacheKey,
        provider: deps.provider.name,
        sourceLanguage,
        targetLanguage: req.targetLanguage,
        maskedText: masked,
        translatedText: unwrapped,
        storeSourceText: deps.storeSourceText,
      });
    } catch (err: unknown) {
      log('warn', 'translate.cache_put_failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }

    return result;
  };
};

/** Spaces around line breaks do not survive the trip through HTML. */
const collapseSpace = (s: string): string => s.replace(/\s+/g, ' ').trim();

export type TranslateService = ReturnType<typeof createTranslateService>;

const mapErrorKind = (kind: ProviderErrorKind): TranslateFailureKind => {
  switch (kind) {
    case 'auth':
      return 'auth_error';
    case 'unsupported_language':
      return 'unsupported_language';
    case 'rate_limited':
      return 'rate_limited';
    case 'transient':
      return 'transient_error';
    case 'pre_send_validation':
    case 'unknown':
      return 'unknown_error';
  }
};
