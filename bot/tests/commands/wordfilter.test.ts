import { describe, expect, it, jest } from '@jest/globals';
import command, { parseWords } from '../../src/commands/admin/wordfilter.js';

// Fake pg connection over one in-memory config row; records the last UPDATE.
const buildClient = (words: string[] | null, enabled = true) => {
  let config: unknown = words === null ? undefined : { automod: { wordFilter: { enabled, words, action: 'warn' } } };
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('SELECT')) return { rows: config ? [{ config: JSON.parse(JSON.stringify(config)) }] : [] };
    if (sql.startsWith('UPDATE')) config = JSON.parse(params![1] as string);
    return { rows: [] };
  });
  const client = {
    db: {
      pool: { connect: async () => ({ query, release: () => {} }) },
      getGuildConfig: async () => config,
    },
    cache: { invalidateGuildConfig: jest.fn(async () => {}) },
  };
  const current = () => (config as { automod: { wordFilter: { words: string[] } } } | undefined)?.automod.wordFilter.words;
  return { client, query, current };
};

const buildInteraction = (sub: string, value = '') => {
  const reply = jest.fn(async (_: unknown) => {});
  return {
    reply,
    guildId: 'g1',
    options: { getSubcommand: () => sub, getString: () => value },
    text: () => JSON.stringify(reply.mock.calls[0]?.[0]),
  };
};

describe('/wordfilter', () => {
  it('parseWords splits, trims, and dedupes case-insensitively', () => {
    expect(parseWords(' Foo, bar\nFOO,, baz ')).toEqual(['Foo', 'bar', 'baz']);
  });

  it('add appends only new words and invalidates the cache', async () => {
    const { client, current } = buildClient(['existing']);
    const i = buildInteraction('add', 'EXISTING, new1, new2');
    await command.execute(client as never, i as never);
    expect(current()).toEqual(['existing', 'new1', 'new2']);
    expect(client.cache.invalidateGuildConfig).toHaveBeenCalledWith('g1');
    expect(i.text()).toContain('Added 2');
    expect(i.text()).toContain('1 already on the list');
  });

  it('add warns when the filter is off', async () => {
    const { client } = buildClient([], false);
    const i = buildInteraction('add', 'word');
    await command.execute(client as never, i as never);
    expect(i.text()).toContain('currently **off**');
  });

  it('remove is case-insensitive and reports missing words', async () => {
    const { client, current } = buildClient(['Alpha', 'beta']);
    await command.execute(client as never, buildInteraction('remove', 'alpha') as never);
    expect(current()).toEqual(['beta']);

    const miss = buildInteraction('remove', 'gamma');
    await command.execute(client as never, miss as never);
    expect(miss.text()).toContain('Not found');
  });

  it('replies with a setup hint when the guild has no config row', async () => {
    const { client, query } = buildClient(null);
    const i = buildInteraction('add', 'word');
    await command.execute(client as never, i as never);
    expect(i.text()).toContain('Not set up');
    expect(query.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false);
  });

  it('autocomplete suggests only to members with Manage Server', async () => {
    const { client } = buildClient(['alpha', 'alphabet', 'beta']);
    const respond = jest.fn(async (_: unknown) => {});
    const base = { guildId: 'g1', respond, options: { getFocused: () => 'ALPH' } };

    await command.autocomplete!(client as never, { ...base, memberPermissions: { has: () => true } } as never);
    expect(respond).toHaveBeenLastCalledWith([{ name: 'alpha', value: 'alpha' }, { name: 'alphabet', value: 'alphabet' }]);

    await command.autocomplete!(client as never, { ...base, memberPermissions: { has: () => false } } as never);
    expect(respond).toHaveBeenLastCalledWith([]);
  });
});
