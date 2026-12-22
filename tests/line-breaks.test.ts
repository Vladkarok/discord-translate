import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createTranslationCacheRepository, sha256Hex } from '../src/db/cache.js';
import { runMigrations } from '../src/db/migrate.js';
import { fromHtmlPayload, protect, rehydrate, toHtmlPayload } from '../src/text/placeholders.js';

/**
 * Ways Google might treat the HTML it is sent. All keep `<br>`; none is known
 * to keep a bare newline, which HTML reads as a space.
 */
const GOOGLE: Record<string, (html: string) => string> = {
  echo: (html) => html,
  'collapses whitespace': (html) => html.replace(/\s+/g, ' '),
  'adds a newline after <br>': (html) => html.replace(/<br>/g, '<br>\n'),
  'puts spaces around <br/>': (html) => html.replace(/<br>/g, ' <br/> '),
};

const MESSAGES: Record<string, string> = {
  'three lines': 'one\ntwo\nthree',
  'Windows line ends': 'one\r\ntwo\r\nthree',
  'blank lines': 'one\n\ntwo\n\n\nthree',
  'a list with nesting': 'list:\n- a\n  - b\n    - c\n- d',
  'protected spans at line ends': 'see <@1>\n`x`\nhttps://a.example\n<:e:2> end',
  'a code block': 'run\n```\na\n  b\n```\ndone',
  'a literal <br> tag': 'use <br> here\nor <br/> & there',
};

const translate = (google: (html: string) => string, text: string): string => {
  const { masked, originals } = protect(text);
  return rehydrate(fromHtmlPayload(google(toHtmlPayload(masked))), originals);
};

const lines = (text: string): string[] => text.split(/\r?\n/);
const trimmed = (text: string): string[] => lines(text).map((l) => l.trim());

describe.each(Object.entries(GOOGLE))('line breaks when Google %s', (name, google) => {
  it.each(Object.entries(MESSAGES))('keeps %s', (_name, text) => {
    const result = translate(google, text);
    expect(trimmed(result)).toEqual(trimmed(text));
    // Only a provider that rewrites spaces may cost indentation.
    if (name === 'echo' || name.startsWith('adds')) expect(lines(result)).toEqual(lines(text));
  });
});

describe('line breaks on the wire', () => {
  it('sends <br>, never a bare newline', () => {
    expect(toHtmlPayload('a\nb\r\nc ⟦0⟧\n')).toBe(
      'a<br>b<br>c <span translate="no">⟦0⟧</span><br>',
    );
  });

  it('does not reuse entries cached before line breaks were kept', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const key = createTranslationCacheRepository(db).computeKey({
      provider: 'google',
      sourceLanguage: 'auto',
      targetLanguage: 'en',
      maskedText: 'one\ntwo',
    });
    db.close();
    expect(key).toBe(sha256Hex('v2|google|auto|en|one\ntwo'));
    expect(key).not.toBe(sha256Hex('google|auto|en|one\ntwo'));
  });
});
