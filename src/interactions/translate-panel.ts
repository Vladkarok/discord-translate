/**
 * The translation panel: the message with a translation and its controls, which
 * are the Source and Target menus, Swap, Save target and the Show/Hide toggle.
 * Every edit of that message after the translation is made here.
 *
 * Clicks overlap: a user can press Save while a translation is running, or
 * pick a third language before the second one is back. The rules that keep the
 * message, the session and the saved preference in agreement:
 *
 *   - A click changes the session at once, before anything is awaited. The
 *     session therefore always holds the user's latest choice (`current*`).
 *   - Each selection click gets a revision. When a newer one exists, the
 *     older click's outcome is dropped without a repaint or a message. An
 *     edit takes time, so this is checked again after it, before a message.
 *   - Every edit runs in the message's paint queue and is built from the
 *     session at that moment. `shown`, the pair whose translation is on
 *     screen, is only read or written inside a queued job; read outside, it
 *     could be out of date by the time the edit is sent.
 *   - Only a finished translation writes new content. Everything else repaints
 *     the components, so an error never replaces a good translation.
 *   - Discord can apply an edit whose answer is lost. After a failed edit of
 *     the content the screen is therefore in doubt (`shownInDoubt`), and every
 *     repaint also sends the text of `shown` until one of them succeeds. Save
 *     does only that, because the user may be looking at another language.
 *   - A failed click puts the selection back to `shown`.
 *   - The first edit has nothing to go back to. If it fails, the session ends
 *     and the router replaces the message with an error text.
 */
import {
  MessageFlags,
  type MessageComponentInteraction,
  type MessageContextMenuCommandInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Config } from '../config.js';
import type { OwnerPrefsRepository } from '../db/owner-prefs.js';
import type { UsersRepository } from '../db/users.js';
import { denialMessage, isOwner, resolveAccess } from '../access.js';
import { log } from '../logger.js';
import type { TranslateService, TranslateSuccess } from '../services/translate.js';
import { renderTranslation } from '../text/render.js';
import type { LanguagePair, SessionStore, TranslationSession } from '../sessions/store.js';
import { isValidLang, isValidSource, languageLabel } from '../languages.js';
import { buildPanel, parseCustomId } from './components.js';
import { createPaintQueue } from './paint-queue.js';

export interface PanelDeps {
  readonly config: Config;
  readonly users: UsersRepository;
  readonly ownerPrefs: OwnerPrefsRepository;
  readonly translateService: TranslateService;
  readonly sessions: SessionStore;
}

interface Click {
  readonly interaction: MessageComponentInteraction;
  readonly sessionId: string;
  readonly deps: PanelDeps;
}

const paints = createPaintQueue();

/** Shows the first translation of a message, with the panel collapsed. */
export const openPanel = async (
  interaction: MessageContextMenuCommandInteraction,
  originalText: string,
  target: string,
  outcome: TranslateSuccess,
  sessions: SessionStore,
): Promise<void> => {
  const pair: LanguagePair = { source: 'auto', target };
  const payload = renderTranslation(outcome);
  const { id, session } = sessions.create({
    userId: interaction.user.id,
    originalText,
    currentSource: pair.source,
    currentTarget: pair.target,
    selectionRev: 0,
    shown: pair,
    shownPayload: payload,
    shownInDoubt: false,
    detectedSource: outcome.sourceLanguage,
    savedTarget: null,
    panelExpanded: false,
  });

  // Queued, because Discord can show the panel before it answers: a click on it
  // then waits until this edit is known to have worked.
  await paints.run(id, async () => {
    try {
      await interaction.editReply({
        content: payload.content,
        embeds: payload.embeds ?? [],
        components: panelFor(id, session),
      });
    } catch (err: unknown) {
      // Without a session, no click can paint over the router's error text.
      sessions.delete(id);
      throw err;
    }
  });
};

export const handleTranslatePanel = async (
  interaction: MessageComponentInteraction,
  deps: PanelDeps,
): Promise<void> => {
  const parsed = parseCustomId(interaction.customId);
  if (!parsed) return; // not ours
  const { action, sessionId } = parsed;

  const session = deps.sessions.get(sessionId);
  if (!session) {
    await refuse(
      interaction,
      'This translation session has expired. Right-click the message and run **Translate** again.',
    );
    return;
  }

  if (interaction.user.id !== session.userId) {
    log('warn', 'panel.foreign_user', {
      sessionUserId: session.userId,
      clickedBy: interaction.user.id,
    });
    await refuse(interaction, 'These controls belong to someone else.');
    return;
  }

  // Access can be revoked while a panel is open.
  const access = resolveAccess(interaction.user.id, interaction.context, deps.users, deps.config);
  if (!access.allowed) {
    log('warn', 'panel.denied', {
      userId: interaction.user.id,
      context: interaction.context,
      reason: access.reason,
    });
    await refuse(interaction, denialMessage(access.reason));
    return;
  }

  const click: Click = { interaction, sessionId, deps };
  switch (action) {
    case 'src': {
      const source = (interaction as StringSelectMenuInteraction).values[0];
      if (!source || !isValidSource(source)) break;
      await handleSelection(click, session, { source, target: session.currentTarget });
      return;
    }
    case 'tgt': {
      const target = (interaction as StringSelectMenuInteraction).values[0];
      if (!target || !isValidLang(target)) break;
      await handleSelection(click, session, { source: session.currentSource, target });
      return;
    }
    case 'sw': {
      const source = swappableSource(session);
      if (source === null) break; // the button is disabled; this client is behind
      await handleSelection(click, session, { source: session.currentTarget, target: source });
      return;
    }
    case 'sv':
      if (session.shownInDoubt) {
        // The user may be looking at another language than the session holds.
        await interaction.deferUpdate();
        await paints.run(sessionId, () => repaint(click));
        await notify(
          interaction,
          'This panel was out of date, so nothing was saved. Check the language and press **Save target** again.',
        );
        return;
      }
      saveTarget(click, session);
      break;
    case 'show':
    case 'hide':
      deps.sessions.update(sessionId, { panelExpanded: action === 'show' });
      break;
  }

  // Nothing to translate: extend the session and show its current state.
  deps.sessions.update(sessionId, {});
  await interaction.deferUpdate();
  await paints.run(sessionId, () => repaint(click));
};

const saveTarget = ({ interaction, sessionId, deps }: Click, session: TranslationSession): void => {
  const target = session.currentTarget;
  if (isOwner(interaction.user.id, deps.config)) {
    deps.ownerPrefs.setTargetLanguage(target);
  } else {
    deps.users.setTargetLanguage(interaction.user.id, target);
  }
  deps.sessions.update(sessionId, { savedTarget: target });
  log('info', 'panel.saved_target', { userId: interaction.user.id, target });
};

/** Selects `next` and brings the message to it. */
const handleSelection = async (
  click: Click,
  session: TranslationSession,
  next: LanguagePair,
): Promise<void> => {
  const { interaction, sessionId, deps } = click;
  const rev = session.selectionRev + 1;
  deps.sessions.update(sessionId, {
    currentSource: next.source,
    currentTarget: next.target,
    selectionRev: rev,
  });
  // False once a newer selection exists or the session is gone.
  const isLatest = (): boolean => deps.sessions.get(sessionId)?.selectionRev === rev;

  try {
    await interaction.deferUpdate();

    if (next.source === next.target) {
      await paints.run(sessionId, async () => {
        if (isLatest()) await repaint(click);
      });
      if (isLatest()) {
        await notify(
          interaction,
          `Source and target are both ${languageLabel(next.target)}. Pick a different one.`,
        );
      }
      return;
    }

    const needsTranslation = await paints.run(sessionId, async () => {
      if (!isLatest()) return false;
      if (!isShown(deps.sessions.get(sessionId), next)) return true;
      await repaint(click);
      return false;
    });
    if (!needsTranslation) return;

    const outcome = await deps.translateService({
      text: session.originalText,
      sourceLanguage: next.source,
      targetLanguage: next.target,
    });

    if (!outcome.ok) {
      log('warn', 'panel.translate_failed', { kind: outcome.kind });
      await rollBack(click, isLatest);
      if (isLatest()) await notify(interaction, outcome.message);
      return;
    }

    await paints.run(sessionId, async () => {
      if (isLatest()) await paintTranslation(click, next, outcome);
    });
  } catch (err: unknown) {
    await rollBack(click, isLatest);
    if (isLatest()) throw err; // the router reports it
    log('warn', 'panel.superseded_click_failed', { err: errorText(err) });
  }
};

/** Queued jobs only: writes the translation, then records it as shown. */
const paintTranslation = async (
  { interaction, sessionId, deps }: Click,
  pair: LanguagePair,
  outcome: TranslateSuccess,
): Promise<void> => {
  const session = deps.sessions.get(sessionId);
  if (!session) return;
  const detectedSource = outcome.detected ? outcome.sourceLanguage : session.detectedSource;
  const payload = renderTranslation(outcome);
  try {
    await interaction.editReply({
      content: payload.content,
      embeds: payload.embeds ?? [],
      components: panelFor(sessionId, { ...session, detectedSource }),
    });
  } catch (err: unknown) {
    // Discord may have applied it and only the answer was lost.
    deps.sessions.update(sessionId, { shownInDoubt: true });
    throw err;
  }
  // A newer click may have arrived meanwhile; this is on screen regardless.
  deps.sessions.update(sessionId, {
    shown: pair,
    shownPayload: payload,
    shownInDoubt: false,
    detectedSource,
  });
};

/**
 * Queued jobs only: brings the controls in line with the session, and the text
 * too when it is in doubt.
 */
const repaint = async ({ interaction, sessionId, deps }: Click): Promise<void> => {
  const session = deps.sessions.get(sessionId);
  if (!session) return;
  const components = panelFor(sessionId, session);
  if (!session.shownInDoubt) {
    await interaction.editReply({ components });
    return;
  }
  const { content, embeds = [] } = session.shownPayload;
  await interaction.editReply({ content, embeds, components });
  deps.sessions.update(sessionId, { shownInDoubt: false });
};

/**
 * Puts the selection back to what is on screen. Does nothing when the click no
 * longer matters. A failed repaint is only logged: the caller has the original
 * failure to report, and the next click repaints.
 */
const rollBack = (click: Click, isLatest: () => boolean): Promise<void> =>
  paints.run(click.sessionId, async () => {
    const shown = click.deps.sessions.get(click.sessionId)?.shown;
    if (!shown || !isLatest()) return;
    click.deps.sessions.update(click.sessionId, {
      currentSource: shown.source,
      currentTarget: shown.target,
    });
    try {
      await repaint(click);
    } catch (err: unknown) {
      log('warn', 'panel.repaint_failed', { err: errorText(err) });
    }
  });

/** Private answer to a click that is not acted on. */
const refuse = async (interaction: MessageComponentInteraction, content: string): Promise<void> => {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral });
};

/** Private message next to the translation, once the click is acknowledged. */
const notify = async (interaction: MessageComponentInteraction, content: string): Promise<void> => {
  try {
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
  } catch (err: unknown) {
    log('warn', 'panel.notify_failed', { err: errorText(err) });
  }
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isShown = (session: TranslationSession | undefined, pair: LanguagePair): boolean =>
  session !== undefined &&
  session.shown.source === pair.source &&
  session.shown.target === pair.target;

/** The language Swap would translate into, or null when it cannot. */
const swappableSource = (session: TranslationSession): string | null => {
  const source = session.currentSource === 'auto' ? session.detectedSource : session.currentSource;
  return source !== null && isValidLang(source) && source !== session.currentTarget ? source : null;
};

const panelFor = (sessionId: string, session: TranslationSession): ReturnType<typeof buildPanel> =>
  buildPanel({
    sessionId,
    currentSource: session.currentSource,
    currentTarget: session.currentTarget,
    canSwap: swappableSource(session) !== null,
    targetSaved: session.savedTarget === session.currentTarget,
    expanded: session.panelExpanded,
  });
