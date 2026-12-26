import { Message, GuildMember, TextChannel, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import type { WallEClient } from '../structures/Client.js';
import { COLORS, normalizeHostname, type AutoModConfig } from '@wall-e/shared';
import { logger } from '../utils/logger.js';
import { measureBotStage } from '../utils/perfMetrics.js';
import { pickWordFilterTip } from '../utils/wordFilterTips.js';
import {
  findAllBlockedWords,
  findBlockedWordMatch,
  matchesBlockedWord,
  suggestWordFilterRephrase,
} from '../utils/wordFilterRephrase.js';
import type { ModerationDmDetails } from './ModerationService.js';

export { findBlockedWordMatch, matchesBlockedWord };

export class AutoModService {
  constructor(private client: WallEClient) {}

  /** `isEdit` skips anti-spam: an edit is not a new message. */
  async handleMessage(message: Message, { isEdit = false } = {}): Promise<boolean> {
    if (!message.guild || message.author.bot) return false;
    if (!message.member) return false;

    // Measurement ledger: per-stage automod latency; outcome=edit marks the edit
    // path. Measurement-only — control flow and return values are unchanged.
    const editOutcome = isEdit ? 'edit' : undefined;
    const guild = message.guild;
    const config = await measureBotStage('automod.config', () => this.getAutoModConfig(guild.id), editOutcome);
    // No master switch check: the dashboard never exposes automod.enabled, so each
    // filter's own `enabled` flag is the only gate.
    if (!config) return false;

    // Check if user/channel is ignored
    if (config.ignoredChannels?.includes(message.channel.id)) return false;
    
    const hasIgnoredRole = config.ignoredRoles?.some(roleId => 
      message.member!.roles.cache.has(roleId),
    );
    if (hasIgnoredRole) return false;
    // Administrator passes this check too (discord.js treats admin as all permissions).
    if (config.exemptStaff && message.member.permissions.has(PermissionFlagsBits.ManageMessages)) return false;

    // A message receives at most one action. Order is spam, words, links.
    if (!isEdit && await measureBotStage('automod.spam', () => this.checkSpam(message, config), editOutcome)) return true;
    if (await measureBotStage('automod.words', () => this.checkWordFilter(message, config), editOutcome)) return true;
    return measureBotStage('automod.links', () => this.checkLinkFilter(message, config), editOutcome);
  }

  private async checkSpam(message: Message, config: AutoModConfig): Promise<boolean> {
    if (!config.antiSpam?.enabled) return false;

    const { maxMessages, interval, action, muteDuration } = config.antiSpam;
    const count = await this.client.cache.incrementSpamTracker(
      message.guild!.id,
      message.author.id,
      interval,
    ).catch(() => 0);

    if (count > maxMessages) {
      return this.takeAction(message, action, 'Spam detected', muteDuration);
    }

    return false;
  }

  private async checkWordFilter(message: Message, config: AutoModConfig): Promise<boolean> {
    if (!config.wordFilter?.enabled || !config.wordFilter.words.length) return false;

    const content = message.content;
    const { firstRule, caughtWords } = findAllBlockedWords(content, config.wordFilter.words);

    if (firstRule && caughtWords.length > 0) {
      const rephrase = suggestWordFilterRephrase(content, config.wordFilter.words, caughtWords);
      return this.takeAction(
        message,
        config.wordFilter.action,
        'Blocked word detected',
        config.wordFilter.muteDuration,
        firstRule,
        {
          caughtWords,
          originalMessage: content,
          suggestedRephrase: rephrase.text,
          suggestedRephraseIsGuidance: rephrase.isGuidance,
        },
      );
    }

    return false;
  }

  private async checkLinkFilter(message: Message, config: AutoModConfig): Promise<boolean> {
    if (!config.linkFilter?.enabled) return false;

    const urlRegex = /https?:\/\/[^\s]+/gi;
    const urls = message.content.match(urlRegex);

    if (!urls) return false;

    const hasBlockedLink = urls.some(url => {
      try {
        const host = normalizeHostname(new URL(url).hostname);
        if (!host) return true;

        return !config.linkFilter!.allowedDomains.some(value => {
          if (typeof value !== 'string') return false;
          const allowed = normalizeHostname(value);
          return allowed !== null && (host === allowed || host.endsWith(`.${allowed}`));
        });
      } catch {
        return true;
      }
    });

    if (hasBlockedLink) {
      return this.takeAction(message, config.linkFilter.action, 'Unapproved link detected');
    }

    return false;
  }

  private async takeAction(
    message: Message,
    action: string,
    reason: string,
    muteDuration?: number,
    trigger?: string, // filter rule for mod-log
    wordFilterDm?: Omit<ModerationDmDetails, 'note'>,
  ): Promise<boolean> {
    if (action !== 'delete' && action !== 'warn' && action !== 'mute') {
      logger.warn(`[AutoMod] Skipping unsupported action "${action}" for guild ${message.guild?.id ?? 'unknown'}`);
      return false;
    }
    if (action === 'mute' && (!Number.isFinite(muteDuration) || (muteDuration ?? 0) <= 0)) {
      logger.warn(`[AutoMod] Skipping mute without a positive mute duration for guild ${message.guild?.id ?? 'unknown'}`);
      return false;
    }

    // Word-filter hits include the caught word(s), original message, rephrase suggestion, and tip in the DM.
    const dmDetails: ModerationDmDetails | undefined = trigger
      ? {
        caughtWords: wordFilterDm?.caughtWords ?? [trigger],
        originalMessage: wordFilterDm?.originalMessage ?? message.content,
        suggestedRephrase: wordFilterDm?.suggestedRephrase,
        suggestedRephraseIsGuidance: wordFilterDm?.suggestedRephraseIsGuidance,
        note: pickWordFilterTip(message.guild?.rulesChannelId),
      }
      : undefined;

    try {
      // Always try to delete the message first
      if (action === 'delete' || action === 'warn' || action === 'mute') {
        await message.delete().catch(() => {});
      }

      if (action === 'warn') {
        await this.client.moderation.warn(
          message.guild!,
          message.member!,
          message.guild!.members.me!,
          `[AutoMod] ${reason}`,
          dmDetails,
        );
      } else if (action === 'mute') {
        await this.client.moderation.timeout(
          message.guild!,
          message.member!,
          message.guild!.members.me!,
          muteDuration! * 60 * 1000, // Convert minutes to ms
          `[AutoMod] ${reason}`,
          dmDetails,
        );
      }

      // Log the action
      await this.logAutoModAction(message, action, reason, trigger);
      return true;
    } catch (error) {
      logger.error('AutoMod action failed:', error);
      // A supported action may already have partially completed; do not punish twice.
      return true;
    }
  }

  private async logAutoModAction(
    message: Message,
    action: string,
    reason: string,
    trigger?: string,
  ): Promise<void> {
    const config = await this.client.db.getGuildConfig(message.guild!.id);
    if (!config?.moderation?.modLogChannelId) return;

    const channel = message.guild!.channels.cache.get(
      config.moderation.modLogChannelId,
    ) as TextChannel;
    if (!channel) return;

    const embed = new EmbedBuilder()
      .setColor(COLORS.WARNING)
      .setTitle('🤖 AutoMod Action')
      .addFields(
        { name: 'User', value: message.author.toString(), inline: true },
        { name: 'Channel', value: message.channel.toString(), inline: true },
        { name: 'Action', value: action, inline: true },
        { name: 'Reason', value: reason },
      )
      .setDescription(`**Message Content**\n${message.content.substring(0, 4000) || 'N/A'}`)
      .setTimestamp();
    if (trigger) embed.addFields({ name: 'Triggered By', value: `\`${trigger.replace(/`/g, "'")}\`` });

    await channel.send({ embeds: [embed] });
  }

  private async getAutoModConfig(guildId: string): Promise<AutoModConfig | null> {
    let config = await this.client.cache.getGuildConfig(guildId).catch(() => null);

    if (!config) {
      config = await this.client.db.getGuildConfig(guildId);
      if (config) {
        await this.client.cache.setGuildConfig(guildId, config).catch(() => {});
      }
    }

    return config?.automod ?? null;
  }
}
