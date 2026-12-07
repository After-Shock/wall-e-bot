import { Events } from 'discord.js';
import type { WallEClient } from '../structures/Client.js';
import { logger } from '../utils/logger.js';
import { isGuildAllowed } from '../utils/whitelist.js';
import { handleCustomCommands } from './messageCreate.js';

export default {
  name: Events.MessageUpdate,
  once: false,
  async execute(client: WallEClient, oldMessage: any, newMessage: any) {
    if (!newMessage.guild) return;
    // Partials.Message is on: edits of uncached messages arrive without author/member.
    if (newMessage.partial) {
      newMessage = await newMessage.fetch().catch(() => null);
      if (!newMessage) return;
    }
    if (newMessage.author?.bot) return;
    // Ignore if content hasn't changed (embed unfurls also fire messageUpdate)
    if (oldMessage.content === newMessage.content) return;

    // Whitelist check (Redis-cached, same policy as messageCreate)
    if (!(await isGuildAllowed(client, newMessage.guild.id, newMessage.author?.id))) return;

    try {
      if (await client.automod.handleMessage(newMessage, { isEdit: true })) return;
    } catch (error) {
      logger.error(`Error in messageUpdate automod (guild ${newMessage.guildId} msg ${newMessage.id}):`, error);
    }

    if (!newMessage.channel?.isTextBased() || !('send' in newMessage.channel)) return;

    try {
      await handleCustomCommands(client, newMessage, { onlyTriggerOnEdit: true });
    } catch (error) {
      logger.error('Error in messageUpdate custom command handler:', error);
    }
  },
};
