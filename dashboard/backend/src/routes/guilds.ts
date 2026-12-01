import { Router, Request, Response } from 'express';
import { db } from '../db/index.js';
import { requireAuth, requireGuildAccess, requireGuildAdmin, AuthenticatedRequest, AuthenticatedUser } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { stripServerIds } from '@wall-e/shared';
import { rateLimitByGuild, rateLimitByUser, RateLimitPresets } from '../middleware/rateLimit.js';
import { guildConfigService, validationService } from '../services/index.js';
import * as analyticsService from '../services/analyticsService.js';
import * as backupService from '../services/backupService.js';
import { z } from 'zod';
import { reactionRoleBody, reactionRoleDraftBody, buildReactionRoleMessage, parseEmoji, type ReactionRoleEntry } from '../utils/reactionRoles.js';
import { fetchGuildEmojis, resolveCustomEmojis } from '../utils/discordEmojis.js';
import { resolveUsers } from '../utils/discordUsers.js';
import { findCategoryInGuild } from '../utils/ticketScope.js';
import {
  categoryError, channelError, CHANNEL_MISSING_PERMISSIONS, isChannelPermissionError,
} from '../utils/discordChannels.js';
import { unassignableRoleError } from '../utils/discordRoles.js';
import { getUserGuilds, isGuildAdmin, GuildResolutionError } from '../utils/userGuilds.js';
import { invalidateGuildConfigCache, withCacheWarning } from '../utils/guildConfigCache.js';

// Helper: check if user has manage access to a guild.
// Resolves the guild list live (Redis-cached) rather than reading a session
// snapshot taken at login — see utils/userGuilds.ts.
async function userHasGuildAccess(user: AuthenticatedUser, guildId: string): Promise<boolean> {
  return isGuildAdmin(await getUserGuilds(user), guildId);
}

export const guildsRouter = Router();

interface DiscordGuild {
  id: string;
  name: string;
  icon: string | null;
  owner: boolean;
  permissions: string;
}

// Get user's guilds
guildsRouter.get('/', requireAuth, asyncHandler(async (req, res) => {
  const authReq = req as AuthenticatedRequest;
  try {
    // Shared resolver: Redis-cached, and the same list the authz middleware
    // sees. Previously this route fetched its own copy and wrote it into the
    // session, which is what made permissions stale for 7 days.
    let guilds: DiscordGuild[];
    try {
      guilds = await getUserGuilds(authReq.user!);
    } catch (error) {
      if (error instanceof GuildResolutionError && error.kind === 'reauth') {
        res.status(401).json({ error: 'Session expired, please log in again' });
      } else {
        res.status(503).json({ error: 'Could not reach Discord, please try again' });
      }
      return;
    }

    const MANAGE_GUILD = BigInt(0x20);
    const ADMINISTRATOR = BigInt(0x8);

    // Fetch bot guild IDs and DB role-access guild IDs in parallel
    const [botGuildsResponse, roleGuildsResult] = await Promise.all([
      fetch('https://discord.com/api/v10/users/@me/guilds', {
        headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
      }),
      db.query('SELECT DISTINCT guild_id FROM dashboard_roles'),
    ]);

    const botGuildIds = new Set<string>(
      botGuildsResponse.ok
        ? (await botGuildsResponse.json() as { id: string }[]).map(g => g.id)
        : [],
    );
    // Guilds that have at least one dashboard role configured
    const roleAccessGuildIds = new Set<string>(
      roleGuildsResult.rows.map((r: { guild_id: string }) => r.guild_id),
    );

    // Fetch premium status for bot-present guilds
    const botGuildIdsArray = [...botGuildIds];
    const premiumResult = botGuildIdsArray.length > 0
      ? await db.query(
          `SELECT guild_id FROM guild_configs WHERE guild_id = ANY($1) AND (config->>'premium')::boolean = true`,
          [botGuildIdsArray],
        )
      : { rows: [] };
    const premiumGuildIds = new Set<string>(
      premiumResult.rows.map((r: { guild_id: string }) => r.guild_id),
    );

    // Show a guild if:
    //   (a) user is admin (MANAGE_GUILD / ADMINISTRATOR / owner) — with or without bot (to allow "Add Bot")
    //   (b) bot is present AND guild has dashboard_roles configured (role-based user may have access)
    const guildsWithBotStatus = guilds
      .filter((guild) => {
        const permissions = BigInt(guild.permissions);
        const isAdmin = guild.owner ||
          (permissions & MANAGE_GUILD) === MANAGE_GUILD ||
          (permissions & ADMINISTRATOR) === ADMINISTRATOR;
        return isAdmin || (botGuildIds.has(guild.id) && roleAccessGuildIds.has(guild.id));
      })
      .map((guild) => {
        const permissions = BigInt(guild.permissions);
        const isAdmin = guild.owner ||
          (permissions & MANAGE_GUILD) === MANAGE_GUILD ||
          (permissions & ADMINISTRATOR) === ADMINISTRATOR;
        return {
          id: guild.id,
          name: guild.name,
          icon: guild.icon,
          owner: guild.owner,
          botPresent: botGuildIds.has(guild.id),
          isAdmin,
          premium: premiumGuildIds.has(guild.id),
        };
      });

    res.json(guildsWithBotStatus);
  } catch (error) {
    logger.error('Error fetching guilds:', error);
    res.status(500).json({ error: 'Failed to fetch guilds' });
  }
}));

// Get guild config
guildsRouter.get('/:guildId', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  try {
    const { guildId } = req.params;
    
    const result = await db.query(
      'SELECT * FROM guild_configs WHERE guild_id = $1',
      [guildId],
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Guild not found' });
      return;
    }

    res.json(result.rows[0]);
  } catch (error) {
    logger.error('Error fetching guild config:', error);
    res.status(500).json({ error: 'Failed to fetch guild config' });
  }
}));

// Update guild config (legacy endpoint - now with validation)
// NOTE: Prefer using feature-specific endpoints (e.g., /config/welcome) for better validation
guildsRouter.patch(
  '/:guildId',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    try {
      const { guildId } = req.params;
      const updates = req.body;

      // Basic validation: ensure updates is an object
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        res.status(400).json({
          error: 'Validation failed',
          message: 'Request body must be a valid JSON object',
        });
        return;
      }

      // Validate the full config structure if provided
      const validationResult = validationService.safeValidateConfig(
        validationService.GuildConfigSchema,
        updates,
      );

      if (!validationResult.success) {
        res.status(400).json({
          error: 'Validation failed',
          message: 'Invalid configuration data',
          details: validationResult.error.errors,
        });
        return;
      }

      const result = await db.query<{ config: Record<string, unknown> }>(
        `INSERT INTO guild_configs (guild_id, config)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (guild_id) DO UPDATE SET
           config = CASE
             WHEN $2::jsonb ? 'modules' THEN
               (COALESCE(guild_configs.config, '{}'::jsonb) || ($2::jsonb - 'modules'))
               || jsonb_build_object(
                 'modules',
                 COALESCE(guild_configs.config -> 'modules', '{}'::jsonb)
                 || COALESCE($2::jsonb -> 'modules', '{}'::jsonb)
               )
             ELSE COALESCE(guild_configs.config, '{}'::jsonb) || $2::jsonb
           END,
           updated_at = NOW()
         RETURNING config`,
        [guildId, JSON.stringify(validationResult.data)],
      );

      const cacheInvalidated = await invalidateGuildConfigCache(guildId);
      res.json(withCacheWarning({ success: true, data: result.rows[0].config }, cacheInvalidated));
    } catch (error) {
      logger.error('Error updating guild config:', error);
      res.status(500).json({ error: 'Failed to update guild config' });
    }
  }),
);

// Get guild stats from Discord API
guildsRouter.get('/:guildId/stats', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  try {
    const [guildRes, channelsRes] = await Promise.all([
      fetch(`https://discord.com/api/v10/guilds/${guildId}?with_counts=true`, {
        headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
      }),
      fetch(`https://discord.com/api/v10/guilds/${guildId}/channels`, {
        headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
      }),
    ]);

    if (!guildRes.ok) {
      res.status(guildRes.status).json({ error: 'Failed to fetch guild from Discord' });
      return;
    }

    const guild = await guildRes.json() as any;
    const channels = channelsRes.ok ? (await channelsRes.json() as any[]) : [];

    // Channel type constants
    const TEXT = 0, VOICE = 2, CATEGORY = 4;
    const textCount = channels.filter(c => c.type === TEXT).length;
    const voiceCount = channels.filter(c => c.type === VOICE).length;
    const categoryCount = channels.filter(c => c.type === CATEGORY).length;

    // Derive creation date from snowflake
    const createdAt = new Date(Number((BigInt(guildId) >> 22n) + 1420070400000n)).toISOString();

    res.json({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      description: guild.description || null,
      ownerId: guild.owner_id,
      memberCount: guild.approximate_member_count ?? guild.member_count ?? 0,
      onlineCount: guild.approximate_presence_count ?? 0,
      roleCount: (guild.roles as any[])?.length ?? 0,
      emojiCount: (guild.emojis as any[])?.length ?? 0,
      channels: { text: textCount, voice: voiceCount, categories: categoryCount },
      boostLevel: guild.premium_tier ?? 0,
      boostCount: guild.premium_subscription_count ?? 0,
      verificationLevel: guild.verification_level ?? 0,
      createdAt,
    });
  } catch (error) {
    logger.error('Error fetching guild stats:', error);
    res.status(500).json({ error: 'Failed to fetch guild stats' });
  }
}));

// Get guild leaderboard
guildsRouter.get('/:guildId/leaderboard', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  try {
    const { guildId } = req.params;
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    const offset = (page - 1) * limit;

    const result = await db.query(
      `SELECT user_id, xp, level, total_xp, message_count
       FROM guild_members
       WHERE guild_id = $1
       ORDER BY total_xp DESC
       LIMIT $2 OFFSET $3`,
      [guildId, limit, offset],
    );

    const countResult = await db.query(
      'SELECT COUNT(*) FROM guild_members WHERE guild_id = $1',
      [guildId],
    );

    const users = await resolveUsers(result.rows.map(r => r.user_id));
    const data = result.rows.map((r, i) => ({
      ...r,
      rank: (page - 1) * limit + i + 1,
      username: users[r.user_id]?.username ?? `Unknown (${r.user_id})`,
      avatar: users[r.user_id]?.avatar ?? null,
    }));

    res.json({
      data,
      total: parseInt(countResult.rows[0].count),
      page,
      limit,
    });
  } catch (error) {
    logger.error('Error fetching leaderboard:', error);
    res.status(500).json({ error: 'Failed to fetch leaderboard' });
  }
}));

// Get guild warnings
guildsRouter.get('/:guildId/warnings', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  try {
    const { guildId } = req.params;
    const userId = req.query.userId as string;

    let query = 'SELECT * FROM warnings WHERE guild_id = $1';
    const params: any[] = [guildId];

    if (userId) {
      query += ' AND user_id = $2';
      params.push(userId);
    }

    query += ' ORDER BY created_at DESC LIMIT 100';

    const result = await db.query(query, params);
    const users = await resolveUsers(
      result.rows.flatMap(r => [r.user_id, r.moderator_id]),
    );
    const rows = result.rows.map(r => ({
      ...r,
      username: users[r.user_id]?.username ?? `Unknown (${r.user_id})`,
      user_avatar: users[r.user_id]?.avatar ?? null,
      moderator_name: users[r.moderator_id]?.username ?? `Unknown (${r.moderator_id})`,
    }));
    res.json(rows);
  } catch (error) {
    logger.error('Error fetching warnings:', error);
    res.status(500).json({ error: 'Failed to fetch warnings' });
  }
}));

// ============================================================================
// Feature-Specific Config Endpoints (with granular validation)
// ============================================================================

/**
 * Helper function to handle config section GET requests
 */
async function handleGetConfigSection(
  req: Request,
  res: Response,
  section: string,
  defaultData: any,
) {
  const { guildId } = req.params;

  try {
    let data = await guildConfigService.getConfigSection(guildId, section);

    // If config doesn't exist, return defaults instead of 404
    if (!data) {
      await guildConfigService.initializeConfig(guildId);
      data = defaultData;
    }

    res.json(data);
  } catch (error) {
    logger.error(`Error fetching ${section} config:`, { guildId, error });
    res.status(500).json({ error: `Failed to fetch ${section} configuration` });
  }
}

/**
 * Helper function to handle config section PATCH requests
 */
async function handlePatchConfigSection(
  req: Request,
  res: Response,
  section: string,
  schema: z.ZodTypeAny,
  save: (guildId: string, section: string, data: any) => Promise<unknown> = guildConfigService.updateConfigSection,
) {
  const { guildId } = req.params;
  const updates = req.body;

  try {
    // Validate the request body
    const validationResult = validationService.safeValidateConfig(schema, updates);

    if (!validationResult.success) {
      res.status(400).json({
        error: 'Validation failed',
        message: `Invalid ${section} configuration data`,
        details: validationResult.error.errors,
      });
      return;
    }

    // Update the config section
    const updated = await save(guildId, section, validationResult.data);

    const cacheInvalidated = await invalidateGuildConfigCache(guildId);
    res.json(withCacheWarning({
      success: true,
      data: updated,
    }, cacheInvalidated));
  } catch (error) {
    if ((error as { status?: number }).status === 400) {
      res.status(400).json({ error: 'Validation failed', message: (error as Error).message });
      return;
    }
    logger.error(`Error updating ${section} config:`, { guildId, error });
    res.status(500).json({ error: `Failed to update ${section} configuration` });
  }
}

// General Settings (prefix, etc.)
guildsRouter.get(
  '/:guildId/config/general',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const result = await db.query(
      'SELECT config->>\'prefix\' AS prefix FROM guild_configs WHERE guild_id = $1',
      [guildId],
    );
    res.json({ prefix: result.rows[0]?.prefix ?? '!' });
  }),
);

guildsRouter.patch(
  '/:guildId/config/general',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const { prefix } = req.body;

    const parsed = z.string().min(1).max(5).safeParse(prefix);
    if (!parsed.success) {
      res.status(400).json({ error: 'Prefix must be 1–5 characters' });
      return;
    }

    await db.query(
      `INSERT INTO guild_configs (guild_id, config, updated_at)
       VALUES ($1, jsonb_build_object('prefix', $2::text), NOW())
       ON CONFLICT (guild_id) DO UPDATE
         SET config = guild_configs.config || jsonb_build_object('prefix', $2::text),
             updated_at = NOW()`,
      [guildId, parsed.data],
    );
    const cacheInvalidated = await invalidateGuildConfigCache(guildId);
    res.json(withCacheWarning({ prefix: parsed.data }, cacheInvalidated));
  }),
);

// Welcome Messages Configuration
guildsRouter.get(
  '/:guildId/config/welcome',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    await handleGetConfigSection(req, res, 'welcome', {
      enabled: false,
      message: 'Welcome {user} to {server}!',
      embedEnabled: false,
      dmEnabled: false,
      leaveEnabled: false,
    });
  }),
);

guildsRouter.patch(
  '/:guildId/config/welcome',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    await handlePatchConfigSection(
      req,
      res,
      'welcome',
      validationService.WelcomeConfigSchema,
    );
  }),
);

// Leveling Configuration
guildsRouter.get(
  '/:guildId/config/leveling',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    await handleGetConfigSection(req, res, 'leveling', {
      enabled: true,
      xpPerMessage: { min: 15, max: 25 },
      xpCooldown: 60,
      levelUpMessage: 'Congratulations {user}! You reached level {level}!',
      roleRewards: [],
      ignoredChannels: [],
      ignoredRoles: [],
      xpMultipliers: [],
    });
  }),
);

guildsRouter.patch(
  '/:guildId/config/leveling',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    await handlePatchConfigSection(
      req,
      res,
      'leveling',
      validationService.LevelingConfigSchema,
    );
  }),
);

// Moderation Configuration
guildsRouter.get(
  '/:guildId/config/moderation',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    await handleGetConfigSection(req, res, 'moderation', {
      warnThresholds: {
        kick: 3,
        ban: 5,
      },
      autoDeleteModCommands: false,
      dmOnAction: true,
    });
  }),
);

guildsRouter.patch(
  '/:guildId/config/moderation',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    await handlePatchConfigSection(
      req,
      res,
      'moderation',
      validationService.ModerationConfigSchema,
    );
  }),
);

// Auto-Moderation Configuration
guildsRouter.get(
  '/:guildId/config/automod',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    await handleGetConfigSection(req, res, 'automod', {
      enabled: false,
      antiSpam: {
        enabled: false,
        maxMessages: 5,
        interval: 5,
        action: 'warn',
      },
      wordFilter: {
        enabled: false,
        words: [],
        action: 'delete',
      },
      linkFilter: {
        enabled: false,
        allowedDomains: [],
        action: 'delete',
      },
      capsFilter: {
        enabled: false,
        threshold: 70,
        minLength: 10,
        action: 'delete',
      },
      ignoredChannels: [],
      ignoredRoles: [],
    });
  }),
);

guildsRouter.patch(
  '/:guildId/config/automod',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    // Optional wordChanges: merge into the stored word list instead of replacing it.
    const { wordChanges, ...updates } = req.body ?? {};
    if (wordChanges === undefined) {
      await handlePatchConfigSection(req, res, 'automod', validationService.AutoModConfigSchema);
      return;
    }
    const changes = validationService.WordChangesSchema.safeParse(wordChanges);
    if (!changes.success) {
      res.status(400).json({ error: 'Validation failed', message: 'Invalid wordChanges', details: changes.error.errors });
      return;
    }
    req.body = updates;
    await handlePatchConfigSection(
      req,
      res,
      'automod',
      validationService.AutoModConfigSchema,
      (guildId, _section, data) => guildConfigService.updateAutomodWithWordChanges(
        guildId, data, changes.data, validationService.MAX_FILTER_WORDS,
      ),
    );
  }),
);

// Logging Configuration
guildsRouter.get(
  '/:guildId/config/logging',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    await handleGetConfigSection(req, res, 'logging', {
      enabled: false,
      events: {
        messageDelete: false,
        messageEdit: false,
        memberJoin: false,
        memberLeave: false,
        memberBan: false,
        memberUnban: false,
        roleCreate: false,
        roleDelete: false,
        channelCreate: false,
        channelDelete: false,
        voiceStateUpdate: false,
        nicknameChange: false,
        usernameChange: false,
      },
      ignoredChannels: [],
    });
  }),
);

guildsRouter.patch(
  '/:guildId/config/logging',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    await handlePatchConfigSection(
      req,
      res,
      'logging',
      validationService.LoggingConfigSchema,
    );
  }),
);

// ============================================================================
// Analytics Endpoints (Premium Feature)
// ============================================================================

/**
 * Get analytics overview for a guild
 * Shows summary metrics including totals and growth rates
 */
guildsRouter.get(
  '/:guildId/analytics/overview',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 30, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;

    try {
      const [overview, discordRes] = await Promise.all([
        analyticsService.getOverview(guildId),
        fetch(`https://discord.com/api/v10/guilds/${guildId}?with_counts=true`, {
          headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
        }),
      ]);

      // Use Discord API for accurate member/online counts
      if (discordRes.ok) {
        const discordGuild = await discordRes.json() as any;
        overview.totalMembers = discordGuild.approximate_member_count ?? overview.totalMembers;
      }

      res.json(overview);
    } catch (error) {
      logger.error('Error fetching analytics overview:', { guildId, error });
      res.status(500).json({ error: 'Failed to fetch analytics overview' });
    }
  }),
);

/**
 * Get growth metrics over time
 * Query params: period=day|week|month
 */
guildsRouter.get(
  '/:guildId/analytics/growth',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const period = (req.query.period as string) || 'day';

    if (!['day', 'week', 'month'].includes(period)) {
      res.status(400).json({ error: 'Invalid period. Must be day, week, or month' });
      return;
    }

    try {
      const growth = await analyticsService.getGrowthMetrics(
        guildId,
        period as 'day' | 'week' | 'month',
      );
      res.json(growth);
    } catch (error) {
      logger.error('Error fetching growth metrics:', { guildId, error });
      res.status(500).json({ error: 'Failed to fetch growth metrics' });
    }
  }),
);

/**
 * Get content insights
 * Query params: days=number (default 30)
 */
guildsRouter.get(
  '/:guildId/analytics/insights',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const days = parseInt(req.query.days as string) || 30;

    if (days < 1 || days > 365) {
      res.status(400).json({ error: 'Days must be between 1 and 365' });
      return;
    }

    try {
      const insights = await analyticsService.getContentInsights(guildId, days);
      res.json(insights);
    } catch (error) {
      logger.error('Error fetching content insights:', { guildId, error });
      res.status(500).json({ error: 'Failed to fetch content insights' });
    }
  }),
);

// ============================================================================
// Configuration Snapshot Endpoints
// ============================================================================

/**
 * Tombstone the retired automatic-backup configuration path before the
 * dynamic :backupId route can interpret "config" as a snapshot ID.
 */
guildsRouter.all(
  '/:guildId/backups/config',
  requireAuth,
  requireGuildAccess,
  (_req, res) => {
    res.status(410).json({
      error: 'Automatic backup configuration is no longer supported',
    });
  },
);

/**
 * List all backups for a guild
 */
guildsRouter.get(
  '/:guildId/backups',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;

    try {
      const backups = await backupService.listBackups(guildId);
      res.json(backups);
    } catch (error) {
      logger.error('Error listing backups:', { guildId, error });
      res.status(500).json({ error: 'Failed to list backups' });
    }
  }),
);

/**
 * Create a new manual backup
 */
guildsRouter.post(
  '/:guildId/backups',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 5, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const authReq = req as AuthenticatedRequest;
    const { guildId } = req.params;
    const validationResult = validationService.ConfigurationSnapshotRequestSchema.safeParse(req.body);

    if (!validationResult.success) {
      const unsupported = validationResult.error.issues.some(issue => issue.code === 'unrecognized_keys');
      if (unsupported) {
        res.status(400).json({
          error: 'Unsupported snapshot options',
          message: 'Configuration snapshots accept only a name',
        });
        return;
      }
      res.status(400).json({ error: 'Invalid backup name (1-100 characters required)' });
      return;
    }

    try {
      const backup = await backupService.createBackup(
        guildId,
        validationResult.data.name,
        authReq.user?.id,
      );

      res.json({ success: true, data: backup });
    } catch (error) {
      logger.error('Error creating backup:', { guildId, error });
      res.status(500).json({ error: 'Failed to create backup' });
    }
  }),
);

/**
 * Get a specific backup
 */
guildsRouter.get(
  '/:guildId/backups/:backupId',
  requireAuth,
  requireGuildAccess,
  asyncHandler(async (req, res) => {
    const { guildId, backupId } = req.params;

    try {
      const backup = await backupService.getBackup(backupId, guildId);

      if (!backup) {
        res.status(404).json({ error: 'Backup not found' });
        return;
      }

      res.json(backup);
    } catch (error) {
      logger.error('Error fetching backup:', { guildId, backupId, error });
      res.status(500).json({ error: 'Failed to fetch backup' });
    }
  }),
);

/**
 * Restore from a backup
 */
guildsRouter.post(
  '/:guildId/backups/:backupId/restore',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 3, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, backupId } = req.params;

    try {
      const cacheInvalidated = await backupService.restoreBackup(backupId, guildId);
      res.json(withCacheWarning(
        { success: true, message: 'Backup restored successfully' },
        cacheInvalidated,
      ));
    } catch (error) {
      logger.error('Error restoring backup:', { guildId, backupId, error });
      res.status(500).json({ error: 'Failed to restore backup' });
    }
  }),
);

/**
 * Delete a backup
 */
guildsRouter.delete(
  '/:guildId/backups/:backupId',
  requireAuth,
  requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, backupId } = req.params;

    try {
      await backupService.deleteBackup(backupId, guildId);
      res.json({ success: true, message: 'Backup deleted successfully' });
    } catch (error) {
      logger.error('Error deleting backup:', { guildId, backupId, error });
      res.status(500).json({ error: 'Failed to delete backup' });
    }
  }),
);

// ============================================================================
// Ticket System Endpoints
// ============================================================================

// GET /guilds/:guildId/ticket-config
guildsRouter.get('/:guildId/ticket-config', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  try {
    const result = await db.query('SELECT * FROM ticket_config WHERE guild_id = $1', [guildId]);
    res.json(result.rows[0] || {
      guild_id: guildId, transcript_channel_id: null,
      max_tickets_per_user: 1, auto_close_hours: 0,
      welcome_message: 'Welcome! Please describe your issue and a staff member will assist you shortly.',
    });
  } catch (error) {
    logger.error('Error fetching ticket config:', { guildId, error });
    res.status(500).json({ error: 'Failed to fetch ticket configuration' });
  }
}));

// PUT /guilds/:guildId/ticket-config
guildsRouter.put('/:guildId/ticket-config', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const { transcript_channel_id, max_tickets_per_user, auto_close_hours, welcome_message } = req.body;
    if (transcript_channel_id) {
      const channelErr = await channelError(transcript_channel_id, guildId);
      if (channelErr) { res.status(400).json({ error: `Transcript channel: ${channelErr}` }); return; }
    }
    try {
      await db.query(
        `INSERT INTO ticket_config (guild_id, transcript_channel_id, max_tickets_per_user, auto_close_hours, welcome_message)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (guild_id) DO UPDATE SET
           transcript_channel_id=$2, max_tickets_per_user=$3,
           auto_close_hours=$4, welcome_message=$5, updated_at=NOW()`,
        [guildId, transcript_channel_id||null, max_tickets_per_user||1, auto_close_hours||0, welcome_message||''],
      );
      res.json({ success: true });
    } catch (error) {
      logger.error('Error updating ticket config:', { guildId, error });
      res.status(500).json({ error: 'Failed to update ticket configuration' });
    }
  }),
);

// GET /guilds/:guildId/ticket-panels
guildsRouter.get('/:guildId/ticket-panels', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  try {
    const panels = await db.query('SELECT * FROM ticket_panels WHERE guild_id = $1 ORDER BY id', [guildId]);
    if (panels.rows.length === 0) {
      res.json([]);
      return;
    }
    const panelIds = panels.rows.map((p: any) => p.id);
    const cats = await db.query(
      'SELECT * FROM ticket_categories WHERE panel_id = ANY($1::int[]) ORDER BY panel_id, position',
      [panelIds],
    );
    const fields = await db.query(
      'SELECT * FROM ticket_form_fields WHERE category_id = ANY($1::int[]) ORDER BY category_id, position, id',
      [cats.rows.map((c: any) => c.id)],
    );
    const fieldsByCategory: Record<number, any[]> = {};
    for (const field of fields.rows) (fieldsByCategory[field.category_id] ??= []).push(field);
    // Group categories by panel_id
    const catsByPanel: Record<number, any[]> = {};
    for (const cat of cats.rows) {
      if (!catsByPanel[cat.panel_id]) catsByPanel[cat.panel_id] = [];
      catsByPanel[cat.panel_id].push({ ...cat, form_fields: fieldsByCategory[cat.id] || [] });
    }
    const result = panels.rows.map((p: any) => ({ ...p, categories: catsByPanel[p.id] || [] }));
    res.json(result);
  } catch (error) {
    logger.error('Error fetching ticket panels:', { guildId, error });
    res.status(500).json({ error: 'Failed to fetch ticket panels' });
  }
}));

// POST /guilds/:guildId/ticket-panels
guildsRouter.post('/:guildId/ticket-panels', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const { name, panel_type = 'buttons', category_open_id, category_closed_id,
            overflow_category_id, channel_name_template = '{type}-{number}' } = req.body;
    if (!name) { res.status(400).json({ error: 'name is required' }); return; }
    if (!['buttons', 'dropdown'].includes(panel_type)) { res.status(400).json({ error: 'Invalid panel_type' }); return; }
    try {
      const r = await db.query(
        `INSERT INTO ticket_panels (guild_id,name,panel_type,category_open_id,category_closed_id,overflow_category_id,channel_name_template)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [guildId, name, panel_type, category_open_id||null, category_closed_id||null, overflow_category_id||null, channel_name_template],
      );
      res.json(r.rows[0]);
    } catch (error) {
      logger.error('Error creating ticket panel:', { guildId, error });
      res.status(500).json({ error: 'Failed to create ticket panel' });
    }
  }),
);

// GET /guilds/:guildId/ticket-panels/:panelId
guildsRouter.get('/:guildId/ticket-panels/:panelId', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId, panelId } = req.params;
  try {
    const panel = await db.query('SELECT * FROM ticket_panels WHERE id=$1 AND guild_id=$2', [panelId, guildId]);
    if (!panel.rows[0]) { res.status(404).json({ error: 'Panel not found' }); return; }
    const cats = await db.query('SELECT * FROM ticket_categories WHERE panel_id=$1 ORDER BY position', [panelId]);
    const catIds = cats.rows.map((c: any) => c.id);
    const fieldsByCategory: Record<number, any[]> = {};
    if (catIds.length > 0) {
      const fields = await db.query(
        'SELECT * FROM ticket_form_fields WHERE category_id = ANY($1::int[]) ORDER BY category_id, position',
        [catIds],
      );
      for (const f of fields.rows) {
        if (!fieldsByCategory[f.category_id]) fieldsByCategory[f.category_id] = [];
        fieldsByCategory[f.category_id].push(f);
      }
    }
    const categoriesWithFields = cats.rows.map((cat: any) => ({
      ...cat,
      form_fields: fieldsByCategory[cat.id] || [],
    }));
    res.json({ ...panel.rows[0], categories: categoriesWithFields });
  } catch (error) {
    logger.error('Error fetching ticket panel:', { guildId, panelId, error });
    res.status(500).json({ error: 'Failed to fetch ticket panel' });
  }
}));

// PUT /guilds/:guildId/ticket-panels/:panelId
guildsRouter.put('/:guildId/ticket-panels/:panelId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, panelId } = req.params;
    const { name, description, panel_type, category_open_id, category_closed_id, overflow_category_id,
            channel_name_template } = req.body;
    if (panel_type !== undefined && !['buttons', 'dropdown'].includes(panel_type)) {
      res.status(400).json({ error: 'Invalid panel_type' });
      return;
    }
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 100)) {
      res.status(400).json({ error: 'Panel title must be 1–100 characters' });
      return;
    }
    if (description !== undefined && description !== null && (typeof description !== 'string' || description.length > 4000)) {
      res.status(400).json({ error: 'Panel description must be 4000 characters or fewer' });
      return;
    }
    // Only fields present in the body change; an empty value clears that field.
    const categoryFields = ['category_open_id', 'category_closed_id', 'overflow_category_id'] as const;
    for (const field of categoryFields) {
      const categoryId = req.body[field];
      if (!categoryId) continue;
      const error = await categoryError(String(categoryId), guildId);
      if (error) { res.status(400).json({ error }); return; }
    }
    const [setOpen, setClosed, setOverflow] = categoryFields.map(field => field in req.body);
    try {
      const r = await db.query(
        `UPDATE ticket_panels SET
           name=COALESCE($3,name), panel_type=COALESCE($4,panel_type),
           category_open_id=CASE WHEN $9 THEN $5 ELSE category_open_id END,
           category_closed_id=CASE WHEN $10 THEN $6 ELSE category_closed_id END,
           overflow_category_id=CASE WHEN $11 THEN $7 ELSE overflow_category_id END,
           channel_name_template=COALESCE($8,channel_name_template),
           description=CASE WHEN $13 THEN $12 ELSE description END
         WHERE id=$1 AND guild_id=$2 RETURNING *`,
        [panelId, guildId, typeof name === 'string' ? name.trim() : name, panel_type, category_open_id||null, category_closed_id||null, overflow_category_id||null,
          channel_name_template, setOpen, setClosed, setOverflow, description?.trim() || null, 'description' in req.body],
      );
      if (!r.rows[0]) { res.status(404).json({ error: 'Panel not found' }); return; }
      res.json(r.rows[0]);
    } catch (error) {
      logger.error('Error updating ticket panel:', { guildId, panelId, error });
      res.status(500).json({ error: 'Failed to update ticket panel' });
    }
  }),
);

// POST /guilds/:guildId/ticket-panels/:panelId/clone
// Copies the panel, its categories (roles, emoji, colour) and form questions in one
// transaction. The clone starts unsent and ungrouped.
guildsRouter.post('/:guildId/ticket-panels/:panelId/clone', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, panelId } = req.params;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const panelResult = await client.query(
        `INSERT INTO ticket_panels
           (guild_id, name, description, panel_type, category_open_id, category_closed_id,
            overflow_category_id, channel_name_template)
         SELECT guild_id, LEFT(name || ' (copy)', 100), description, panel_type, category_open_id,
                category_closed_id, overflow_category_id, channel_name_template
         FROM ticket_panels WHERE id = $1 AND guild_id = $2
         RETURNING *`,
        [panelId, guildId],
      );
      if (!panelResult.rows[0]) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'Panel not found' });
        return;
      }
      const clone = panelResult.rows[0];
      const sourceCategories = await client.query(
        'SELECT * FROM ticket_categories WHERE panel_id = $1 AND guild_id = $2 ORDER BY position, id',
        [panelId, guildId],
      );
      const categories = [];
      for (const cat of sourceCategories.rows) {
        const catResult = await client.query(
          `INSERT INTO ticket_categories
             (panel_id, guild_id, name, emoji, description, support_role_ids, observer_role_ids, position, button_style)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING *`,
          [clone.id, guildId, cat.name, cat.emoji, cat.description, cat.support_role_ids, cat.observer_role_ids,
            cat.position, cat.button_style],
        );
        const fields = await client.query(
          `INSERT INTO ticket_form_fields (category_id, label, placeholder, min_length, max_length, style, required, position)
           SELECT $1, label, placeholder, min_length, max_length, style, required, position
           FROM ticket_form_fields WHERE category_id = $2
           ORDER BY position, id
           RETURNING *`,
          [catResult.rows[0].id, cat.id],
        );
        categories.push({ ...catResult.rows[0], form_fields: fields.rows.sort((a, b) => a.position - b.position) });
      }
      await client.query('COMMIT');
      res.json({ ...clone, categories });
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error('Error cloning ticket panel:', { guildId, panelId, error });
      res.status(500).json({ error: 'Failed to clone panel' });
    } finally {
      client.release();
    }
  }),
);

// DELETE /guilds/:guildId/ticket-panels/:panelId
guildsRouter.delete('/:guildId/ticket-panels/:panelId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, panelId } = req.params;
    try {
      const r = await db.query('DELETE FROM ticket_panels WHERE id=$1 AND guild_id=$2 RETURNING id', [panelId, guildId]);
      if (!r.rows[0]) { res.status(404).json({ error: 'Panel not found' }); return; }
      res.json({ success: true });
    } catch (error) {
      logger.error('Error deleting ticket panel:', { guildId, panelId, error });
      res.status(500).json({ error: 'Failed to delete ticket panel' });
    }
  }),
);

// GET /api/guilds/:guildId/ticket-panel-groups
guildsRouter.get('/:guildId/ticket-panel-groups', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  const result = await db.query(
    `SELECT g.*,
       COALESCE(json_agg(p.* ORDER BY p.stack_position) FILTER (WHERE p.id IS NOT NULL), '[]') AS panels
     FROM ticket_panel_groups g
     LEFT JOIN ticket_panels p ON p.group_id = g.id
     WHERE g.guild_id = $1
     GROUP BY g.id
     ORDER BY g.id`,
    [guildId],
  );
  res.json(result.rows);
}));

// POST /api/guilds/:guildId/ticket-panel-groups
guildsRouter.post('/:guildId/ticket-panel-groups', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const { name } = req.body as { name: string };
    if (!name || !name.trim()) { res.status(400).json({ error: 'name is required' }); return; }
    const result = await db.query(
      `INSERT INTO ticket_panel_groups (guild_id, name) VALUES ($1, $2) RETURNING *`,
      [guildId, name.trim()],
    );
    res.status(201).json(result.rows[0]);
  }),
);

// PUT /api/guilds/:guildId/ticket-panel-groups/:groupId
guildsRouter.put('/:guildId/ticket-panel-groups/:groupId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, groupId } = req.params;
    const { name } = req.body as { name: string };
    if (!name || !name.trim()) { res.status(400).json({ error: 'name is required' }); return; }
    if (name.trim().length > 100) { res.status(400).json({ error: 'Group name must be 100 characters or fewer' }); return; }
    const result = await db.query(
      `UPDATE ticket_panel_groups SET name = $1 WHERE id = $2 AND guild_id = $3 RETURNING *`,
      [name.trim(), groupId, guildId],
    );
    if (result.rows.length === 0) { res.status(404).json({ error: 'Not found' }); return; }
    res.json(result.rows[0]);
  }),
);

// DELETE /api/guilds/:guildId/ticket-panel-groups/:groupId
guildsRouter.delete('/:guildId/ticket-panel-groups/:groupId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, groupId } = req.params;
    const checkResult = await db.query(
      `SELECT id FROM ticket_panel_groups WHERE id = $1 AND guild_id = $2`,
      [groupId, guildId],
    );
    if ((checkResult.rowCount ?? 0) === 0) { res.status(404).json({ error: 'Not found' }); return; }

    // Clear send state on panels before disbanding
    await db.query(
      `UPDATE ticket_panels SET panel_channel_id = NULL, panel_message_id = NULL WHERE group_id = $1`,
      [groupId],
    );

    // Delete group — FK ON DELETE SET NULL handles group_id on panels
    await db.query(
      `DELETE FROM ticket_panel_groups WHERE id = $1`,
      [groupId],
    );
    res.status(204).end();
  }),
);

// PUT /api/guilds/:guildId/ticket-panels/:panelId/group
guildsRouter.put('/:guildId/ticket-panels/:panelId/group', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, panelId } = req.params;
    const { group_id, stack_position } = req.body as { group_id: number | null; stack_position: number };

    if (group_id != null) {
      const groupCheck = await db.query(
        `SELECT id FROM ticket_panel_groups WHERE id = $1 AND guild_id = $2`,
        [group_id, guildId],
      );
      if (groupCheck.rows.length === 0) { res.status(404).json({ error: 'Group not found' }); return; }
    }

    const result = await db.query(
      `UPDATE ticket_panels SET group_id = $1, stack_position = $2 WHERE id = $3 AND guild_id = $4 RETURNING *`,
      [group_id ?? null, stack_position ?? 0, panelId, guildId],
    );
    if (result.rows.length === 0) { res.status(404).json({ error: 'Panel not found' }); return; }
    res.json(result.rows[0]);
  }),
);

// Discord button styles; categories store the name so the dashboard stays readable.
const BUTTON_STYLES: Record<string, number> = { primary: 1, secondary: 2, success: 3, danger: 4 };
const invalidButtonStyle = (style: unknown) => style !== undefined && !(typeof style === 'string' && style in BUTTON_STYLES);

function buildPanelComponents(panel: {
  id: number;
  panel_type: string;
  categories: Array<{ id: number; name: string; emoji: string | null; description: string | null; button_style?: string }> | null;
}): object[] {
  const cats = panel.categories ?? [];
  if (cats.length === 0) {
    return [{
      type: 1,
      components: [{
        type: 2,
        style: 2,
        label: 'Open Ticket',
        custom_id: `ticket_open:${panel.id}:0`,
      }],
    }];
  }
  if (panel.panel_type === 'dropdown') {
    return [{
      type: 1,
      components: [{
        type: 3,
        custom_id: `ticket_select:${panel.id}`,
        placeholder: 'Select a ticket type',
        options: cats.map(c => ({
          label: c.name,
          value: String(c.id),
          ...(c.emoji ? { emoji: parseEmoji(c.emoji) } : {}),
          ...(c.description ? { description: c.description } : {}),
        })),
      }],
    }];
  }
  // buttons: up to 5 per ActionRow
  const rows = [];
  for (let i = 0; i < cats.length; i += 5) {
    rows.push({
      type: 1,
      components: cats.slice(i, i + 5).map(c => ({
        type: 2,
        style: BUTTON_STYLES[c.button_style ?? 'primary'] ?? 1,
        label: c.name,
        custom_id: `ticket_open:${panel.id}:${c.id}`,
        ...(c.emoji ? { emoji: parseEmoji(c.emoji) } : {}),
      })),
    });
  }
  return rows;
}

class DiscordAPIError extends Error {
  constructor(public status: number, public body: string) {
    super(isChannelPermissionError(body) ? CHANNEL_MISSING_PERMISSIONS : `Discord API ${status}: ${body}`);
  }
}

async function discordSend(
  channelId: string,
  messageId: string | null,
  body: object,
): Promise<{ id: string; channel_id: string }> {
  const url = messageId
    ? `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`
    : `https://discord.com/api/v10/channels/${channelId}/messages`;
  const method = messageId ? 'PATCH' : 'POST';
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bot ${process.env.DISCORD_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new DiscordAPIError(res.status, err);
  }
  return res.json() as Promise<{ id: string; channel_id: string }>;
}

/**
 * Edit the previously posted message when re-sending to the same channel; otherwise
 * post a new one. A deleted message (404) falls back to posting instead of failing.
 */
async function sendOrUpdate(
  channelId: string,
  lastChannelId: string | null,
  lastMessageId: string | null,
  body: object,
): Promise<{ id: string; channel_id: string }> {
  if (lastMessageId && lastChannelId === channelId) {
    try {
      return await discordSend(channelId, lastMessageId, body);
    } catch (e) {
      if (!(e instanceof DiscordAPIError && e.status === 404)) throw e;
    }
  }
  return discordSend(channelId, null, body);
}

// POST /api/guilds/:guildId/ticket-panel-groups/:groupId/send
guildsRouter.post('/:guildId/ticket-panel-groups/:groupId/send', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 5, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, groupId } = req.params;
    const { channel_id } = req.body as { channel_id: string };
    if (!channel_id) { res.status(400).json({ error: 'channel_id is required' }); return; }

    // Verify channel belongs to this guild
    const channelErr = await channelError(channel_id, guildId);
    if (channelErr) { res.status(400).json({ error: channelErr }); return; }

    const groupResult = await db.query(
      `SELECT * FROM ticket_panel_groups WHERE id = $1 AND guild_id = $2`,
      [groupId, guildId],
    );
    if (groupResult.rows.length === 0) { res.status(404).json({ error: 'Group not found' }); return; }
    const group = groupResult.rows[0] as {
      id: number; name: string; last_channel_id: string | null; last_message_id: string | null;
    };

    const panelsResult = await db.query(
      `SELECT p.*, COALESCE(json_agg(c ORDER BY c.position) FILTER (WHERE c.id IS NOT NULL), '[]') AS categories
       FROM ticket_panels p
       LEFT JOIN ticket_categories c ON c.panel_id = p.id
       WHERE p.group_id = $1
       GROUP BY p.id
       ORDER BY p.stack_position`,
      [groupId],
    );
    if (panelsResult.rows.length === 0) { res.status(400).json({ error: 'Group has no panels' }); return; }

    const components = panelsResult.rows.flatMap(p => buildPanelComponents(p)).slice(0, 5);
    // Group name as the title; each panel's own title and description stacked in group order.
    const description = panelsResult.rows
      .map((p: { name: string; description: string | null }) => p.description ? `**${p.name}**\n${p.description}` : `**${p.name}**`)
      .join('\n\n')
      .slice(0, 4096);
    const emojis = await fetchGuildEmojis(guildId);
    const body = {
      embeds: [{ color: 5793266, title: resolveCustomEmojis(group.name, emojis), description: resolveCustomEmojis(description, emojis) }],
      components,
    };

    try {
      const message = await sendOrUpdate(channel_id, group.last_channel_id, group.last_message_id, body);

      await db.query(
        `UPDATE ticket_panel_groups SET last_channel_id = $1, last_message_id = $2 WHERE id = $3`,
        [message.channel_id, message.id, groupId],
      );
      await db.query(
        `UPDATE ticket_panels SET panel_channel_id = $1, panel_message_id = $2 WHERE group_id = $3`,
        [message.channel_id, message.id, groupId],
      );
      res.json({ channel_id: message.channel_id, message_id: message.id });
    } catch (e) {
      logger.error('Discord send failed:', e);
      if (e instanceof DiscordAPIError && e.status === 404) {
        await db.query(
          `UPDATE ticket_panel_groups SET last_message_id = NULL, last_channel_id = NULL WHERE id = $1`,
          [groupId],
        );
        await db.query(
          `UPDATE ticket_panels SET panel_message_id = NULL, panel_channel_id = NULL WHERE group_id = $1`,
          [groupId],
        );
      }
      res.status(502).json({ error: (e as Error).message });
    }
  }),
);

// POST /api/guilds/:guildId/ticket-panels/:panelId/send
guildsRouter.post('/:guildId/ticket-panels/:panelId/send', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 5, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, panelId } = req.params;
    const { channel_id } = req.body as { channel_id: string };
    if (!channel_id) { res.status(400).json({ error: 'channel_id is required' }); return; }

    // Verify channel belongs to this guild
    const channelErr = await channelError(channel_id, guildId);
    if (channelErr) { res.status(400).json({ error: channelErr }); return; }

    const panelResult = await db.query(
      `SELECT p.*, COALESCE(json_agg(c ORDER BY c.position) FILTER (WHERE c.id IS NOT NULL), '[]') AS categories
       FROM ticket_panels p
       LEFT JOIN ticket_categories c ON c.panel_id = p.id
       WHERE p.id = $1 AND p.guild_id = $2
       GROUP BY p.id`,
      [panelId, guildId],
    );
    if (panelResult.rows.length === 0) { res.status(404).json({ error: 'Panel not found' }); return; }
    const panel = panelResult.rows[0] as {
      id: number; name: string; description: string | null; panel_channel_id: string | null; panel_message_id: string | null;
      panel_type: string; categories: Array<{ id: number; name: string; emoji: string | null; description: string | null }>;
    };

    const components = buildPanelComponents(panel);
    const emojis = await fetchGuildEmojis(guildId);
    const body = {
      embeds: [{
        color: 5793266,
        title: resolveCustomEmojis(panel.name, emojis),
        description: resolveCustomEmojis(panel.description || 'Click a button below to open a ticket.', emojis),
      }],
      components,
    };

    try {
      const message = await sendOrUpdate(channel_id, panel.panel_channel_id, panel.panel_message_id, body);
      await db.query(
        `UPDATE ticket_panels SET panel_channel_id = $1, panel_message_id = $2 WHERE id = $3`,
        [message.channel_id, message.id, panelId],
      );
      res.json({ channel_id: message.channel_id, message_id: message.id });
    } catch (e) {
      logger.error('Discord send failed:', e);
      if (e instanceof DiscordAPIError && e.status === 404) {
        await db.query(
          `UPDATE ticket_panels SET panel_message_id = NULL, panel_channel_id = NULL WHERE id = $1`,
          [panelId],
        );
      }
      res.status(502).json({ error: (e as Error).message });
    }
  }),
);

// POST /guilds/:guildId/ticket-panels/:panelId/categories
guildsRouter.post('/:guildId/ticket-panels/:panelId/categories', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, panelId } = req.params;
    const { name, emoji, description, support_role_ids = [], observer_role_ids = [], button_style } = req.body;
    if (typeof emoji === 'string' && emoji.length > 100) { res.status(400).json({ error: 'Emoji is too long' }); return; }
    if (invalidButtonStyle(button_style)) { res.status(400).json({ error: 'Invalid button colour' }); return; }
    if (!name) { res.status(400).json({ error: 'name is required' }); return; }
    const normalizedSupportRoleIds = [...new Set(support_role_ids as string[])];
    const normalizedObserverRoleIds = [...new Set(observer_role_ids as string[])].filter(id => !normalizedSupportRoleIds.includes(id));
    // Validate role ID arrays
    const isValidSnowflake = (id: string) => /^\d{17,20}$/.test(id);
    if (!Array.isArray(support_role_ids) || normalizedSupportRoleIds.length > 10 || !normalizedSupportRoleIds.every(isValidSnowflake)) {
      res.status(400).json({ error: 'support_role_ids must be an array of up to 10 Discord snowflakes' });
      return;
    }
    if (!Array.isArray(observer_role_ids) || normalizedObserverRoleIds.length > 10 || !normalizedObserverRoleIds.every(isValidSnowflake)) {
      res.status(400).json({ error: 'observer_role_ids must be an array of up to 10 Discord snowflakes' });
      return;
    }
    try {
      const posResult = await db.query(
        'SELECT COALESCE(MAX(position),-1)+1 as next FROM ticket_categories WHERE panel_id=$1',
        [panelId],
      );
      const r = await db.query(
        `INSERT INTO ticket_categories (panel_id,guild_id,name,emoji,description,support_role_ids,observer_role_ids,position,button_style)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [panelId, guildId, name, emoji||null, description||null, normalizedSupportRoleIds, normalizedObserverRoleIds, posResult.rows[0].next,
          button_style ?? 'primary'],
      );
      res.json(r.rows[0]);
    } catch (error) {
      logger.error('Error creating ticket category:', { guildId, panelId, error });
      res.status(500).json({ error: 'Failed to create ticket category' });
    }
  }),
);

// PUT /guilds/:guildId/ticket-categories/:categoryId
guildsRouter.put('/:guildId/ticket-categories/:categoryId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, categoryId } = req.params;
    const { name, emoji, description, support_role_ids, observer_role_ids, position, button_style } = req.body;
    if (typeof emoji === 'string' && emoji.length > 100) { res.status(400).json({ error: 'Emoji is too long' }); return; }
    if (invalidButtonStyle(button_style)) { res.status(400).json({ error: 'Invalid button colour' }); return; }
    const normalizedSupportRoleIds = support_role_ids === undefined ? undefined : [...new Set(support_role_ids as string[])];
    const normalizedObserverRoleIds = observer_role_ids === undefined
      ? undefined
      : [...new Set(observer_role_ids as string[])].filter(id => !normalizedSupportRoleIds?.includes(id));
    // Validate role ID arrays if provided
    const isValidSnowflake = (id: string) => /^\d{17,20}$/.test(id);
    if (support_role_ids !== undefined) {
      if (!Array.isArray(support_role_ids) || normalizedSupportRoleIds!.length > 10 || !normalizedSupportRoleIds!.every(isValidSnowflake)) {
        res.status(400).json({ error: 'support_role_ids must be an array of up to 10 Discord snowflakes' });
        return;
      }
    }
    if (observer_role_ids !== undefined) {
      if (!Array.isArray(observer_role_ids) || normalizedObserverRoleIds!.length > 10 || !normalizedObserverRoleIds!.every(isValidSnowflake)) {
        res.status(400).json({ error: 'observer_role_ids must be an array of up to 10 Discord snowflakes' });
        return;
      }
    }
    try {
      const r = await db.query(
        `UPDATE ticket_categories SET
           name=COALESCE($3,name),
           emoji=CASE WHEN $9 THEN $4 ELSE emoji END,
           description=CASE WHEN $10 THEN $5 ELSE description END,
           support_role_ids=COALESCE($6,support_role_ids),
           observer_role_ids=COALESCE($7,observer_role_ids),
           position=COALESCE($8,position),
           button_style=COALESCE($11,button_style)
         WHERE id=$1 AND guild_id=$2 RETURNING *`,
        [categoryId, guildId, name, emoji||null, description||null, normalizedSupportRoleIds, normalizedObserverRoleIds, position,
          'emoji' in req.body, 'description' in req.body, button_style],
      );
      if (!r.rows[0]) { res.status(404).json({ error: 'Category not found' }); return; }
      res.json(r.rows[0]);
    } catch (error) {
      logger.error('Error updating ticket category:', { guildId, categoryId, error });
      res.status(500).json({ error: 'Failed to update ticket category' });
    }
  }),
);

// DELETE /guilds/:guildId/ticket-categories/:categoryId
guildsRouter.delete('/:guildId/ticket-categories/:categoryId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, categoryId } = req.params;
    try {
      const r = await db.query('DELETE FROM ticket_categories WHERE id=$1 AND guild_id=$2 RETURNING id', [categoryId, guildId]);
      if (!r.rows[0]) { res.status(404).json({ error: 'Category not found' }); return; }
      res.json({ success: true });
    } catch (error) {
      logger.error('Error deleting ticket category:', { guildId, categoryId, error });
      res.status(500).json({ error: 'Failed to delete ticket category' });
    }
  }),
);

// GET /guilds/:guildId/ticket-categories/:categoryId/form-fields
// Discord modal limits: question labels 45 characters, placeholders 100.
function formFieldLimitError(label: unknown, placeholder: unknown): string | null {
  if (typeof label === 'string' && label.length > 45) return 'Question must be 45 characters or fewer (Discord limit)';
  if (typeof placeholder === 'string' && placeholder.length > 100) return 'Placeholder must be 100 characters or fewer (Discord limit)';
  return null;
}

guildsRouter.get('/:guildId/ticket-categories/:categoryId/form-fields', requireAuth, requireGuildAccess,
  asyncHandler(async (req, res) => {
    const { guildId, categoryId } = req.params;
    try {
      const r = await db.query(
        `SELECT ff.* FROM ticket_form_fields ff
         JOIN ticket_categories tc ON ff.category_id = tc.id
         JOIN ticket_panels tp ON tc.panel_id = tp.id
         WHERE ff.category_id = $1 AND tp.guild_id = $2
         ORDER BY ff.position`,
        [categoryId, guildId],
      );
      res.json(r.rows);
    } catch (error) {
      logger.error('Error fetching form fields:', { guildId, categoryId, error });
      res.status(500).json({ error: 'Failed to fetch form fields' });
    }
  }),
);

// POST /guilds/:guildId/ticket-categories/:categoryId/form-fields
guildsRouter.post('/:guildId/ticket-categories/:categoryId/form-fields', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, categoryId } = req.params;
    try {
      // The category id is global; prove it belongs to this guild before any
      // read or write touches it.
      if (!(await findCategoryInGuild(categoryId, guildId))) {
        res.status(404).json({ error: 'Category not found' });
        return;
      }

      // Check count limit
      const countResult = await db.query('SELECT COUNT(*) FROM ticket_form_fields WHERE category_id=$1', [categoryId]);
      if (parseInt(countResult.rows[0].count) >= 5) {
        res.status(400).json({ error: 'Maximum 5 form fields per category (Discord modal limit)' });
        return;
      }
      const { label, placeholder, min_length = 0, max_length = 1024, style = 'short', required = true } = req.body;
      if (!label) { res.status(400).json({ error: 'label is required' }); return; }
      const limitError = formFieldLimitError(label, placeholder);
      if (limitError) { res.status(400).json({ error: limitError }); return; }
      const posResult = await db.query(
        'SELECT COALESCE(MAX(position),-1)+1 as next FROM ticket_form_fields WHERE category_id=$1',
        [categoryId],
      );
      const r = await db.query(
        `INSERT INTO ticket_form_fields (category_id,label,placeholder,min_length,max_length,style,required,position)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [categoryId, label, placeholder||null, min_length, max_length, style, required, posResult.rows[0].next],
      );
      res.json(r.rows[0]);
    } catch (error) {
      logger.error('Error creating form field:', { guildId, categoryId, error });
      res.status(500).json({ error: 'Failed to create form field' });
    }
  }),
);

// PUT /guilds/:guildId/ticket-form-fields/:fieldId
guildsRouter.put('/:guildId/ticket-form-fields/:fieldId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, fieldId } = req.params;
    const { label, placeholder, min_length, max_length, style, required, position } = req.body;
    const limitError = formFieldLimitError(label, placeholder);
    if (limitError) { res.status(400).json({ error: limitError }); return; }
    try {
      const r = await db.query(
        `UPDATE ticket_form_fields SET
           label=COALESCE($2,label), placeholder=CASE WHEN $10 THEN $3 ELSE placeholder END,
           min_length=COALESCE($4,min_length), max_length=COALESCE($5,max_length),
           style=COALESCE($6,style), required=COALESCE($7,required), position=COALESCE($8,position)
         WHERE id=$1
           AND category_id IN (
             SELECT tc.id FROM ticket_categories tc
             JOIN ticket_panels tp ON tc.panel_id = tp.id
             WHERE tp.guild_id = $9
           )
         RETURNING *`,
        [fieldId, label, placeholder||null, min_length, max_length, style, required, position, guildId, 'placeholder' in req.body],
      );
      if (!r.rows[0]) { res.status(404).json({ error: 'Field not found' }); return; }
      res.json(r.rows[0]);
    } catch (error) {
      logger.error('Error updating form field:', { guildId, fieldId, error });
      res.status(500).json({ error: 'Failed to update form field' });
    }
  }),
);

// DELETE /guilds/:guildId/ticket-form-fields/:fieldId
guildsRouter.delete('/:guildId/ticket-form-fields/:fieldId', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, fieldId } = req.params;
    try {
      const r = await db.query(
        `DELETE FROM ticket_form_fields
         WHERE id = $1
           AND category_id IN (
             SELECT tc.id FROM ticket_categories tc
             JOIN ticket_panels tp ON tc.panel_id = tp.id
             WHERE tp.guild_id = $2
           )
         RETURNING id`,
        [fieldId, guildId],
      );
      if (!r.rows[0]) { res.status(404).json({ error: 'Field not found' }); return; }
      res.json({ success: true });
    } catch (error) {
      logger.error('Error deleting form field:', { guildId, fieldId, error });
      res.status(500).json({ error: 'Failed to delete form field' });
    }
  }),
);

// GET /guilds/:guildId/tickets
guildsRouter.get('/:guildId/tickets', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  const status = req.query.status as string || 'open,claimed';
  const statuses = status.split(',').filter(s => ['open','claimed','closed'].includes(s));
  const panelId = req.query.panel_id;
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);

  let query = `SELECT t.*, tc.name as category_name, tp.name as panel_name
               FROM tickets t
               LEFT JOIN ticket_categories tc ON t.category_id = tc.id
               LEFT JOIN ticket_panels tp ON t.panel_id = tp.id
               WHERE t.guild_id = $1 AND t.status = ANY($2::text[])`;
  const params: any[] = [guildId, statuses];

  if (panelId) {
    query += ` AND t.panel_id = $${params.length + 1}`;
    params.push(panelId);
  }

  query += ` ORDER BY t.created_at DESC LIMIT $${params.length + 1}`;
  params.push(limit);

  try {
    const r = await db.query(query, params);
    res.json(r.rows);
  } catch (error) {
    logger.error('Error fetching tickets:', { guildId, error });
    res.status(500).json({ error: 'Failed to fetch tickets' });
  }
}));

// Copy settings from one guild to another (selective categories)
guildsRouter.post(
  '/:guildId/copy-from/:sourceGuildId',
  requireAuth,
  requireGuildAccess,  // checks :guildId (target)
  rateLimitByUser({ max: 3, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const authReq = req as AuthenticatedRequest;
    const targetGuildId = req.params.guildId;
    const { sourceGuildId } = req.params;
    const categories: string[] = Array.isArray(req.body?.categories) ? req.body.categories : [];

    const VALID = new Set(['general', 'moderation', 'commands', 'roles', 'tickets', 'automation']);
    const selected = categories.filter(c => VALID.has(c));

    if (selected.length === 0) {
      res.status(400).json({ error: 'Select at least one category to sync' });
      return;
    }
    if (targetGuildId === sourceGuildId) {
      res.status(400).json({ error: 'Cannot copy settings to the same server' });
      return;
    }
    if (!authReq.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    if (!(await userHasGuildAccess(authReq.user, sourceGuildId))) {
      res.status(403).json({ error: "You don't have permission to access the source server" });
      return;
    }

    const client = await db.connect();
    let syncedCount = 0;
    try {
      await client.query('BEGIN');

      // ── general / moderation (both live in guild_configs) ──────────────────
      if (selected.includes('general') || selected.includes('moderation')) {
        const srcCfg = await client.query(
          'SELECT config FROM guild_configs WHERE guild_id = $1',
          [sourceGuildId],
        );
        if (srcCfg.rows.length === 0) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'Source server has no configuration' });
          return;
        }
        const sourceConfig = srcCfg.rows[0].config as Record<string, any>;
        const selectedConfig: Record<string, any> = {};
        const selectedModules: Record<string, boolean> = {};

        if (selected.includes('general')) {
          for (const key of ['prefix', 'language', 'timezone', 'welcome', 'leveling']) {
            if (Object.prototype.hasOwnProperty.call(sourceConfig, key)) selectedConfig[key] = sourceConfig[key];
          }
          for (const key of ['welcome', 'leveling']) {
            if (typeof sourceConfig.modules?.[key] === 'boolean') selectedModules[key] = sourceConfig.modules[key];
          }
        }
        if (selected.includes('moderation')) {
          if (Object.prototype.hasOwnProperty.call(sourceConfig, 'moderation')) {
            selectedConfig.moderation = sourceConfig.moderation;
          }
          if (sourceConfig.automod && typeof sourceConfig.automod === 'object') {
            selectedConfig.automod = Object.fromEntries(
              ['enabled', 'antiSpam', 'wordFilter', 'linkFilter', 'capsFilter', 'ignoredChannels', 'ignoredRoles', 'exemptStaff']
                .filter(key => Object.prototype.hasOwnProperty.call(sourceConfig.automod, key))
                .map(key => [key, sourceConfig.automod[key]]),
            );
          }
          for (const key of ['moderation', 'automod']) {
            if (typeof sourceConfig.modules?.[key] === 'boolean') selectedModules[key] = sourceConfig.modules[key];
          }
        }
        if (Object.keys(selectedModules).length > 0) selectedConfig.modules = selectedModules;

        const validationResult = validationService.safeValidateConfig(
          validationService.GuildConfigSchema,
          selectedConfig,
        );
        if (!validationResult.success) {
          await client.query('ROLLBACK');
          res.status(400).json({
            error: 'Source server has invalid supported configuration',
            details: validationResult.error.errors,
          });
          return;
        }

        // ID stripping intentionally uses null for cleared persisted assignments.
        const cleaned = stripServerIds(validationResult.data) as Record<string, any>;
        if (cleaned.welcome) cleaned.welcome.autoRole = [];
        if (cleaned.leveling) {
          if (!['current', 'dm'].includes(cleaned.leveling.levelUpChannel)) cleaned.leveling.levelUpChannel = null;
          cleaned.leveling.ignoredChannels = [];
          cleaned.leveling.ignoredRoles = [];
          cleaned.leveling.xpMultipliers = [];
          cleaned.leveling.roleRewards = [];
        }
        if (cleaned.automod) {
          cleaned.automod.ignoredChannels = [];
          cleaned.automod.ignoredRoles = [];
        }
        await client.query(
          `INSERT INTO guild_configs (guild_id, config, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (guild_id) DO UPDATE SET
             config = (COALESCE(guild_configs.config, '{}'::jsonb) || ($2::jsonb - 'modules'))
               || jsonb_build_object(
                 'modules',
                 COALESCE(guild_configs.config -> 'modules', '{}'::jsonb)
                 || COALESCE($2::jsonb -> 'modules', '{}'::jsonb)
               ),
             updated_at = NOW()`,
          [targetGuildId, JSON.stringify(cleaned)],
        );
        syncedCount++;
        if (selected.includes('general') && selected.includes('moderation')) syncedCount++; // both selected → both count
      }

      // ── commands ───────────────────────────────────────────────────────────
      if (selected.includes('commands')) {
        const srcGroups = await client.query(
          'SELECT id, name, description, position FROM command_groups WHERE guild_id = $1 ORDER BY position',
          [sourceGuildId],
        );
        // DELETE target groups (group_id on custom_commands is ON DELETE SET NULL; explicit DELETE below handles commands)
        await client.query('DELETE FROM command_groups WHERE guild_id = $1', [targetGuildId]);

        const groupIdMap = new Map<number, number>();
        for (const g of srcGroups.rows) {
          const ins = await client.query(
            `INSERT INTO command_groups
               (guild_id, name, description, allowed_roles, allowed_channels, ignore_roles, ignore_channels, position)
             VALUES ($1, $2, $3, '{}', '{}', '{}', '{}', $4)
             RETURNING id`,
            [targetGuildId, g.name, g.description, g.position],
          );
          groupIdMap.set(g.id as number, ins.rows[0].id as number);
        }

        const srcCmds = await client.query(
          `SELECT name, response, embed_response, embed_color, cooldown, delete_command,
                  created_by, trigger_type, group_id, responses, interval_cron,
                  reaction_emoji, reaction_type, case_sensitive, trigger_on_edit,
                  enabled, cembed_response, description
           FROM custom_commands WHERE guild_id = $1`,
          [sourceGuildId],
        );
        await client.query('DELETE FROM custom_commands WHERE guild_id = $1', [targetGuildId]);

        if (srcCmds.rows.length > 0) {
          const cols = {
            guildIds: [] as string[],
            names: [] as string[],
            responses: [] as (string | null)[],
            embedResponses: [] as (boolean | null)[],
            embedColors: [] as (string | null)[],
            cooldowns: [] as (number | null)[],
            deleteCommands: [] as (boolean | null)[],
            createdBys: [] as (string | null)[],
            triggerTypes: [] as (string | null)[],
            groupIds: [] as (number | null)[],
            responsesJson: [] as (unknown)[],
            intervalCrons: [] as (string | null)[],
            reactionEmojis: [] as (string | null)[],
            reactionTypes: [] as (string | null)[],
            caseSensitives: [] as (boolean | null)[],
            triggerOnEdits: [] as (boolean | null)[],
            enableds: [] as (boolean | null)[],
            cembedResponses: [] as (boolean | null)[],
            descriptions: [] as (string | null)[],
          };
          for (const c of srcCmds.rows) {
            cols.guildIds.push(targetGuildId);
            cols.names.push(c.name);
            cols.responses.push(c.response);
            cols.embedResponses.push(c.embed_response);
            cols.embedColors.push(c.embed_color);
            cols.cooldowns.push(c.cooldown);
            cols.deleteCommands.push(c.delete_command);
            cols.createdBys.push(c.created_by);
            cols.triggerTypes.push(c.trigger_type);
            cols.groupIds.push(c.group_id != null ? (groupIdMap.get(c.group_id) ?? null) : null);
            cols.responsesJson.push(c.responses);
            cols.intervalCrons.push(c.interval_cron);
            cols.reactionEmojis.push(c.reaction_emoji);
            cols.reactionTypes.push(c.reaction_type);
            cols.caseSensitives.push(c.case_sensitive);
            cols.triggerOnEdits.push(c.trigger_on_edit);
            cols.enableds.push(c.enabled);
            cols.cembedResponses.push(c.cembed_response);
            cols.descriptions.push(c.description);
          }
          await client.query(
            `INSERT INTO custom_commands
               (guild_id, name, response, embed_response, embed_color,
                allowed_roles, allowed_channels, cooldown, delete_command, created_by, uses,
                trigger_type, group_id, responses, interval_cron,
                interval_channel_id, interval_next_run,
                reaction_message_id, reaction_channel_id,
                reaction_emoji, reaction_type,
                case_sensitive, trigger_on_edit, enabled, cembed_response, description)
             SELECT
               unnest($1::text[]), unnest($2::text[]), unnest($3::text[]),
               unnest($4::bool[]), unnest($5::text[]),
               '{}', '{}',
               unnest($6::int[]), unnest($7::bool[]), unnest($8::text[]), 0,
               unnest($9::text[]), unnest($10::int[]), unnest($11::jsonb[]), unnest($12::text[]),
               NULL, NULL, NULL, NULL,
               unnest($13::text[]), unnest($14::text[]),
               unnest($15::bool[]), unnest($16::bool[]), unnest($17::bool[]),
               unnest($18::bool[]), unnest($19::text[])`,
            [
              cols.guildIds, cols.names, cols.responses,
              cols.embedResponses, cols.embedColors,
              cols.cooldowns, cols.deleteCommands, cols.createdBys,
              cols.triggerTypes, cols.groupIds, cols.responsesJson.map(v => JSON.stringify(v)),
              cols.intervalCrons, cols.reactionEmojis, cols.reactionTypes,
              cols.caseSensitives, cols.triggerOnEdits, cols.enableds,
              cols.cembedResponses, cols.descriptions,
            ],
          );
        }
        syncedCount++;
      }

      // ── roles ──────────────────────────────────────────────────────────────
      if (selected.includes('roles')) {
        await client.query('DELETE FROM auto_roles WHERE guild_id = $1', [targetGuildId]);
        const rolesIns = await client.query(
          `INSERT INTO auto_roles (guild_id, role_id, delay_minutes, include_bots)
           SELECT $2, role_id, delay_minutes, include_bots
           FROM auto_roles WHERE guild_id = $1`,
          [sourceGuildId, targetGuildId],
        );
        if (rolesIns.rowCount && rolesIns.rowCount > 0) syncedCount++;
      }

      // ── tickets ────────────────────────────────────────────────────────────
      if (selected.includes('tickets')) {
        let ticketRows = 0;

        // ticket_config (flat, one row per guild)
        const srcTktCfg = await client.query(
          'SELECT transcript_channel_id, max_tickets_per_user, auto_close_hours, welcome_message FROM ticket_config WHERE guild_id = $1',
          [sourceGuildId],
        );
        if (srcTktCfg.rows.length > 0) {
          const tc = srcTktCfg.rows[0];
          await client.query(
            `INSERT INTO ticket_config (guild_id, transcript_channel_id, max_tickets_per_user, auto_close_hours, welcome_message)
             VALUES ($1, NULL, $2, $3, $4)
             ON CONFLICT (guild_id) DO UPDATE
               SET transcript_channel_id = NULL,
                   max_tickets_per_user = $2,
                   auto_close_hours = $3,
                   welcome_message = $4`,
            [targetGuildId, tc.max_tickets_per_user, tc.auto_close_hours, tc.welcome_message],
          );
          ticketRows++;
        }

        // ticket_panel_groups → ticket_panels → ticket_categories → ticket_form_fields
        const srcPanelGroups = await client.query(
          'SELECT id, name FROM ticket_panel_groups WHERE guild_id = $1',
          [sourceGuildId],
        );
        await client.query('DELETE FROM ticket_panel_groups WHERE guild_id = $1', [targetGuildId]);
        await client.query('DELETE FROM ticket_panels WHERE guild_id = $1', [targetGuildId]);

        const panelGroupIdMap = new Map<number, number>();
        for (const pg of srcPanelGroups.rows) {
          const ins = await client.query(
            `INSERT INTO ticket_panel_groups (guild_id, name, last_channel_id, last_message_id)
             VALUES ($1, $2, NULL, NULL) RETURNING id`,
            [targetGuildId, pg.name],
          );
          panelGroupIdMap.set(pg.id as number, ins.rows[0].id as number);
          ticketRows++;
        }

        const srcPanels = await client.query(
          `SELECT id, name, description, panel_type, group_id, stack_position, channel_name_template
           FROM ticket_panels WHERE guild_id = $1`,
          [sourceGuildId],
        );
        const panelIdMap = new Map<number, number>();
        for (const p of srcPanels.rows) {
          const newGroupId = p.group_id != null ? (panelGroupIdMap.get(p.group_id) ?? null) : null;
          const ins = await client.query(
            `INSERT INTO ticket_panels
               (guild_id, name, description, panel_type, group_id, stack_position,
                panel_channel_id, panel_message_id,
                category_open_id, category_closed_id, overflow_category_id,
                channel_name_template)
             VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, NULL, NULL, NULL, $7)
             RETURNING id`,
            [targetGuildId, p.name, p.description, p.panel_type, newGroupId, p.stack_position, p.channel_name_template],
          );
          panelIdMap.set(p.id as number, ins.rows[0].id as number);
          ticketRows++;
        }

        const srcCats = await client.query(
          `SELECT id, panel_id, name, emoji, description, support_role_ids, observer_role_ids, position, button_style
           FROM ticket_categories WHERE guild_id = $1`,
          [sourceGuildId],
        );
        const categoryIdMap = new Map<number, number>();
        for (const cat of srcCats.rows) {
          const newPanelId = panelIdMap.get(cat.panel_id) ?? null;
          const ins = await client.query(
            `INSERT INTO ticket_categories
               (panel_id, guild_id, name, emoji, description, support_role_ids, observer_role_ids, position, button_style)
             VALUES ($1, $2, $3, $4, $5, '{}', '{}', $6, $7)
             RETURNING id`,
            [newPanelId, targetGuildId, cat.name, cat.emoji, cat.description, cat.position, cat.button_style],
          );
          categoryIdMap.set(cat.id as number, ins.rows[0].id as number);
          ticketRows++;
        }

        const srcFields = await client.query(
          `SELECT tf.category_id, tf.label, tf.placeholder, tf.min_length, tf.max_length, tf.style, tf.required, tf.position
           FROM ticket_form_fields tf
           JOIN ticket_categories tc ON tc.id = tf.category_id
           WHERE tc.guild_id = $1`,
          [sourceGuildId],
        );
        if (srcFields.rows.length > 0) {
          const fCatIds: number[] = [];
          const fLabels: string[] = [];
          const fPlaceholders: (string | null)[] = [];
          const fMinLengths: (number | null)[] = [];
          const fMaxLengths: (number | null)[] = [];
          const fStyles: (string | null)[] = [];
          const fRequireds: boolean[] = [];
          const fPositions: number[] = [];
          for (const f of srcFields.rows) {
            fCatIds.push(categoryIdMap.get(f.category_id) ?? f.category_id);
            fLabels.push(f.label);
            fPlaceholders.push(f.placeholder);
            fMinLengths.push(f.min_length);
            fMaxLengths.push(f.max_length);
            fStyles.push(f.style);
            fRequireds.push(f.required);
            fPositions.push(f.position);
          }
          await client.query(
            `INSERT INTO ticket_form_fields
               (category_id, label, placeholder, min_length, max_length, style, required, position)
             SELECT
               unnest($1::int[]), unnest($2::text[]), unnest($3::text[]),
               unnest($4::int[]), unnest($5::int[]), unnest($6::text[]),
               unnest($7::bool[]), unnest($8::int[])`,
            [fCatIds, fLabels, fPlaceholders, fMinLengths, fMaxLengths, fStyles, fRequireds, fPositions],
          );
          ticketRows++;
        }

        if (ticketRows > 0) syncedCount++;
      }

      // ── automation ─────────────────────────────────────────────────────────
      if (selected.includes('automation')) {
        await client.query('DELETE FROM scheduled_messages WHERE guild_id = $1', [targetGuildId]);
        const smIns = await client.query(
          `INSERT INTO scheduled_messages
             (guild_id, channel_id, message, cron_expression, interval_minutes, next_run, enabled, created_by)
           SELECT $2, channel_id, message, cron_expression, interval_minutes, next_run, enabled, created_by
           FROM scheduled_messages WHERE guild_id = $1`,
          [sourceGuildId, targetGuildId],
        );

        await client.query('DELETE FROM auto_delete_channels WHERE guild_id = $1', [targetGuildId]);
        const adcIns = await client.query(
          `INSERT INTO auto_delete_channels
             (guild_id, channel_id, max_age_hours, max_messages, exempt_roles, enabled)
           SELECT $2, channel_id, max_age_hours, max_messages, '{}', enabled
           FROM auto_delete_channels WHERE guild_id = $1
           ON CONFLICT (guild_id, channel_id) DO NOTHING`,
          [sourceGuildId, targetGuildId],
        );
        if ((smIns.rowCount ?? 0) + (adcIns.rowCount ?? 0) > 0) syncedCount++;
      }

      await client.query('COMMIT');
      const cacheInvalidated = await invalidateGuildConfigCache(targetGuildId);
      logger.info('Guild config copied', {
        sourceGuildId, targetGuildId, userId: authReq.user!.id, selected, syncedCount,
      });
      res.json(withCacheWarning({ syncedCount }, cacheInvalidated));
    } catch (error) {
      await client.query('ROLLBACK');
      const msg = error instanceof Error ? error.message : String(error);
      logger.error('Error copying guild config:', { sourceGuildId, targetGuildId, error: msg });
      res.status(500).json({ error: msg });
    } finally {
      client.release();
    }
  }),
);

// GET /api/guilds/:guildId/roles — returns all guild roles (for dashboard access dropdown)
guildsRouter.get('/:guildId/roles', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  const token = process.env.DISCORD_TOKEN;
  if (!token) {
    res.status(500).json({ error: 'Bot token not configured' });
    return;
  }

  try {
    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/roles`, {
      headers: { Authorization: `Bot ${token}` },
    });

    if (!response.ok) {
      res.status(response.status).json({ error: 'Failed to fetch guild roles' });
      return;
    }

    const roles = await response.json() as { id: string; name: string; color: number; position: number }[];

    const sorted = roles
      .filter(r => r.name !== '@everyone')
      .sort((a, b) => b.position - a.position)
      .map(r => ({ id: r.id, name: r.name, color: r.color }));

    res.json(sorted);
  } catch (error) {
    logger.error('Error fetching guild roles:', error);
    res.status(500).json({ error: 'Failed to fetch guild roles' });
  }
}));

// GET /api/guilds/:guildId/channels — returns text channels for dropdowns
// GET /guilds/:guildId/emojis — the server's custom emoji, formatted as Discord expects them in text.
guildsRouter.get('/:guildId/emojis', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/emojis`, { headers: botAuth() });
  if (!response.ok) { res.status(502).json({ error: 'Failed to fetch server emojis' }); return; }
  const emojis = await response.json() as { id: string; name: string; animated?: boolean; available?: boolean }[];
  res.json(emojis
    .filter(e => e.available !== false)
    .map(e => ({ id: e.id, name: e.name, animated: !!e.animated, value: `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>` })));
}));

guildsRouter.get('/:guildId/channels', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  const token = process.env.DISCORD_TOKEN;
  if (!token) {
    res.status(500).json({ error: 'Bot token not configured' });
    return;
  }
  try {
    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/channels`, {
      headers: { Authorization: `Bot ${token}` },
    });
    if (!response.ok) {
      res.status(response.status).json({ error: 'Failed to fetch channels' });
      return;
    }
    const all = await response.json() as { id: string; name: string; type: number; position: number; parent_id: string | null }[];
    // Type 0 = text channel, type 5 = announcement channel
    const text = all
      .filter(c => c.type === 0 || c.type === 5)
      .sort((a, b) => a.position - b.position)
      .map(c => ({ id: c.id, name: c.name, parent_id: c.parent_id }));
    res.json(text);
  } catch (error) {
    logger.error('Error fetching guild channels:', error);
    res.status(500).json({ error: 'Failed to fetch guild channels' });
  }
}));

// ---------------------------------------------------------------------------
// Reaction roles
// Mirrors what /reactionrole does in the bot: post an embed with components
// whose custom_ids (rr_<roleId>, rr_select) the bot's buttonInteraction handler
// already understands. Only buttons/dropdown are offered — the bot has no
// reactionAdd handler for reaction_roles, so the 'reactions' type is dead.
// ---------------------------------------------------------------------------

const botAuth =() => ({ Authorization: `Bot ${process.env.DISCORD_TOKEN}` });

async function replaceRoleRows(
  guildId: string,
  channelId: string,
  newMessageId: string,
  oldMessageId: string | null,
  roles: ReactionRoleEntry[],
) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (oldMessageId) await client.query('DELETE FROM reaction_roles WHERE message_id = $1', [oldMessageId]);
    await client.query('DELETE FROM reaction_roles WHERE message_id = $1', [newMessageId]);
    for (const r of roles) {
      await client.query(
        `INSERT INTO reaction_roles (guild_id, channel_id, message_id, emoji, role_id, label)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [guildId, channelId, newMessageId, r.emoji, r.role_id, r.label],
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// GET /api/guilds/:guildId/reaction-roles
guildsRouter.get('/:guildId/reaction-roles', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const result = await db.query(
    `SELECT m.id, m.channel_id, m.message_id, m.title, m.description, m.color, m.type,
            CASE WHEN m.message_id IS NULL THEN COALESCE(m.draft_roles, '[]'::jsonb)
            ELSE COALESCE(
              jsonb_agg(jsonb_build_object('role_id', r.role_id, 'emoji', r.emoji, 'label', r.label) ORDER BY r.id)
              FILTER (WHERE r.id IS NOT NULL), '[]'::jsonb
            ) END AS roles
     FROM reaction_role_messages m
     LEFT JOIN reaction_roles r ON r.message_id = m.message_id
     WHERE m.guild_id = $1
     GROUP BY m.id
     ORDER BY m.id`,
    [req.params.guildId],
  );
  res.json(result.rows);
}));

// POST /api/guilds/:guildId/reaction-roles — post a new message and store it
guildsRouter.post('/:guildId/reaction-roles', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 10, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const parsed = reactionRoleBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0].message }); return; }
    const body = parsed.data;

    const channelErr = await channelError(body.channel_id, guildId);
    if (channelErr) { res.status(400).json({ error: channelErr }); return; }
    const roleError = await unassignableRoleError(guildId, body.roles.map(r => r.role_id));
    if (roleError) { res.status(400).json({ error: roleError }); return; }

    try {
      const emojis = await fetchGuildEmojis(guildId);
      const text = { ...body, title: resolveCustomEmojis(body.title, emojis), description: resolveCustomEmojis(body.description, emojis) };
      const message = await discordSend(body.channel_id, null, buildReactionRoleMessage(text, body.roles));
      const inserted = await db.query(
        `INSERT INTO reaction_role_messages (guild_id, channel_id, message_id, title, description, color, type)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [guildId, message.channel_id, message.id, body.title, body.description, body.color, body.type],
      );
      await replaceRoleRows(guildId, message.channel_id, message.id, null, body.roles);
      res.json({ id: inserted.rows[0].id, message_id: message.id, channel_id: message.channel_id });
    } catch (e) {
      logger.error('Reaction role create failed:', e);
      res.status(502).json({ error: (e as Error).message });
    }
  }),
);

// POST /api/guilds/:guildId/reaction-roles/drafts — save without posting
guildsRouter.post('/:guildId/reaction-roles/drafts', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 30, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const parsed = reactionRoleDraftBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0].message }); return; }
    const d = parsed.data;
    const result = await db.query(
      `INSERT INTO reaction_role_messages (guild_id, channel_id, message_id, title, description, color, type, draft_roles)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, $7) RETURNING id`,
      [req.params.guildId, d.channel_id || null, d.title, d.description, d.color, d.type, JSON.stringify(d.roles)],
    );
    res.status(201).json({ id: result.rows[0].id });
  }),
);

// PUT /api/guilds/:guildId/reaction-roles/drafts/:id — update an unposted draft
guildsRouter.put('/:guildId/reaction-roles/drafts/:id', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 60, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const parsed = reactionRoleDraftBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0].message }); return; }
    const d = parsed.data;
    const result = await db.query(
      `UPDATE reaction_role_messages
       SET channel_id = $3, title = $4, description = $5, color = $6, type = $7, draft_roles = $8
       WHERE id = $1 AND guild_id = $2 AND message_id IS NULL
       RETURNING id`,
      [req.params.id, req.params.guildId, d.channel_id || null, d.title, d.description, d.color, d.type, JSON.stringify(d.roles)],
    );
    if (!result.rows[0]) { res.status(404).json({ error: 'Draft not found (it may already be posted)' }); return; }
    res.json({ id: result.rows[0].id });
  }),
);

// PATCH /api/guilds/:guildId/reaction-roles/:id — edit in place, or repost if the
// channel changed or the message was deleted in Discord
guildsRouter.patch('/:guildId/reaction-roles/:id', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, id } = req.params;
    const parsed = reactionRoleBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0].message }); return; }
    const body = parsed.data;

    const existing = await db.query(
      'SELECT * FROM reaction_role_messages WHERE id = $1 AND guild_id = $2',
      [id, guildId],
    );
    if (existing.rows.length === 0) { res.status(404).json({ error: 'Message not found' }); return; }
    const row = existing.rows[0] as { channel_id: string | null; message_id: string | null };

    const channelErr = await channelError(body.channel_id, guildId);
    if (channelErr) { res.status(400).json({ error: channelErr }); return; }
    const roleError = await unassignableRoleError(guildId, body.roles.map(r => r.role_id));
    if (roleError) { res.status(400).json({ error: roleError }); return; }

    const emojis = await fetchGuildEmojis(guildId);
    const payload = buildReactionRoleMessage(
      { ...body, title: resolveCustomEmojis(body.title, emojis), description: resolveCustomEmojis(body.description, emojis) },
      body.roles,
    );
    const movedChannel = row.channel_id !== body.channel_id;

    try {
      let message: { id: string; channel_id: string };
      if (!row.message_id || !row.channel_id) {
        // A draft being posted for the first time.
        message = await discordSend(body.channel_id, null, payload);
      } else if (movedChannel) {
        message = await discordSend(body.channel_id, null, payload);
        await deleteDiscordMessage(row.channel_id, row.message_id);
      } else {
        try {
          message = await discordSend(row.channel_id, row.message_id, payload);
        } catch (e) {
          // Someone deleted the message in Discord — post a fresh one.
          if (e instanceof DiscordAPIError && e.status === 404) {
            message = await discordSend(body.channel_id, null, payload);
          } else {
            throw e;
          }
        }
      }

      await db.query(
        `UPDATE reaction_role_messages
         SET channel_id = $1, message_id = $2, title = $3, description = $4, color = $5, type = $6, draft_roles = NULL
         WHERE id = $7`,
        [message.channel_id, message.id, body.title, body.description, body.color, body.type, id],
      );
      await replaceRoleRows(guildId, message.channel_id, message.id, row.message_id, body.roles);
      res.json({ id: Number(id), message_id: message.id, channel_id: message.channel_id });
    } catch (e) {
      logger.error('Reaction role update failed:', e);
      res.status(502).json({ error: (e as Error).message });
    }
  }),
);

// DELETE /api/guilds/:guildId/reaction-roles/:id
guildsRouter.delete('/:guildId/reaction-roles/:id', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const { guildId, id } = req.params;
  const existing = await db.query(
    'DELETE FROM reaction_role_messages WHERE id = $1 AND guild_id = $2 RETURNING channel_id, message_id',
    [id, guildId],
  );
  if (existing.rows.length === 0) { res.status(404).json({ error: 'Message not found' }); return; }
  const { channel_id, message_id } = existing.rows[0];
  if (message_id) {
    await db.query('DELETE FROM reaction_roles WHERE message_id = $1', [message_id]);
    await deleteDiscordMessage(channel_id, message_id);
  }
  res.json({ success: true });
}));

// Best-effort: the message may already be gone.
async function deleteDiscordMessage(channelId: string, messageId: string) {
  try {
    await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`, {
      method: 'DELETE',
      headers: botAuth(),
    });
  } catch (e) {
    logger.warn('Could not delete Discord message:', e);
  }
}

// ---------------------------------------------------------------------------
// Auto roles — table consumed by the bot's guildMemberAdd handler.
// ---------------------------------------------------------------------------

const SNOWFLAKE = /^\d{17,20}$/;

const autoRolesBody = z.object({
  roles: z.array(z.object({
    role_id: z.string().regex(SNOWFLAKE),
    delay_minutes: z.number().int().min(0).max(10080), // up to 7 days
    include_bots: z.boolean(),
  })).max(50),
});

guildsRouter.get('/:guildId/auto-roles', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const result = await db.query(
    'SELECT role_id, delay_minutes, include_bots FROM auto_roles WHERE guild_id = $1 ORDER BY id',
    [req.params.guildId],
  );
  res.json(result.rows);
}));

// Replace the whole set — simplest correct semantics for a small config list.
guildsRouter.put('/:guildId/auto-roles', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const parsed = autoRolesBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0].message }); return; }

    const roles = parsed.data.roles;
    if (new Set(roles.map(r => r.role_id)).size !== roles.length) {
      res.status(400).json({ error: 'The same role is listed twice' }); return;
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM auto_roles WHERE guild_id = $1', [guildId]);
      for (const r of roles) {
        await client.query(
          `INSERT INTO auto_roles (guild_id, role_id, delay_minutes, include_bots)
           VALUES ($1, $2, $3, $4)`,
          [guildId, r.role_id, r.delay_minutes, r.include_bots],
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ success: true });
  }),
);

// ---------------------------------------------------------------------------
// Scheduled messages — polled by the bot's SchedulerService (interval-based).
// ---------------------------------------------------------------------------

const scheduledMessageBody = z.object({
  channel_id: z.string().regex(SNOWFLAKE),
  message: z.string().trim().min(1).max(2000),
  embed: z.boolean().default(false),
  embed_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  interval_minutes: z.number().int().min(5).max(60 * 24 * 30), // 5 min .. 30 days
  enabled: z.boolean().default(true),
});

guildsRouter.get('/:guildId/scheduled-messages', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const result = await db.query(
    `SELECT id, channel_id, message, embed, embed_color, interval_minutes,
            next_run, last_run, enabled
     FROM scheduled_messages WHERE guild_id = $1 ORDER BY id`,
    [req.params.guildId],
  );
  res.json(result.rows);
}));

guildsRouter.post('/:guildId/scheduled-messages', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId } = req.params;
    const parsed = scheduledMessageBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0].message }); return; }
    const b = parsed.data;
    const channelErr = await channelError(b.channel_id, guildId);
    if (channelErr) { res.status(400).json({ error: channelErr }); return; }

    // First send happens one interval from now.
    const nextRun = new Date(Date.now() + b.interval_minutes * 60 * 1000);
    const result = await db.query(
      `INSERT INTO scheduled_messages
         (guild_id, channel_id, message, embed, embed_color, interval_minutes, next_run, enabled, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [guildId, b.channel_id, b.message, b.embed, b.embed_color ?? null,
        b.interval_minutes, nextRun, b.enabled, (req as AuthenticatedRequest).user!.id],
    );
    res.json({ id: result.rows[0].id });
  }),
);

guildsRouter.patch('/:guildId/scheduled-messages/:id', requireAuth, requireGuildAccess,
  rateLimitByGuild({ max: 30, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, id } = req.params;
    const parsed = scheduledMessageBody.partial().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0].message }); return; }
    const b = parsed.data;
    const channelErr = b.channel_id ? await channelError(b.channel_id, guildId) : null;
    if (channelErr) { res.status(400).json({ error: channelErr }); return; }

    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(b)) {
      sets.push(`${k} = $${sets.length + 1}`);
      vals.push(v);
    }
    // Changing the interval reschedules the next run so it takes effect promptly.
    if (b.interval_minutes != null) {
      sets.push(`next_run = $${sets.length + 1}`);
      vals.push(new Date(Date.now() + b.interval_minutes * 60 * 1000));
    }
    if (sets.length === 0) { res.status(400).json({ error: 'No fields to update' }); return; }

    vals.push(id, guildId);
    const result = await db.query(
      `UPDATE scheduled_messages SET ${sets.join(', ')}
       WHERE id = $${vals.length - 1} AND guild_id = $${vals.length} RETURNING id`,
      vals,
    );
    if (result.rows.length === 0) { res.status(404).json({ error: 'Not found' }); return; }
    res.json({ success: true });
  }),
);

guildsRouter.delete('/:guildId/scheduled-messages/:id', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const result = await db.query(
    'DELETE FROM scheduled_messages WHERE id = $1 AND guild_id = $2 RETURNING id',
    [req.params.id, req.params.guildId],
  );
  if (result.rows.length === 0) { res.status(404).json({ error: 'Not found' }); return; }
  res.json({ success: true });
}));

// ---------------------------------------------------------------------------
// Temp bans — created by /tempban, expired by SchedulerService.checkTempBans.
// This route lists active bans and lets a mod lift one early.
// ---------------------------------------------------------------------------

guildsRouter.get('/:guildId/temp-bans', requireAuth, requireGuildAccess, asyncHandler(async (req, res) => {
  const result = await db.query(
    `SELECT id, user_id, moderator_id, reason, unban_at, created_at
     FROM temp_bans WHERE guild_id = $1 AND unbanned = false
     ORDER BY unban_at`,
    [req.params.guildId],
  );
  const users = await resolveUsers(result.rows.flatMap(r => [r.user_id, r.moderator_id]));
  const rows = result.rows.map(r => ({
    ...r,
    username: users[r.user_id]?.username ?? `Unknown (${r.user_id})`,
    user_avatar: users[r.user_id]?.avatar ?? null,
    moderator_name: users[r.moderator_id]?.username ?? `Unknown (${r.moderator_id})`,
  }));
  res.json(rows);
}));

// Lift a temp ban early: unban in Discord, then mark resolved.
guildsRouter.delete('/:guildId/temp-bans/:id', requireAuth, requireGuildAdmin,
  rateLimitByGuild({ max: 20, windowSeconds: 60 }),
  asyncHandler(async (req, res) => {
    const { guildId, id } = req.params;
    const found = await db.query(
      'SELECT user_id FROM temp_bans WHERE id = $1 AND guild_id = $2 AND unbanned = false',
      [id, guildId],
    );
    if (found.rows.length === 0) { res.status(404).json({ error: 'Not found' }); return; }

    const del = await fetch(
      `https://discord.com/api/v10/guilds/${guildId}/bans/${found.rows[0].user_id}`,
      { method: 'DELETE', headers: { ...botAuth(), 'X-Audit-Log-Reason': 'Temp ban lifted from dashboard' } },
    );
    // 404 = already unbanned in Discord; treat as success and reconcile our row.
    if (!del.ok && del.status !== 404) {
      res.status(502).json({ error: `Discord unban failed (${del.status})` }); return;
    }
    await db.query('UPDATE temp_bans SET unbanned = true WHERE id = $1', [id]);
    res.json({ success: true });
  }),
);
