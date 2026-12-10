import { Router } from 'express';
import { z } from 'zod';
import Handlebars from 'handlebars';
import { isSafeCustomCommandRegex } from '@wall-e/shared';
import { db } from '../db/index.js';
import { redis } from '../redis.js';
import { requireAuth, requireGuildAccess, type AuthenticatedRequest } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { patchSchema } from '../utils/patchSchema.js';
import { logger } from '../utils/logger.js';
import { withTimeout } from '../utils/withTimeout.js';

function invalidateCustomCommandsCache(guildId: string): Promise<void> {
  return withTimeout(redis.del(`guild:${guildId}:customcommands:message`), 1000)
    .then(() => undefined)
    .catch(() => undefined);
}

export const customCommandsRouter = Router({ mergeParams: true });

customCommandsRouter.use(requireAuth, requireGuildAccess);

const TriggerTypeEnum = z.enum([
  'command', 'starts_with', 'contains', 'exact_match', 'regex', 'reaction', 'interval',
]);

const CommandSchema = z.object({
  name: z.string().min(1).max(100),
  // Extra names for a 'command' trigger; the dashboard sends the raw comma split.
  aliases: z.array(z.string().max(100)).max(10)
    .transform(a => [...new Set(a.map(s => s.trim()).filter(Boolean))])
    .default([]),
  description: z.string().max(500).optional().nullable(),
  trigger_type: TriggerTypeEnum.default('command'),
  group_id: z.number().int().nullable().optional(),
  responses: z.array(z.string().min(1).max(20000)).min(1).max(20),
  embed_response: z.boolean().default(false),
  cembed_response: z.boolean().default(false),
  embed_color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional().nullable(),
  cooldown: z.number().int().min(0).max(3600).default(0),
  delete_command: z.boolean().default(false),
  reply_moderation: z.boolean().default(false),
  reply_log_channel_id: z.string().max(20).nullable().optional(),
  reply_dm_failed_notice: z.string().max(1000).nullable().optional(),
  reply_escalation: z.boolean().default(false),
  reply_escalation_channel_id: z.string().max(20).nullable().optional(),
  case_sensitive: z.boolean().default(false),
  trigger_on_edit: z.boolean().default(false),
  enabled: z.boolean().default(true),
  allowed_roles: z.array(z.string()).default([]),
  allowed_channels: z.array(z.string()).default([]),
  interval_cron: z.string().max(100).nullable().optional(),
  interval_channel_id: z.string().max(20).nullable().optional(),
  reaction_message_id: z.string().max(20).nullable().optional(),
  reaction_channel_id: z.string().max(20).nullable().optional(),
  reaction_emoji: z.string().max(100).nullable().optional(),
  reaction_type: z.enum(['add', 'remove', 'both']).nullable().optional(),
});

function validateCommand(data: z.infer<typeof CommandSchema>): string | null {
  // Validate regex
  if (data.trigger_type === 'regex') {
    if (!isSafeCustomCommandRegex(data.name)) {
      return 'Regex pattern is unsafe or invalid';
    }
  }
  // Validate Handlebars templates (skip for cembed — Go template syntax, not Handlebars)
  if (!data.cembed_response) {
    for (const response of data.responses) {
      try { Handlebars.precompile(response); } catch (e: unknown) {
        return `Invalid template syntax: ${(e as Error).message}`;
      }
    }
  }
  // Interval requires cron + channel
  if (data.trigger_type === 'interval') {
    if (!data.interval_cron) return 'interval_cron is required for interval commands';
    if (!data.interval_channel_id) return 'interval_channel_id is required for interval commands';
  }
  return null;
}

/** Another 'command' trigger already answering to any of these names (name or alias), case-insensitive. */
async function findNameConflict(guildId: string, names: string[], excludeId: number | string = 0) {
  const result = await db.query(
    `SELECT name FROM custom_commands
     WHERE guild_id = $1 AND trigger_type = 'command' AND id <> $2
       AND (lower(name) = ANY($3) OR EXISTS (SELECT 1 FROM unnest(aliases) a WHERE lower(a) = ANY($3)))
     LIMIT 1`,
    [guildId, excludeId, names.map(n => n.toLowerCase())],
  );
  return result.rows[0]?.name as string | undefined;
}

const SELECT_COLS = `
  id, guild_id, name, aliases, description, trigger_type, group_id, responses,
  embed_response, cembed_response, embed_color, cooldown, delete_command, reply_moderation, reply_log_channel_id, reply_dm_failed_notice,
  reply_escalation, reply_escalation_channel_id, case_sensitive, trigger_on_edit, enabled, allowed_roles, allowed_channels,
  interval_cron, interval_channel_id, interval_next_run,
  reaction_message_id, reaction_channel_id, reaction_emoji, reaction_type,
  uses, created_by, created_at, updated_at
`;

// GET /api/guilds/:guildId/custom-commands
customCommandsRouter.get('/', asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  const result = await db.query(
    `SELECT ${SELECT_COLS} FROM custom_commands WHERE guild_id = $1 ORDER BY trigger_type, name`,
    [guildId],
  );
  res.json(result.rows);
}));

// POST /api/guilds/:guildId/custom-commands
customCommandsRouter.post('/', asyncHandler(async (req, res) => {
  const { guildId } = req.params;
  const parsed = CommandSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const validErr = validateCommand(d);
  if (validErr) { res.status(400).json({ error: validErr }); return; }

  // For command type, the name and aliases must not collide with another command
  if (d.trigger_type === 'command') {
    const conflict = await findNameConflict(guildId, [d.name, ...d.aliases]);
    if (conflict) {
      res.status(409).json({ error: `Command "${conflict}" already uses that name or alias` });
      return;
    }
  }

  const result = await db.query(
    `INSERT INTO custom_commands
       (guild_id, name, description, trigger_type, group_id, responses, response,
        embed_response, cembed_response, embed_color, cooldown, delete_command,
        case_sensitive, trigger_on_edit, enabled, allowed_roles, allowed_channels,
        interval_cron, interval_channel_id,
        reaction_message_id, reaction_channel_id, reaction_emoji, reaction_type,
        created_by, reply_moderation, reply_log_channel_id, reply_dm_failed_notice,
        reply_escalation, reply_escalation_channel_id, aliases)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
     RETURNING ${SELECT_COLS}`,
    [
      guildId, d.name, d.description ?? null, d.trigger_type, d.group_id ?? null,
      JSON.stringify(d.responses), d.responses[0], // keep response col in sync
      d.embed_response, d.cembed_response, d.embed_color ?? null, d.cooldown, d.delete_command,
      d.case_sensitive, d.trigger_on_edit, d.enabled,
      d.allowed_roles, d.allowed_channels,
      d.interval_cron ?? null, d.interval_channel_id ?? null,
      d.reaction_message_id ?? null, d.reaction_channel_id ?? null,
      d.reaction_emoji ?? null, d.reaction_type ?? null,
      (req as AuthenticatedRequest).user?.id ?? 'dashboard',
      d.reply_moderation, d.reply_log_channel_id || null, d.reply_dm_failed_notice || null,
      d.reply_escalation, d.reply_escalation_channel_id || null, d.aliases,
    ],
  );
  await invalidateCustomCommandsCache(guildId);
  logger.info(`Custom command created: ${d.name} (${d.trigger_type}) in ${guildId}`);
  res.status(201).json(result.rows[0]);
}));

// PATCH /api/guilds/:guildId/custom-commands/:commandId
customCommandsRouter.patch('/:commandId', asyncHandler(async (req, res) => {
  const { guildId, commandId } = req.params;
  const parsed = patchSchema(CommandSchema).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    return;
  }
  const d = parsed.data;

  // Validate if relevant fields present
  if (d.trigger_type || d.name || d.responses || d.aliases) {
    // Fetch current row to merge
    const current = await db.query(
      'SELECT trigger_type, name, aliases, responses FROM custom_commands WHERE id = $1 AND guild_id = $2',
      [commandId, guildId],
    );
    if (current.rows.length === 0) { res.status(404).json({ error: 'Command not found' }); return; }
    const merged = { ...current.rows[0], ...d } as z.infer<typeof CommandSchema>;
    const validErr = validateCommand(merged);
    if (validErr) { res.status(400).json({ error: validErr }); return; }
    if (merged.trigger_type === 'command') {
      const conflict = await findNameConflict(guildId, [merged.name, ...merged.aliases], commandId);
      if (conflict) {
        res.status(409).json({ error: `Command "${conflict}" already uses that name or alias` });
        return;
      }
    }
  }

  const fieldMap: Record<string, unknown> = { ...d };
  // Keep response col in sync if responses changed
  if (d.responses) fieldMap['response'] = d.responses[0];

  const fields = Object.keys(fieldMap);
  if (fields.length === 0) { res.status(400).json({ error: 'No fields to update' }); return; }

  const setClauses = fields.map((f, i) => {
    if (f === 'responses') return `responses = $${i + 3}::jsonb`;
    return `${f} = $${i + 3}`;
  }).join(', ');
  const values = fields.map(f => f === 'responses' ? JSON.stringify(fieldMap[f]) : fieldMap[f]);

  const result = await db.query(
    `UPDATE custom_commands SET ${setClauses}, updated_at = NOW()
     WHERE id = $1 AND guild_id = $2 RETURNING ${SELECT_COLS}`,
    [commandId, guildId, ...values],
  );
  if (result.rows.length === 0) { res.status(404).json({ error: 'Command not found' }); return; }
  await invalidateCustomCommandsCache(guildId);
  res.json(result.rows[0]);
}));

// DELETE /api/guilds/:guildId/custom-commands/:commandId
customCommandsRouter.delete('/:commandId', asyncHandler(async (req, res) => {
  const { guildId, commandId } = req.params;
  const result = await db.query(
    'DELETE FROM custom_commands WHERE id = $1 AND guild_id = $2 RETURNING name',
    [commandId, guildId],
  );
  if (result.rows.length === 0) { res.status(404).json({ error: 'Command not found' }); return; }
  await invalidateCustomCommandsCache(guildId);
  logger.info(`Custom command deleted: ${result.rows[0].name} in ${guildId}`);
  res.json({ success: true });
}));
