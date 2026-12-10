import { Events, MessageReaction, User, PartialMessageReaction, PartialUser } from 'discord.js';
import type { WallEClient } from '../structures/Client.js';
import { logger } from '../utils/logger.js';
import { CUSTOM_COMMAND_MENTIONS, sendLong } from '../utils/sendLong.js';
import { parseCembed } from '../utils/parseCembed.js';
import { isGuildAllowed } from '../utils/whitelist.js';

export default {
  name: Events.MessageReactionAdd,
  once: false,
  async execute(
    client: WallEClient,
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ) {
    if (user.bot) return;
    if (!reaction.message.guild) return;

    // No fetch of partial reactions/messages: only the message/channel/guild IDs
    // and the emoji are read, and a partial carries all of them. Fetching cost a
    // REST call for every reaction on an uncached message, command or not.

    await handleReactionCommand(client, reaction as MessageReaction, user as User, 'add');
  },
};

async function handleReactionCommand(
  client: WallEClient,
  reaction: MessageReaction,
  user: User,
  type: 'add' | 'remove',
) {
  const guild = reaction.message.guild!;

  // Whitelist check (Redis-cached)
  if (!(await isGuildAllowed(client, guild.id))) return;

  const emojiIdentifier = reaction.emoji.id ?? reaction.emoji.name ?? '';

  const result = await client.db.pool.query(
    `SELECT id, responses, embed_response, cembed_response, embed_color, reaction_type
     FROM custom_commands
     WHERE guild_id = $1
       AND enabled = TRUE
       AND trigger_type = 'reaction'
       AND reaction_message_id = $2
       AND (reaction_emoji = $3 OR reaction_emoji IS NULL)
       AND (reaction_type = $4 OR reaction_type = 'both')`,
    [guild.id, reaction.message.id, emojiIdentifier, type],
  );

  for (const cmd of result.rows) {
    try {
      const channel = reaction.message.channel;
      if (!channel.isTextBased() || !('send' in channel)) continue;

      const responses = cmd.responses as string[];
      if (!Array.isArray(responses) || responses.length === 0) continue;
      const raw = responses[Math.floor(Math.random() * responses.length)];

      const member = await guild.members.fetch(user.id).catch(() => null);
      // Embed responses are YAGPDB-style templates that parseCembed reads; Handlebars
      // can't parse them and only logged a warning before falling back to the raw text.
      const rendered = cmd.cembed_response ? raw : client.template.render(raw, {
        user: `<@${user.id}>`,
        username: member?.displayName ?? user.username,
        userId: user.id,
        server: guild.name,
        memberCount: guild.memberCount,
        channel: 'name' in channel ? `#${(channel as { name: string }).name}` : '',
        channelId: channel.id,
        args: [],
      });

      if (cmd.cembed_response) {
        const embedData = parseCembed(rendered);
        if (!embedData) {
          await (channel as import('discord.js').TextChannel).send('⚠️ Failed to parse embed.');
        } else {
          const { EmbedBuilder } = await import('discord.js');
          const embed = new EmbedBuilder();
          if (embedData.title) embed.setTitle(embedData.title);
          if (embedData.description) embed.setDescription(embedData.description);
          if (embedData.color !== undefined) embed.setColor(embedData.color);
          if (embedData.url) embed.setURL(embedData.url);
          if (embedData.author?.name) embed.setAuthor({ name: embedData.author.name, iconURL: embedData.author.icon_url, url: embedData.author.url });
          if (embedData.footer?.text) embed.setFooter({ text: embedData.footer.text, iconURL: embedData.footer.icon_url });
          if (embedData.thumbnail) embed.setThumbnail(embedData.thumbnail);
          if (embedData.image) embed.setImage(embedData.image);
          if (embedData.fields?.length) embed.addFields(embedData.fields.map(f => ({ name: f.name, value: f.value, inline: f.inline ?? false })));
          await (channel as import('discord.js').TextChannel).send({ embeds: [embed] });
        }
      } else if (cmd.embed_response) {
        const { EmbedBuilder } = await import('discord.js');
        const embed = new EmbedBuilder()
          .setDescription(rendered)
          .setColor((cmd.embed_color ?? '#5865F2') as `#${string}`);
        await (channel as import('discord.js').TextChannel).send({ embeds: [embed] });
      } else {
        await sendLong(channel as import('discord.js').TextChannel, rendered, CUSTOM_COMMAND_MENTIONS);
      }

      client.db.pool.query(
        'UPDATE custom_commands SET uses = uses + 1 WHERE id = $1',
        [cmd.id],
      ).catch(() => {});
    } catch (error) {
      logger.error('Error firing reaction command:', error);
    }
  }
}
