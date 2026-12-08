import { describe, expect, it, jest } from '@jest/globals';
import command, { buildComponents } from '../../src/commands/admin/reactionrole.js';

type Row = { id: number; message_id: string; role_id: string; emoji: string; label: string };

// In-memory reaction_roles + one buttons-type reaction_role_messages row; records message edits.
const setup = (initial: Omit<Row, 'id' | 'message_id'>[]) => {
  let nextId = 1;
  let rows: Row[] = initial.map(r => ({ ...r, id: nextId++, message_id: 'm1' }));
  const rrMsg = { guild_id: 'g1', channel_id: 'c1', message_id: 'm1', type: 'buttons' };
  const query = jest.fn(async (sql: string, p: unknown[] = []) => {
    if (sql.includes('FROM reaction_role_messages')) return { rows: [rrMsg] };
    if (sql.startsWith('SELECT * FROM reaction_roles')) return { rows: [...rows].sort((a, b) => a.id - b.id) };
    if (sql.startsWith('DELETE')) {
      const roleId = p.length === 3 ? p[2] : p[1];
      const before = rows.length;
      rows = rows.filter(r => r.role_id !== roleId);
      return { rows: [], rowCount: before - rows.length };
    }
    if (sql.startsWith('INSERT')) {
      const [, , , emoji, role_id, label] = p as string[];
      rows = rows.filter(r => r.emoji !== emoji); // ON CONFLICT (message_id, emoji)
      rows.push({ id: nextId++, message_id: 'm1', emoji, role_id, label });
    }
    return { rows: [], rowCount: 1 };
  });
  const edit = jest.fn(async (_: unknown) => {});
  const guild = {
    id: 'g1',
    members: { me: { roles: { highest: { position: 10 } } } },
    channels: { fetch: async () => ({ isTextBased: () => true, messages: { fetch: async () => ({ edit }) } }) },
  };
  const run = (sub: string, role: string, emoji = '🔔', label: string | null = null) => {
    const reply = jest.fn(async (_: unknown) => {});
    const strings: Record<string, string | null> = { message_id: 'm1', emoji, label };
    return command.execute({ db: { pool: { query } } } as never, {
      guild, reply,
      options: {
        getSubcommand: () => sub,
        getString: (n: string) => strings[n] ?? null,
        getRole: () => ({ id: role, name: `role-${role}`, position: 1 }),
      },
    } as never).then(() => reply);
  };
  // Buttons on the message after the last edit: [role, emoji, label]
  const buttons = () => ((edit.mock.calls.at(-1)?.[0] as { components: { toJSON(): { components: { custom_id: string; label: string; emoji: { name: string } }[] } }[] }).components)
    .flatMap(r => r.toJSON().components.map(c => [c.custom_id, c.emoji.name, c.label]));
  return { run, buttons, edit };
};

describe('/reactionrole', () => {
  const plus = { role_id: 'r1', emoji: '📺', label: 'Plus' };
  const pro = { role_id: 'r2', emoji: '🚀', label: 'Pro' };

  it('remove redraws the message without the removed button', async () => {
    const t = setup([plus, pro]);
    await t.run('remove', 'r2');
    expect(t.buttons()).toEqual([['rr_r1', '📺', 'Plus']]);
  });

  it('removing the last button clears all components', async () => {
    const t = setup([plus]);
    await t.run('remove', 'r1');
    expect((t.edit.mock.calls[0][0] as { components: unknown[] }).components).toEqual([]);
  });

  it('re-adding a role with a new emoji replaces its button instead of duplicating it', async () => {
    const t = setup([plus, pro]);
    await t.run('add', 'r1', '🔥', 'Plus v2');
    expect(t.buttons()).toEqual([['rr_r2', '🚀', 'Pro'], ['rr_r1', '🔥', 'Plus v2']]);
  });

  it('buildComponents wraps buttons 5 per row', () => {
    const roles = Array.from({ length: 7 }, (_, i) => ({ role_id: `r${i}`, label: `L${i}`, emoji: '🔔' }));
    expect(buildComponents('buttons', roles).map(r => r.components.length)).toEqual([5, 2]);
    expect(buildComponents('dropdown', [])).toEqual([]);
  });
});
