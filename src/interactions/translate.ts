/**
 * Translate message-context handler.
 *
 *   - Resolves the initial target language from the user's saved
 *     preference (owner_prefs for owner, users.target_language for
 *     friends), then Discord locale, then config default.
 *   - After a successful translation, creates a session and attaches
 *     the interactive panel (Source / Target / Swap / Save).
 */
import { MessageFlags, type MessageContextMenuCommandInteraction } from 'discord.js';
import { denialMessage, isOwner, resolveAccess } from '../access.js';
import { isValidLang } from '../languages.js';
import type { Config } from '../config.js';
import type { OwnerPrefsRepository } from '../db/owner-prefs.js';
import type { UsersRepository } from '../db/users.js';
import { log } from '../logger.js';
import type { TranslateService } from '../services/translate.js';
import { renderTranslation } from '../text/render.js';
import type { SessionStore } from '../sessions/store.js';
import { paints, panelFor } from './translate-panel.js';

const LOCALE_TO_ISO: Readonly<Record<string, string>> = {
  'en-US': 'en',
  'en-GB': 'en',
  fr: 'fr',
  uk: 'uk',
  ru: 'ru',
};

export interface TranslateHandlerDeps {
  readonly config: Config;
  readonly users: UsersRepository;
  readonly ownerPrefs: OwnerPrefsRepository;
  readonly translateService: TranslateService;
  readonly sessions: SessionStore;
}

const resolveInitialTarget = (
  interaction: MessageContextMenuCommandInteraction,
  deps: TranslateHandlerDeps,
): string => {
  // 1. Saved user preference. Guarded by isValidLang so a stale DB value
  //    (language later dropped from SUPPORTED_LANGS) falls through to
  //    locale/config instead of failing every translation.
  const saved = isOwner(interaction.user.id, deps.config)
    ? deps.ownerPrefs.get().target_language
    : deps.users.getFriend(interaction.user.id)?.target_language;
  if (saved && isValidLang(saved)) return saved;
  // 2. Discord locale
  const locale = interaction.locale;
  if (locale in LOCALE_TO_ISO) {
    return LOCALE_TO_ISO[locale]!;
  }
  // 3. Config default
  return deps.config.DEFAULT_TARGET_LANGUAGE;
};

export const handleTranslate = async (
  interaction: MessageContextMenuCommandInteraction,
  deps: TranslateHandlerDeps,
): Promise<void> => {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const access = resolveAccess(interaction.user.id, interaction.context, deps.users, deps.config);
  if (!access.allowed) {
    log('warn', 'translate.denied', {
      userId: interaction.user.id,
      context: interaction.context,
      reason: access.reason,
    });
    await interaction.editReply({ content: denialMessage(access.reason) });
    return;
  }

  const target = interaction.targetMessage;
  // A forwarded message carries its text in a snapshot, not in `content`.
  const text = target.content || target.messageSnapshots.first()?.content || '';
  const targetLang = resolveInitialTarget(interaction, deps);

  log('info', 'translate.invoked', {
    userId: interaction.user.id,
    role: access.role,
    targetMessageId: target.id,
    charCount: text.length,
    targetLang,
    context: interaction.context,
  });

  const outcome = await deps.translateService({
    text,
    sourceLanguage: 'auto',
    targetLanguage: targetLang,
  });

  if (!outcome.ok) {
    log('warn', 'translate.failed', { kind: outcome.kind });
    await interaction.editReply({ content: outcome.message });
    return;
  }

  const payload = renderTranslation(outcome);
  const { id: sessionId, session } = deps.sessions.create({
    userId: interaction.user.id,
    originalText: text,
    currentSource: 'auto',
    currentTarget: targetLang,
    selectionRev: 0,
    shown: { source: 'auto', target: targetLang },
    shownPayload: payload,
    shownInDoubt: false,
    detectedSource: outcome.sourceLanguage,
    savedTarget: null,
    panelExpanded: false, // the user opens it via the ⚙ toggle
  });

  // Queued, because Discord can show the panel before it answers: a click on it
  // then waits until this edit is known to have worked.
  await paints.run(sessionId, async () => {
    try {
      await interaction.editReply({
        content: payload.content,
        embeds: payload.embeds ?? [],
        components: panelFor(sessionId, session),
      });
    } catch (err: unknown) {
      // The router replaces the message with an error text. Without a session,
      // no click can paint over that.
      deps.sessions.delete(sessionId);
      throw err;
    }
  });
};
