/**
 * Environment configuration. Parsed once at startup with Zod. Failing
 * fast at boot is preferable to surfacing missing-env errors during an
 * interaction.
 */
import { z } from 'zod';
import { SUPPORTED_LANG_CODES, isValidLang } from './languages.js';

const boolFromString = z.enum(['true', 'false']).transform((v) => v === 'true');

export const SNOWFLAKE_RE = /^\d{17,20}$/; // Discord IDs

// Unknown variables are ignored, so an older `.env` keeps working after a
// setting is removed here.
const envSchema = z.object({
  // Discord
  DISCORD_TOKEN: z.string().min(1, 'DISCORD_TOKEN is required'),
  DISCORD_CLIENT_ID: z.string().min(1, 'DISCORD_CLIENT_ID is required'),
  OWNER_DISCORD_ID: z
    .string()
    .trim()
    .regex(SNOWFLAKE_RE, 'must be a Discord user ID (17–20 digits)'),

  // Translation provider — Google Cloud Translation v2 (API key auth).
  // It is sent as an HTTP header. fetch refuses a value with a line break in
  // it, and the error it throws quotes the value.
  GOOGLE_TRANSLATE_API_KEY: z
    .string()
    .trim()
    .min(1, 'GOOGLE_TRANSLATE_API_KEY is required')
    .regex(/^[\x21-\x7e]*$/, 'must be printable ASCII without spaces or line breaks'),
  GOOGLE_MONTHLY_CHAR_LIMIT: z.coerce.number().int().positive().default(500_000),

  // Cache / behaviour. Defaults are post-transform booleans; Zod v4
  // applies them when the env var is unset.
  CACHE_STORE_SOURCE_TEXT: boolFromString.default(false),
  DEFAULT_TARGET_LANGUAGE: z
    .string()
    .default('en')
    .refine(isValidLang, {
      message: `must be one of: ${SUPPORTED_LANG_CODES.join(', ')}`,
    }),
  DATABASE_PATH: z.string().min(1).default('/data/bot.sqlite'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // Registration
  SKIP_COMMAND_REGISTRATION: boolFromString.default(false),
});

export type Config = z.infer<typeof envSchema>;

export const loadConfig = (): Config => {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  return result.data;
};
