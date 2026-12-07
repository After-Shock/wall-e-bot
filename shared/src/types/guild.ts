export interface GuildConfig {
  guildId: string;
  prefix: string;

  // Moderation settings
  moderation: ModerationConfig;

  // Auto-mod settings
  automod: AutoModConfig;

  // Leveling settings
  leveling: LevelingConfig;

  // Welcome settings
  welcome: WelcomeConfig;
}

export interface ModerationConfig {
  modLogChannelId?: string;
  warnThresholds: {
    kick: number;
    ban: number;
  };
  dmOnAction: boolean;
}

export interface AutoModConfig {
  // Spam detection
  antiSpam: {
    enabled: boolean;
    maxMessages: number;
    interval: number; // seconds
    action: 'warn' | 'mute';
    muteDuration?: number; // minutes
  };

  // Word filter
  wordFilter: {
    enabled: boolean;
    words: string[];
    action: 'delete' | 'warn' | 'mute';
    muteDuration?: number;
  };

  // Link filter
  linkFilter: {
    enabled: boolean;
    allowedDomains: string[];
    action: 'delete' | 'warn';
  };

  // Ignored channels/roles
  ignoredChannels: string[];
  ignoredRoles: string[];
  /** Skip members with Manage Messages (Administrator implies it). */
  exemptStaff?: boolean;
}

export interface LevelingConfig {
  enabled: boolean;
  xpPerMessage: { min: number; max: number };
  xpCooldown: number; // seconds
  levelUpChannel?: string; // channel id or 'current' or 'dm'
  levelUpMessage: string;
  roleRewards: Array<{
    level: number;
    roleId: string;
    removeOnHigherLevel: boolean;
  }>;
  ignoredChannels: string[];
  ignoredRoles: string[];
  xpMultipliers: Array<{
    roleId: string;
    multiplier: number;
  }>;
}

export interface WelcomeConfig {
  enabled: boolean;
  channelId?: string;
  message: string;
  embedEnabled: boolean;
  embedColor?: string;
  embedImage?: string;
  dmEnabled: boolean;
  dmMessage?: string;

  // Leave messages
  leaveEnabled: boolean;
  leaveChannelId?: string;
  leaveMessage?: string;
}

export interface ReactionRole {
  id: string;
  guildId: string;
  channelId: string;
  messageId: string;
  emoji: string;
  roleId: string;
  mode: 'toggle' | 'add' | 'remove';
}

export type TriggerType =
  | 'command'
  | 'starts_with'
  | 'contains'
  | 'exact_match'
  | 'regex'
  | 'reaction'
  | 'interval';

export interface CommandGroup {
  id: number;
  guildId: string;
  name: string;
  description?: string;
  position: number;
  createdAt: Date;
}

export interface CustomCommand {
  id: number;
  guildId: string;
  name: string;
  triggerType: TriggerType;
  groupId?: number | null;
  responses: string[];
  embedResponse: boolean;
  cembedResponse: boolean;
  embedColor?: string;
  cooldown: number;
  deleteCommand: boolean;
  caseSensitive: boolean;
  triggerOnEdit: boolean;
  enabled: boolean;
  allowedRoles: string[];
  allowedChannels: string[];
  intervalCron?: string | null;
  intervalChannelId?: string | null;
  reactionMessageId?: string | null;
  reactionChannelId?: string | null;
  reactionEmoji?: string | null;
  reactionType?: 'add' | 'remove' | 'both' | null;
  uses: number;
  createdBy: string;
  createdAt: Date;
}

// Configuration snapshot types. New captures contain config only; optional
// legacy fields keep existing guild_backups rows readable.
export interface ConfigurationSnapshot {
  id: string;
  guildId: string;
  name: string;
  type: 'manual' | 'automatic';
  size: number; // bytes
  createdAt: Date;
  createdBy?: string; // user ID who created manual backup
  data: {
    config: GuildConfig;
    roles?: any[];
    channels?: any[];
    members?: any[];
    messages?: any[];
  };
}

export interface ConfigurationSnapshotListItem {
  id: string;
  name: string;
  type: 'manual' | 'automatic';
  size: number;
  createdAt: Date;
  createdBy?: string;
}

export interface TicketConfig {
  guildId: string;
  transcriptChannelId?: string;
  maxTicketsPerUser: number;
  autoCloseHours: number;
  welcomeMessage: string;
}

export interface Ticket {
  id: number;
  guildId: string;
  panelId?: number;
  categoryId?: number;
  channelId: string;
  threadId?: string;
  userId: string;
  ticketNumber: number;
  topic?: string;
  status: 'open' | 'claimed' | 'closed';
  claimedBy?: string;
  closedBy?: string;
  closedAt?: Date;
  closeReason?: string;
  transcriptMessageId?: string;
  lastActivity: Date;
  createdAt: Date;
}
