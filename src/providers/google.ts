/**
 * Google Cloud Translation v2 adapter (API-key auth).
 *
 * Endpoint:
 *   POST https://translation.googleapis.com/language/translate/v2
 *   header x-goog-api-key: KEY
 *   { q: [text], target: 'en', source?: 'fr', format: 'html' }
 *
 * Billing: Google bills the total length of the `q` strings sent,
 * including HTML markup (so our `<span translate="no">` wrappers count).
 * `billedCharacters` reflects that.
 *
 * v1 uses format=html so we can wrap placeholders in
 * `<span translate="no">` and have Google leave them alone (per its
 * documented behavior for the `translate` attribute).
 *
 * Free tier: 500K characters/month total (Basic + Advanced). Permanent.
 */
import { z } from 'zod';
import { SUPPORTED_LANG_CODES } from '../languages.js';
import { ProviderError, type TranslationProvider } from './types.js';

const ENDPOINT = 'https://translation.googleapis.com/language/translate/v2';
const PROVIDER_NAME = 'google';

// Google v2 accepts ISO 639-1 codes. Our internal codes map 1:1 (no
// regional variants required), so the app-wide list is also the
// provider-supported list.
const SUPPORTED_TARGETS = new Set<string>(SUPPORTED_LANG_CODES);
const SUPPORTED_SOURCES = new Set<string>([...SUPPORTED_LANG_CODES, 'auto']);

export interface GoogleProviderOptions {
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch; // injectable for tests
  readonly timeoutMs?: number; // default 10s
}

// One text is sent per request, so only the first translation matters.
const successSchema = z.object({
  data: z.object({
    translations: z.tuple(
      [
        z.object({
          translatedText: z.string().min(1),
          // Only shown to the user, so a bad value must not lose a paid result.
          detectedSourceLanguage: z.string().nullish().catch(null),
        }),
      ],
      z.unknown(),
    ),
  }),
});

const errorSchema = z.object({ error: z.object({ message: z.string() }) });

export const createGoogleProvider = (opts: GoogleProviderOptions): TranslationProvider => {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  return {
    name: PROVIDER_NAME,

    supports(input) {
      const src = input.sourceLanguage ?? 'auto';
      return SUPPORTED_SOURCES.has(src) && SUPPORTED_TARGETS.has(input.targetLanguage);
    },

    async translate(input) {
      if (!this.supports(input)) {
        throw new ProviderError(
          'unsupported_language',
          `unsupported language pair: ${input.sourceLanguage ?? 'auto'} -> ${input.targetLanguage}`,
        );
      }

      const body: Record<string, unknown> = {
        q: [input.text],
        target: input.targetLanguage,
        format: 'html',
      };
      if (input.sourceLanguage && input.sourceLanguage !== 'auto') {
        body.source = input.sourceLanguage;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);

      let res: Response;
      let json: unknown;
      try {
        // Key travels in a header, not the query string — keeps it out of
        // anything that ever logs a URL.
        res = await fetchImpl(ENDPOINT, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': opts.apiKey,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        // Read the body inside the timeout: fetch resolves at the headers,
        // and a stalled body would otherwise wait without limit.
        json = await safeJson(res);
      } catch (err: unknown) {
        throw new ProviderError(
          'transient',
          controller.signal.aborted
            ? `request timed out after ${String(timeoutMs)}ms`
            : `network error: ${transportReason(err)}`,
        );
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        throw classifyHttpError(res.status, json);
      }

      const parsed = successSchema.safeParse(json);
      if (!parsed.success) {
        throw new ProviderError('unknown', 'google response has no valid translation');
      }
      const [translation] = parsed.data.data.translations;

      const detected = !input.sourceLanguage || input.sourceLanguage === 'auto';

      return {
        provider: PROVIDER_NAME,
        sourceLanguage: translation.detectedSourceLanguage ?? input.sourceLanguage ?? null,
        targetLanguage: input.targetLanguage,
        translatedText: translation.translatedText,
        detected,
        billedCharacters: input.text.length, // Google bills q-string length
      };
    },
  };
};

const classifyHttpError = (status: number, json: unknown): ProviderError => {
  const parsed = errorSchema.safeParse(json);
  const msg = parsed.success ? parsed.data.error.message : `HTTP ${String(status)}`;
  if (status === 400) {
    // Google answers 400, not 401, for an invalid or expired API key.
    if (/api key/i.test(msg)) {
      return new ProviderError('auth', msg);
    }
    // Distinguish unsupported lang from generic 400 by message text.
    if (/invalid.*(target|source)/i.test(msg) || /language/i.test(msg)) {
      return new ProviderError('unsupported_language', msg);
    }
    return new ProviderError('pre_send_validation', msg);
  }
  // Google reports some exhausted quotas as 403 rather than 429.
  if (status === 403 && /limit exceeded|quota/i.test(msg)) {
    return new ProviderError('rate_limited', msg);
  }
  if (status === 401 || status === 403) {
    return new ProviderError('auth', msg);
  }
  if (status === 429) {
    return new ProviderError('rate_limited', msg);
  }
  if (status >= 500) {
    return new ProviderError('transient', msg);
  }
  return new ProviderError('unknown', msg);
};

/** A body that is not JSON reads as empty; a failed read is still an error. */
const safeJson = async (res: Response): Promise<unknown> => {
  try {
    return await res.json();
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return {};
    throw err;
  }
};

/**
 * Names a failed request, e.g. `ENOTFOUND`. The exception's own text stays
 * out of the logs, because fetch can quote a header value, the API key
 * included. fetch reports most failures as a TypeError and puts the code on
 * its `cause`.
 */
const transportReason = (err: unknown): string => {
  if (!(err instanceof Error)) return 'unknown';
  return errorCode(err.cause) ?? errorCode(err) ?? err.name;
};

const errorCode = (err: unknown): string | undefined =>
  err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
