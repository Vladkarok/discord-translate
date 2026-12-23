import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';

const OWNER = '100000000000000001';

beforeEach(() => {
  vi.stubEnv('DISCORD_TOKEN', 'token');
  vi.stubEnv('DISCORD_CLIENT_ID', 'client');
  vi.stubEnv('GOOGLE_TRANSLATE_API_KEY', 'key');
  vi.stubEnv('OWNER_DISCORD_ID', OWNER);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('OWNER_DISCORD_ID', () => {
  it('is trimmed, so a stray space cannot lock the owner out', () => {
    vi.stubEnv('OWNER_DISCORD_ID', ` ${OWNER}\t`);
    expect(loadConfig().OWNER_DISCORD_ID).toBe(OWNER);
  });

  it.each(['', 'someone', `<@${OWNER}>`, '1234567890123456', '123456789012345678901'])(
    'refuses %j at startup',
    (value) => {
      vi.stubEnv('OWNER_DISCORD_ID', value);
      expect(() => loadConfig()).toThrow(/OWNER_DISCORD_ID: must be a Discord user ID/);
    },
  );
});

describe('GOOGLE_TRANSLATE_API_KEY', () => {
  it('is trimmed, as fetch would do with the header', () => {
    vi.stubEnv('GOOGLE_TRANSLATE_API_KEY', ' AIza-synthetic_KEY\r\n');
    expect(loadConfig().GOOGLE_TRANSLATE_API_KEY).toBe('AIza-synthetic_KEY');
  });

  it.each(['MARK\nER', 'MARK\rER', 'MARK ER', 'MARK\u0416ER'])(
    'refuses %j at startup without repeating it',
    (value) => {
      vi.stubEnv('GOOGLE_TRANSLATE_API_KEY', value);
      expect(() => loadConfig()).toThrow(
        /^Invalid environment: GOOGLE_TRANSLATE_API_KEY: must be printable ASCII without spaces or line breaks$/,
      );
    },
  );
});

describe('unknown variables', () => {
  it('ignores removed settings that an existing .env still carries', () => {
    const expected = loadConfig();
    // Values the old schema would have refused.
    vi.stubEnv('ALLOW_PAID_OVERFLOW', 'maybe');
    vi.stubEnv('DISCORD_PUBLIC_KEY', '');
    vi.stubEnv('DEEPL_API_KEY', '');
    vi.stubEnv('DEEPL_API_URL', 'not a url');
    vi.stubEnv('DEEPL_MONTHLY_CHAR_LIMIT', '-1');
    expect(loadConfig()).toEqual(expected);
  });
});
