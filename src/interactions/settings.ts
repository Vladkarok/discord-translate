/**
 * `/settings show` — owner-only. The fallback language applies when the user
 * has not saved a target and Discord's locale is not a supported language.
 */
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { isOwner } from '../access.js';
import type { Config } from '../config.js';
import type { OwnerPrefsRepository } from '../db/owner-prefs.js';
import type { UsersRepository } from '../db/users.js';
import { log } from '../logger.js';

export const handleSettingsShow = async (
  interaction: ChatInputCommandInteraction,
  config: Config,
  users: UsersRepository,
  ownerPrefs: OwnerPrefsRepository,
): Promise<void> => {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (!isOwner(interaction.user.id, config)) {
    log('warn', 'settings.denied', { userId: interaction.user.id });
    await interaction.editReply({ content: 'This command is owner-only.' });
    return;
  }

  await interaction.editReply({
    content: [
      '**Settings**',
      `- your saved target language: \`${ownerPrefs.get().target_language ?? 'not set'}\``,
      `- fallback target language: \`${config.DEFAULT_TARGET_LANGUAGE}\``,
      `- Google monthly limit: \`${config.GOOGLE_MONTHLY_CHAR_LIMIT.toLocaleString('en-US')}\` chars`,
      `- cache stores source text: \`${String(config.CACHE_STORE_SOURCE_TEXT)}\``,
      `- friends allowlisted: \`${String(users.count())}\``,
    ].join('\n'),
  });
};
