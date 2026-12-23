import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createGoogleProvider } from '../src/providers/google.js';
import { ProviderError } from '../src/providers/types.js';

interface CapturedCall {
  url: string;
  init: RequestInit;
}

// Builds a fresh Response per call — a Response body is single-use, and
// some tests issue more than one request against the same fake.
const providerWith = (
  status: number,
  body: unknown,
): { provider: ReturnType<typeof createGoogleProvider>; calls: CapturedCall[] } => {
  const calls: CapturedCall[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    calls.push({ url, init: init ?? {} });
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { provider: createGoogleProvider({ apiKey: 'secret-key', fetchImpl }), calls };
};

const SUCCESS_BODY = {
  data: { translations: [{ translatedText: 'hello', detectedSourceLanguage: 'fr' }] },
};

describe('createGoogleProvider — request shape', () => {
  it('sends the API key in a header, never in the URL', async () => {
    const { provider, calls } = providerWith(200, SUCCESS_BODY);
    await provider.translate({ text: 'bonjour', targetLanguage: 'en' });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).not.toContain('secret-key');
    expect(calls[0]!.url).not.toContain('key=');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('secret-key');
  });

  it('omits source for auto-detect and includes it when explicit', async () => {
    const { provider, calls } = providerWith(200, SUCCESS_BODY);
    await provider.translate({ text: 'a', targetLanguage: 'en' });
    await provider.translate({ text: 'a', sourceLanguage: 'fr', targetLanguage: 'en' });

    const bodyAuto = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
    const bodyExplicit = JSON.parse(calls[1]!.init.body as string) as Record<string, unknown>;
    expect(bodyAuto.source).toBeUndefined();
    expect(bodyAuto.format).toBe('html');
    expect(bodyExplicit.source).toBe('fr');
  });

  it('rejects unsupported language pairs before any network call', async () => {
    const { provider, calls } = providerWith(200, SUCCESS_BODY);
    await expect(provider.translate({ text: 'a', targetLanguage: 'de' })).rejects.toMatchObject({
      kind: 'unsupported_language',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('createGoogleProvider — response handling', () => {
  it('parses a successful translation with detected source', async () => {
    const { provider } = providerWith(200, SUCCESS_BODY);
    const result = await provider.translate({ text: 'bonjour', targetLanguage: 'en' });
    expect(result).toMatchObject({
      provider: 'google',
      sourceLanguage: 'fr',
      targetLanguage: 'en',
      translatedText: 'hello',
      detected: true,
      billedCharacters: 'bonjour'.length,
    });
  });

  it.each([
    ['null', null],
    ['a string', 'ok'],
    ['no translations', { data: { translations: [] } }],
    ['a null translation', { data: { translations: [null] } }],
    ['no translatedText', { data: { translations: [{}] } }],
    ['an empty translatedText', { data: { translations: [{ translatedText: '' }] } }],
    ['a translatedText that is not text', { data: { translations: [{ translatedText: 42 }] } }],
  ])('throws unknown when the body is or has %s', async (_name, body) => {
    const { provider } = providerWith(200, body);
    const attempt = provider.translate({ text: 'a', targetLanguage: 'en' });
    await expect(attempt).rejects.toBeInstanceOf(ProviderError);
    await expect(attempt).rejects.toMatchObject({ kind: 'unknown' });
  });

  it.each([7, null])('keeps the translation when the detected language is %s', async (language) => {
    const { provider } = providerWith(200, {
      data: { translations: [{ translatedText: 'hello', detectedSourceLanguage: language }] },
    });
    const result = await provider.translate({ text: 'a', targetLanguage: 'en' });
    expect(result).toMatchObject({ translatedText: 'hello', sourceLanguage: null });
  });

  it.each([
    [400, { error: { message: 'Invalid target language' } }, 'unsupported_language'],
    [400, { error: { message: 'Bad payload' } }, 'pre_send_validation'],
    [400, { error: { message: 'API key not valid. Please pass a valid API key.' } }, 'auth'],
    [401, {}, 'auth'],
    [403, {}, 'auth'],
    [403, { error: { message: 'User Rate Limit Exceeded' } }, 'rate_limited'],
    [403, { error: { message: 'Quota exceeded for quota metric' } }, 'rate_limited'],
    [429, {}, 'rate_limited'],
    [429, null, 'rate_limited'],
    [500, {}, 'transient'],
    [503, {}, 'transient'],
    [418, {}, 'unknown'],
  ])('classifies HTTP %i as %s', async (status, body, kind) => {
    const { provider } = providerWith(status, body);
    await expect(provider.translate({ text: 'a', targetLanguage: 'en' })).rejects.toMatchObject({
      kind,
    });
  });

  it('classifies a timeout as transient', async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    const provider = createGoogleProvider({ apiKey: 'k', fetchImpl, timeoutMs: 10 });

    const attempt = provider.translate({ text: 'a', targetLanguage: 'en' });
    await expect(attempt).rejects.toBeInstanceOf(ProviderError);
    await expect(attempt).rejects.toMatchObject({ kind: 'transient' });
    await expect(attempt).rejects.toThrow(/timed out/);
  });

  it('names a failed request by its code, never by text that can quote the key', async () => {
    const failWith = async (apiKey: string, fetchImpl: typeof fetch): Promise<unknown> =>
      createGoogleProvider({ apiKey, fetchImpl })
        .translate({ text: 'a', targetLanguage: 'en' })
        .catch((err: unknown) => err);

    // Node's own fetch builds the headers and throws before it connects.
    const badHeader = await failWith('MARK\nER', (_input, init) =>
      fetch('http://127.0.0.1:1', init),
    );
    expect(badHeader).toMatchObject({ kind: 'transient', message: 'network error: TypeError' });
    expect(inspect(badHeader)).not.toContain('MARK');

    for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']) {
      const cause = Object.assign(new Error('MARKER'), { code });
      const failed = await failWith('MARKER', () =>
        Promise.reject(new TypeError('fetch failed', { cause })),
      );
      expect(failed).toMatchObject({ kind: 'transient', message: `network error: ${code}` });
      expect(inspect(failed)).not.toContain('MARKER');
    }
  });

  // Both start a real server: the point is what fetch does once the headers
  // have arrived, which a fake Response cannot show.
  const withServer = async (
    respond: (res: ServerResponse) => void,
    test: (fetchImpl: typeof fetch) => Promise<void>,
  ): Promise<void> => {
    const server = createServer((_req, res) => {
      respond(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await test((_input, init) => fetch(`http://127.0.0.1:${String(port)}`, init));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };

  it('times out when the body stalls after the headers', { timeout: 4000 }, async () => {
    await withServer(
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"data":');
      },
      async (fetchImpl) => {
        const provider = createGoogleProvider({ apiKey: 'k', fetchImpl, timeoutMs: 200 });
        const attempt = provider.translate({ text: 'a', targetLanguage: 'en' });
        await expect(attempt).rejects.toMatchObject({ kind: 'transient' });
        await expect(attempt).rejects.toThrow(/timed out/);
      },
    );
  });

  it('reports a connection lost mid-body as transient, not as an empty answer', async () => {
    await withServer(
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
        res.write('{"data":', () => {
          res.destroy();
        });
      },
      async (fetchImpl) => {
        const provider = createGoogleProvider({ apiKey: 'k', fetchImpl });
        await expect(provider.translate({ text: 'a', targetLanguage: 'en' })).rejects.toMatchObject(
          { kind: 'transient' },
        );
      },
    );
  });

  it('still classifies by status when an error body is not JSON', async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(new Response('<html>busy</html>', { status: 429 }));
    const provider = createGoogleProvider({ apiKey: 'k', fetchImpl });
    await expect(provider.translate({ text: 'a', targetLanguage: 'en' })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
  });
});
