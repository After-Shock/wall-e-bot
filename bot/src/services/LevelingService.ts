import { Message, GuildMember, EmbedBuilder, TextChannel } from 'discord.js';
import type { WallEClient } from '../structures/Client.js';
import { COLORS, XP_PER_MESSAGE, XP_COOLDOWN, randomInt, calculateXpForNextLevel } from '@wall-e/shared';
import { logger } from '../utils/logger.js';
import { measureBotStage } from '../utils/perfMetrics.js';

export class LevelingService {
  constructor(private client: WallEClient) {}

  async handleMessage(message: Message): Promise<void> {
    if (!message.guild || message.author.bot) return;

    // Measurement ledger: leveling stage latency. Measurement-only — control
    // flow, return values, and error propagation are unchanged.
    const guild = message.guild;
    const guildConfig = await measureBotStage('leveling.config', () => this.getGuildConfig(guild.id));
    const levelingConfig = guildConfig?.leveling;
    if (!levelingConfig?.enabled) return;

    // Check if channel/role is ignored
    if (levelingConfig.ignoredChannels?.includes(message.channel.id)) return;
    
    const member = message.member;
    if (!member) return;

    const hasIgnoredRole = levelingConfig.ignoredRoles?.some(roleId => 
      member.roles.cache.has(roleId),
    );
    if (hasIgnoredRole) return;

    // Check XP cooldown
    const canGain = await measureBotStage('leveling.cooldown', () =>
      this.client.cache.canGainXp(
        guild.id,
        message.author.id,
        levelingConfig.xpCooldown || XP_COOLDOWN,
      ),
    );
    
    if (!canGain) return;

    // Calculate XP with multipliers
    let xp = randomInt(
      levelingConfig.xpPerMessage?.min || XP_PER_MESSAGE.min,
      levelingConfig.xpPerMessage?.max || XP_PER_MESSAGE.max,
    );

    // Apply role multipliers
    for (const multiplier of levelingConfig.xpMultipliers || []) {
      if (member.roles.cache.has(multiplier.roleId)) {
        xp = Math.floor(xp * multiplier.multiplier);
        break;
      }
    }

    // Add XP
    const { previousLevel, result } = await measureBotStage('leveling.xp', async () => {
      const previous = (await this.client.db.getMember(guild.id, message.author.id))?.level ?? 0;
      const added = await this.client.db.addXp(guild.id, message.author.id, xp);
      return { previousLevel: previous, result: added };
    });

    if (result.leveledUp) {
      await measureBotStage('leveling.levelup', () =>
        this.handleLevelUp(message, member, previousLevel, result.newLevel, levelingConfig),
      );
    }
  }

  private async handleLevelUp(
    message: Message, 
    member: GuildMember, 
    previousLevel: number,
    newLevel: number, 
    config: { levelUpChannel?: string; levelUpMessage?: string; roleRewards?: Array<{ level: number; roleId: string; removeOnHigherLevel: boolean }> },
  ): Promise<void> {
    // Handle role rewards.
    //
    // Award every reward the member crossed, not just one matching newLevel
    // exactly: with XP multipliers a single message can span two levels, and
    // the skipped reward was never granted by anything afterwards.
    for (const reward of config.roleRewards || []) {
      if (reward.level > previousLevel && reward.level <= newLevel) {
        try {
          await member.roles.add(reward.roleId);
        } catch (error) {
          logger.error(`Failed to add role reward: ${error}`);
        }
      }
      
      // Remove lower level roles if configured
      if (reward.removeOnHigherLevel && reward.level < newLevel) {
        try {
          await member.roles.remove(reward.roleId);
        } catch (error) {
          logger.error(`Failed to remove role reward: ${error}`);
        }
      }
    }

    // Send level up message
    const levelUpMessage = (config.levelUpMessage || 'Congratulations {user}! You reached level **{level}**!')
      .replace('{user}', member.toString())
      .replace('{level}', newLevel.toString())
      .replace('{username}', member.user.username);

    const embed = new EmbedBuilder()
      .setColor(COLORS.SUCCESS)
      .setTitle('🎉 Level Up!')
      .setDescription(levelUpMessage)
      .setThumbnail(member.user.displayAvatarURL())
      .setTimestamp();

    let targetChannel: TextChannel | null = null;

    if (config.levelUpChannel === 'dm') {
      try {
        await member.send({ embeds: [embed] });
      } catch {
        // User has DMs disabled
      }
      return;
    }

    if (config.levelUpChannel && config.levelUpChannel !== 'current') {
      targetChannel = message.guild?.channels.cache.get(config.levelUpChannel) as TextChannel;
    } else {
      targetChannel = message.channel as TextChannel;
    }

    if (targetChannel) {
      await targetChannel.send({ embeds: [embed] });
    }
  }

  async getRank(guildId: string, odiscordId: string): Promise<{ xp: number; level: number; rank: number; xpForNext: number } | null> {
    const member = await this.client.db.getMember(guildId, odiscordId);
    if (!member) return null;

    return {
      xp: member.xp,
      level: member.level,
      rank: await this.client.db.getRankPosition(guildId, odiscordId),
      xpForNext: calculateXpForNextLevel(member.level),
    };
  }

  private async getGuildConfig(guildId: string) {
    // The cache is an optimization: a Redis outage should degrade to a DB read,
    // not switch leveling off for the duration.
    let config = await this.client.cache.getGuildConfig(guildId).catch(() => null);

    if (!config) {
      config = await this.client.db.getGuildConfig(guildId);
      if (config) {
        await this.client.cache.setGuildConfig(guildId, config).catch(() => {});
      }
    }

    return config;
  }
}
