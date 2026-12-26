import { Events } from 'discord.js';
import type { WallEClient } from '../structures/Client.js';
import { logger } from '../utils/logger.js';
import { isGuildAllowed } from '../utils/whitelist.js';
import { handleCustomCommands } from './messageCreate.js';
import { measureBotStage } from '../utils/perfMetrics.js';

export default {
  name: Events.MessageUpdate,
  once: false,
  async execute(client: WallEClient, oldMessage: any, newMessage: any) {
    // Measurement ledger: edit-path latency recorded with outcome=edit on each
    // stage. measureBotStage uses try/finally, so early returns and errors are
    // recorded too; control flow and logging are unchanged.
    await measureBotStage('message.total', async () => {
      if (!newMessage.guild) return;
      // Partials.Message is on: edits of uncached messages arrive without author/member.
      if (newMessage.partial) {
        newMessage = await newMessage.fetch().catch(() => null);
        if (!newMessage) return;
      }
      if (newMessage.author?.bot) return;
      // Ignore if content hasn't changed (embed unfurls also fire messageUpdate)
      if (oldMessage.content === newMessage.content) return;

      const guild = newMessage.guild;

      // Whitelist check (Redis-cached, same policy as messageCreate)
      const allowed = await measureBotStage(
        'message.whitelist',
        () => isGuildAllowed(client, guild.id, newMessage.author?.id),
        'edit',
      );
      if (!allowed) return;

      try {
        if (
          await measureBotStage(
            'message.automod',
            () => client.automod.handleMessage(newMessage, { isEdit: true }),
            'edit',
          )
        )
          return;
      } catch (error) {
        logger.error(`Error in messageUpdate automod (guild ${newMessage.guildId} msg ${newMessage.id}):`, error);
      }

      if (!newMessage.channel?.isTextBased() || !('send' in newMessage.channel)) return;

      try {
        await measureBotStage(
          'message.commands',
          () => handleCustomCommands(client, newMessage, { onlyTriggerOnEdit: true }),
          'edit',
        );
      } catch (error) {
        logger.error('Error in messageUpdate custom command handler:', error);
      }
    }, 'edit');
  },
};
