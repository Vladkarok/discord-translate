import { describe, expect, it } from 'vitest';
import { renderTranslation } from '../src/text/render.js';
import type { TranslateSuccess } from '../src/services/translate.js';

const success = (overrides: Partial<TranslateSuccess> = {}): TranslateSuccess => ({
  ok: true,
  provider: 'google',
  sourceLanguage: 'fr',
  targetLanguage: 'en',
  detected: true,
  originalText: 'bonjour',
  translatedText: 'hello',
  alreadyInTarget: false,
  billedCharacters: 7,
  fromCache: false,
  ...overrides,
});

describe('renderTranslation — short path', () => {
  it('renders content-only with header, original, and translation', () => {
    const payload = renderTranslation(success());
    expect(payload.embeds).toBeUndefined();
    expect(payload.content).toContain('**FR → EN**');
    expect(payload.content).toContain('(detected)');
    expect(payload.content).toContain('Original:\nbonjour');
    expect(payload.content).toContain('Translation:\nhello');
    expect(payload.content.length).toBeLessThanOrEqual(2000);
  });

  it('marks cached results', () => {
    const payload = renderTranslation(success({ fromCache: true }));
    expect(payload.content).toContain('_cached_');
  });

  it('shows ? for unknown source language', () => {
    const payload = renderTranslation(success({ sourceLanguage: null }));
    expect(payload.content).toContain('**? → EN**');
  });

  it('clips a long original echo to stay under the 2000-char content cap', () => {
    const payload = renderTranslation(
      success({ originalText: 'x'.repeat(5000), translatedText: 'y'.repeat(1400) }),
    );
    expect(payload.embeds).toBeUndefined();
    expect(payload.content.length).toBeLessThanOrEqual(2000);
    expect(payload.content).toContain('y'.repeat(1400));
  });
});

describe('renderTranslation — already in the target language', () => {
  it('says so in one line, however long the text is', () => {
    const text = 'z'.repeat(3000);
    const payload = renderTranslation(
      success({
        alreadyInTarget: true,
        targetLanguage: 'uk',
        originalText: text,
        translatedText: text,
      }),
    );
    expect(payload).toEqual({
      content:
        'This message seems to be in Ukrainian already. If that is wrong, choose its language in the panel below.',
    });
  });
});

describe('renderTranslation — embed promotion', () => {
  it('moves translations above 1500 chars into an embed', () => {
    const payload = renderTranslation(success({ translatedText: 'z'.repeat(1501) }));
    expect(payload.embeds).toBeDefined();
    expect(payload.embeds).toHaveLength(2); // translation + original echo
    expect(payload.embeds![0]!.data.description).toBe('z'.repeat(1501));
  });

  it('truncates at the 4096 embed description cap and says so', () => {
    const payload = renderTranslation(success({ translatedText: 'z'.repeat(5000) }));
    const description = payload.embeds![0]!.data.description!;
    expect(description.length).toBe(4096);
    expect(description.endsWith('…')).toBe(true);
    expect(payload.content).toContain('Translation truncated');
  });

  it('clips the original echo to keep titles and descriptions within 6000 chars', () => {
    const payload = renderTranslation(
      success({ translatedText: 'z'.repeat(5000), originalText: 'o'.repeat(3000) }),
    );
    expect(payload.embeds).toHaveLength(2);
    const total = payload.embeds!.reduce(
      (sum, { data }) => sum + (data.title?.length ?? 0) + (data.description?.length ?? 0),
      0,
    );
    expect(total).toBeLessThanOrEqual(6000);
  });

  it('keeps content header within 2000 chars', () => {
    const payload = renderTranslation(success({ translatedText: 'z'.repeat(5000) }));
    expect(payload.content.length).toBeLessThanOrEqual(2000);
  });
});

describe('renderTranslation — clipped originals', () => {
  const fences = (s: string): number => s.match(/```/g)?.length ?? 0;
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const originalOf = (content: string): string =>
    content.slice(content.indexOf('Original:\n'), content.indexOf('\nTranslation:'));

  it('closes a code block cut in half, so the translation stays outside it', () => {
    const { content } = renderTranslation(
      success({
        originalText: 'look:\n```js\n' + 'a();\n'.repeat(500) + '```',
        translatedText: 'y'.repeat(1000),
      }),
    );
    expect(fences(originalOf(content))).toBe(2);
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content.endsWith('y'.repeat(1000))).toBe(true);
  });

  it('closes a code block the author never closed', () => {
    const { content } = renderTranslation(success({ originalText: 'look:\n```js\na();' }));
    expect(content).toContain('Original:\nlook:\n```js\na();\n```\n\nTranslation:\nhello');
  });

  it('leaves balanced code blocks alone', () => {
    const { content } = renderTranslation(success({ originalText: '```\na\n``` b' }));
    expect(content).toContain('Original:\n```\na\n``` b\n\nTranslation:');
  });

  it('never exceeds a limit, splits an emoji or leaves a block open, wherever the cut falls', () => {
    for (let pad = 0; pad < 60; pad++) {
      const originalText = 'x'.repeat(pad) + '```\n😀😀\n``` 😀'.repeat(600);
      const short = renderTranslation(success({ originalText, translatedText: 'y'.repeat(1400) }));
      expect(short.content.length).toBeLessThanOrEqual(2000);
      expect(fences(originalOf(short.content)) % 2).toBe(0);
      expect(short.content).not.toMatch(LONE_SURROGATE);
      expect(short.content.endsWith('y'.repeat(1400))).toBe(true);

      const translatedText = 'x'.repeat(pad) + '😀'.repeat(1000 + pad * 40);
      const long = renderTranslation(success({ originalText, translatedText }));
      const [translation, original] = long.embeds!.map((e) => e.data.description!);
      expect(translation!.length).toBeLessThanOrEqual(4096);
      expect(translation).not.toMatch(LONE_SURROGATE);
      expect(original!.length + translation!.length).toBeLessThanOrEqual(6000);
      expect(original).not.toMatch(LONE_SURROGATE);
      expect(fences(original!) % 2).toBe(0);
    }
  });
});
