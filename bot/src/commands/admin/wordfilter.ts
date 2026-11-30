import { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, type AutocompleteInteraction } from 'discord.js';
import { COLORS, type GuildConfig } from '@wall-e/shared';
import type { Command } from '../../structures/Command.js';
import type { WallEClient } from '../../structures/Client.js';
import { successEmbed, errorEmbed } from '../../utils/embeds.js';

// Same limits the dashboard API enforces.
const MAX_WORDS = 1000;
const MAX_WORD_LENGTH = 100;

/** Split a pasted list on commas/newlines, trim, drop empties and case-insensitive dupes. */
export function parseWords(input: string): string[] {
  const seen = new Set<string>();
  return input.split(/[,\n]/).map(w => w.trim()).filter(w => {
    const key = w.toLowerCase();
    if (!w || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Read-modify-write the word list under a row lock so a concurrent dashboard save
 * can't be lost. `edit` returns the new list. Returns null when the guild has no config row.
 */
async function editWords(
  client: WallEClient,
  guildId: string,
  edit: (words: string[]) => string[],
): Promise<{ before: string[]; after: string[]; enabled: boolean } | null> {
  const conn = await client.db.pool.connect();
  try {
    await conn.query('BEGIN');
    const res = await conn.query('SELECT config FROM guild_configs WHERE guild_id = $1 FOR UPDATE', [guildId]);
    const config = res.rows[0]?.config as GuildConfig | undefined;
    if (!config) {
      await conn.query('ROLLBACK');
      return null;
    }
    config.automod ??= {} as GuildConfig['automod'];
    config.automod.wordFilter ??= { enabled: false, words: [], action: 'delete' };
    const before = config.automod.wordFilter.words ?? [];
    const after = edit(before);
    config.automod.wordFilter.words = after;
    await conn.query(
      'UPDATE guild_configs SET config = $2, updated_at = NOW() WHERE guild_id = $1',
      [guildId, JSON.stringify(config)],
    );
    await conn.query('COMMIT');
    await client.cache.invalidateGuildConfig(guildId);
    return { before, after, enabled: config.automod.wordFilter.enabled };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

const quote = (words: string[]) => words.map(w => `\`${w.replace(/`/g, "'")}\``).join(', ');
const NO_CONFIG = 'This server has no configuration yet. Open the dashboard once to create it.';
const DISABLED_NOTE = '\n\n⚠️ The word filter is currently **off**. Turn it on in the dashboard (Word Filters).';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('wordfilter')
    .setDescription('Manage the AutoMod blocked word list')
    .addSubcommand(sub =>
      sub.setName('add')
        .setDescription('Block one or more words (comma-separated)')
        .addStringOption(opt =>
          opt.setName('words')
            .setDescription('Word or comma-separated list, e.g. word1, word2')
            .setRequired(true)
            .setMaxLength(4000)))
    .addSubcommand(sub =>
      sub.setName('remove')
        .setDescription('Unblock a word')
        .addStringOption(opt =>
          opt.setName('word')
            .setDescription('Word to remove')
            .setRequired(true)
            .setAutocomplete(true)))
    .addSubcommand(sub =>
      sub.setName('list')
        .setDescription('Show the blocked word list (only visible to you)'))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  permissions: [PermissionFlagsBits.ManageGuild],
  guildOnly: true,

  async execute(client, interaction) {
    const guildId = interaction.guildId!;
    const sub = interaction.options.getSubcommand();

    if (sub === 'list') {
      const words = (await client.db.getGuildConfig(guildId))?.automod?.wordFilter?.words ?? [];
      let body = words.length ? quote(words) : 'No blocked words.';
      if (body.length > 4000) body = `${body.slice(0, 3900)}…\n\nList truncated. See the dashboard for all ${words.length} words.`;
      await interaction.reply({
        embeds: [new EmbedBuilder().setColor(COLORS.PRIMARY).setTitle(`🚫 Blocked words (${words.length})`).setDescription(body)],
        ephemeral: true,
      });
      return;
    }

    if (sub === 'add') {
      const entries = parseWords(interaction.options.getString('words', true));
      const tooLong = entries.find(w => w.length > MAX_WORD_LENGTH);
      if (!entries.length || tooLong) {
        await interaction.reply({
          embeds: [errorEmbed('Invalid input', tooLong
            ? `Each word must be ${MAX_WORD_LENGTH} characters or less.`
            : 'Give at least one word.')],
          ephemeral: true,
        });
        return;
      }

      let overLimit = false;
      const result = await editWords(client, guildId, words => {
        const have = new Set(words.map(w => w.toLowerCase()));
        const next = [...words, ...entries.filter(w => !have.has(w.toLowerCase()))];
        overLimit = next.length > MAX_WORDS;
        return overLimit ? words : next;
      });
      if (!result) {
        await interaction.reply({ embeds: [errorEmbed('Not set up', NO_CONFIG)], ephemeral: true });
        return;
      }
      if (overLimit) {
        await interaction.reply({ embeds: [errorEmbed('Too many words', `The list can hold at most ${MAX_WORDS} words.`)], ephemeral: true });
        return;
      }

      const added = result.after.slice(result.before.length);
      const skipped = entries.length - added.length;
      const msg = (added.length ? `Added ${added.length}: ${quote(added)}` : 'Nothing new to add.')
        + (skipped ? `\n${skipped} already on the list.` : '')
        + (result.enabled ? '' : DISABLED_NOTE);
      await interaction.reply({ embeds: [successEmbed('Word filter updated', msg.slice(0, 4000))], ephemeral: true });
      return;
    }

    // remove
    const target = interaction.options.getString('word', true).trim().toLowerCase();
    const result = await editWords(client, guildId, words => words.filter(w => w.toLowerCase() !== target));
    if (!result) {
      await interaction.reply({ embeds: [errorEmbed('Not set up', NO_CONFIG)], ephemeral: true });
      return;
    }
    if (result.after.length === result.before.length) {
      await interaction.reply({ embeds: [errorEmbed('Not found', `${quote([target])} isn't on the list.`)], ephemeral: true });
      return;
    }
    await interaction.reply({ embeds: [successEmbed('Word filter updated', `Removed ${quote([target])}.`)], ephemeral: true });
  },

  async autocomplete(client, interaction) {
    // The list contains slurs: only suggest to members who could manage it,
    // even if the server overrides the command's default permissions.
    if (!interaction.guildId || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.respond([]);
      return;
    }
    const typed = interaction.options.getFocused().toLowerCase();
    const words = (await client.db.getGuildConfig(interaction.guildId))?.automod?.wordFilter?.words ?? [];
    await interaction.respond(
      words.filter(w => w.toLowerCase().includes(typed)).slice(0, 25).map(w => ({ name: w, value: w })),
    );
  },
};

export default command;
