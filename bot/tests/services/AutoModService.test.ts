import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AutoModConfig } from '@wall-e/shared';
import { AutoModService, findBlockedWordMatch } from '../../src/services/AutoModService.js';
import type { ModerationDmDetails } from '../../src/services/ModerationService.js';
import { logger } from '../../src/utils/logger.js';
import { WORD_FILTER_TIPS, pickWordFilterTip } from '../../src/utils/wordFilterTips.js';

const warnLog = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

const baseConfig = (): AutoModConfig => ({
  antiSpam: { enabled: false, maxMessages: 5, interval: 10, action: 'warn' },
  wordFilter: { enabled: false, words: [], action: 'delete' },
  linkFilter: { enabled: false, allowedDomains: [], action: 'delete' },
  ignoredChannels: [],
  ignoredRoles: [],
});

const buildFixture = (config: AutoModConfig, content = 'hello') => {
  const deleteMessage = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const warn = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const timeout = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const incrementSpamTracker = jest.fn<() => Promise<number>>().mockResolvedValue(0);
  const client = {
    cache: {
      getGuildConfig: jest.fn<() => Promise<unknown>>().mockResolvedValue({ automod: config }),
      setGuildConfig: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      incrementSpamTracker,
    },
    db: {
      getGuildConfig: jest.fn<() => Promise<unknown>>().mockResolvedValue({ moderation: {} }),
    },
    moderation: { warn, timeout },
  };
  const member = { roles: { cache: new Map() } };
  const channel = { id: 'channel-1', toString: () => '#general' };
  const guild = {
    id: 'guild-1',
    members: { me: { id: 'bot-1' } },
    channels: { cache: new Map() },
  };
  const message = {
    content,
    author: { id: 'user-1', bot: false, toString: () => '<@user-1>' },
    member,
    channel,
    guild,
    delete: deleteMessage,
  };

  // These are intentionally narrow Discord/client fakes: no live API or DB calls.
  const service = new AutoModService(client as never);
  return { service, message, deleteMessage, warn, timeout, incrementSpamTracker, client, guild };
};

describe('AutoModService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    [true, true, false],   // exempt on, staff → skipped
    [true, false, true],   // exempt on, regular member → filtered
    [false, true, true],   // exempt off, staff → filtered
  ])('exemptStaff=%s isStaff=%s → filtered=%s', async (exemptStaff, isStaff, filtered) => {
    const config = baseConfig();
    config.exemptStaff = exemptStaff;
    config.wordFilter = { enabled: true, words: ['badword'], action: 'delete' };
    const { service, message, deleteMessage } = buildFixture(config, 'badword');
    (message.member as Record<string, unknown>).permissions = { has: () => isStaff };

    await expect(service.handleMessage(message as never)).resolves.toBe(filtered);
    expect(deleteMessage).toHaveBeenCalledTimes(filtered ? 1 : 0);
  });

  it('adds caught words, original message, suggested rephrase, and supportive tip to word-filter warn DMs only', async () => {
    const config = baseConfig();
    config.wordFilter = { enabled: true, words: ['badword', 'fuck*', 'shit'], action: 'warn' };
    config.linkFilter = { enabled: true, allowedDomains: ['example.com'], action: 'warn' };
    const { service, message, warn, guild } = buildFixture(config, 'this has a badword in it');
    (guild as Record<string, unknown>).rulesChannelId = '1487846575316402348';

    await service.handleMessage(message as never);
    const details = (warn.mock.calls[0] as unknown[])[4] as ModerationDmDetails;
    expect(details.caughtWords).toEqual(['badword']);
    expect(details.originalMessage).toBe('this has a badword in it');
    expect(details.suggestedRephrase).toBe('this has a [...] in it');
    expect(details.suggestedRephraseIsGuidance).toBe(false);
    expect(details.note).toContain('<#1487846575316402348>');
    expect(WORD_FILTER_TIPS.some(tip => details.note?.startsWith(tip))).toBe(true);

    warn.mockClear();
    message.content = 'what a fucking mess with this shit';
    await service.handleMessage(message as never);
    const prefixDetails = (warn.mock.calls[0] as unknown[])[4] as ModerationDmDetails;
    expect(prefixDetails.caughtWords).toEqual(['fucking', 'shit']);
    expect(prefixDetails.originalMessage).toBe('what a fucking mess with this shit');
    expect(prefixDetails.suggestedRephrase).toBe('what a really mess with this stuff');

    warn.mockClear();
    message.content = 'check https://evil.test/link';
    await service.handleMessage(message as never);
    expect((warn.mock.calls[0] as unknown[])[4]).toBeUndefined();
  });

  it('every tip plus rules line fits a Discord embed field', () => {
    expect(WORD_FILTER_TIPS.length).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < WORD_FILTER_TIPS.length; i++) {
      const note = pickWordFilterTip('1487846575316402348', () => i / WORD_FILTER_TIPS.length);
      expect(note.length).toBeLessThanOrEqual(1024);
    }
    expect(pickWordFilterTip(null)).not.toContain('<#');
  });

  it('skips anti-spam for edits but still filters words', async () => {
    const config = baseConfig();
    config.antiSpam = { enabled: true, maxMessages: 1, interval: 10, action: 'warn' };
    config.wordFilter = { enabled: true, words: ['badword'], action: 'delete' };
    const { service, message, deleteMessage, incrementSpamTracker } = buildFixture(config, 'edited badword');

    await expect(service.handleMessage(message as never, { isEdit: true })).resolves.toBe(true);
    expect(incrementSpamTracker).not.toHaveBeenCalled();
    expect(deleteMessage).toHaveBeenCalled();
  });

  it('falls back to Postgres when Redis cache is unavailable', async () => {
    const config = baseConfig();
    config.wordFilter = { enabled: true, words: ['Badword'], action: 'delete' };
    const { service, message, deleteMessage, client } = buildFixture(config, 'a BADWORD here');
    client.cache.getGuildConfig.mockRejectedValueOnce(new Error('Redis down'));
    client.cache.setGuildConfig.mockRejectedValueOnce(new Error('Redis down'));
    client.db.getGuildConfig.mockResolvedValue({ automod: config, moderation: {} });

    await expect(service.handleMessage(message as never)).resolves.toBe(true);
    expect(deleteMessage).toHaveBeenCalled();
  });

  it.each([
    ['exact host', 'https://example.com/path'],
    ['subdomain', 'https://docs.example.com/path'],
    ['mixed-case host and normalized legacy allowlist', 'https://DoCs.Example.COM/path'],
  ])('allows an approved %s', async (_label, content) => {
    const config = baseConfig();
    config.linkFilter = { enabled: true, allowedDomains: [' Example.COM. '], action: 'delete' };
    const fixture = buildFixture(config, content);

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(false);
    expect(fixture.deleteMessage).not.toHaveBeenCalled();
  });

  it('blocks a suffix impostor host', async () => {
    const config = baseConfig();
    config.linkFilter = { enabled: true, allowedDomains: ['example.com'], action: 'delete' };
    const fixture = buildFixture(config, 'https://notexample.com/path');

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(true);
    expect(fixture.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it('ignores malformed persisted allowlist entries and honors a later valid host', async () => {
    const config = baseConfig();
    config.linkFilter = {
      enabled: true,
      allowedDomains: [null, 42, ' Example.COM. '] as never,
      action: 'delete',
    };
    const fixture = buildFixture(config, 'https://example.com/path');

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(false);
    expect(fixture.deleteMessage).not.toHaveBeenCalled();
  });

  it('does not let malformed persisted allowlist entries approve a host', async () => {
    const config = baseConfig();
    config.linkFilter = {
      enabled: true,
      allowedDomains: ['https://example.com', null, 42] as never,
      action: 'delete',
    };
    const fixture = buildFixture(config, 'https://example.com/path');

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(true);
    expect(fixture.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it('uses first-match order and applies only one punishment', async () => {
    const config = baseConfig();
    config.antiSpam = { enabled: true, maxMessages: 1, interval: 10, action: 'warn' };
    config.wordFilter = { enabled: true, words: ['blocked'], action: 'warn' };
    const fixture = buildFixture(config, 'blocked');
    fixture.incrementSpamTracker.mockResolvedValue(2);

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(true);
    expect(fixture.deleteMessage).toHaveBeenCalledTimes(1);
    expect(fixture.warn).toHaveBeenCalledTimes(1);
  });

  it.each(['kick', 'ban'])('logs and safely skips legacy anti-spam action %s', async action => {
    const config = baseConfig();
    config.antiSpam = { enabled: true, maxMessages: 1, interval: 10, action } as never;
    const fixture = buildFixture(config);
    fixture.incrementSpamTracker.mockResolvedValue(2);

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(false);
    expect(fixture.deleteMessage).not.toHaveBeenCalled();
    expect(fixture.warn).not.toHaveBeenCalled();
    expect(fixture.timeout).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining(`unsupported action "${action}"`));
  });

  it.each(['kick', 'ban'])('continues to a valid word action after skipped legacy spam action %s', async action => {
    const config = baseConfig();
    config.antiSpam = { enabled: true, maxMessages: 1, interval: 10, action } as never;
    config.wordFilter = { enabled: true, words: ['blocked'], action: 'warn' };
    const fixture = buildFixture(config, 'blocked');
    fixture.incrementSpamTracker.mockResolvedValue(2);

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(true);
    expect(fixture.deleteMessage).toHaveBeenCalledTimes(1);
    expect(fixture.warn).toHaveBeenCalledTimes(1);
    expect(fixture.timeout).not.toHaveBeenCalled();
  });

  it('logs and safely skips mute when its duration is unusable', async () => {
    const config = baseConfig();
    config.wordFilter = { enabled: true, words: ['blocked'], action: 'mute' };
    const fixture = buildFixture(config, 'blocked');

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(false);
    expect(fixture.deleteMessage).not.toHaveBeenCalled();
    expect(fixture.timeout).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining('positive mute duration'));
  });

  it('retains delete behavior', async () => {
    const deleteConfig = baseConfig();
    deleteConfig.wordFilter = { enabled: true, words: ['blocked'], action: 'delete' };
    const deleted = buildFixture(deleteConfig, 'blocked');
    await deleted.service.handleMessage(deleted.message as never);
    expect(deleted.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it('retains warn behavior', async () => {
    const warnConfig = baseConfig();
    warnConfig.wordFilter = { enabled: true, words: ['blocked'], action: 'warn' };
    const warned = buildFixture(warnConfig, 'blocked');
    await warned.service.handleMessage(warned.message as never);
    expect(warned.deleteMessage).toHaveBeenCalledTimes(1);
    expect(warned.warn).toHaveBeenCalledTimes(1);
  });

  it('retains timed mute behavior', async () => {
    const muteConfig = baseConfig();
    muteConfig.wordFilter = { enabled: true, words: ['blocked'], action: 'mute', muteDuration: 15 };
    const muted = buildFixture(muteConfig, 'say blocked here');
    await muted.service.handleMessage(muted.message as never);
    expect(muted.deleteMessage).toHaveBeenCalledTimes(1);
    expect(muted.timeout).toHaveBeenCalledWith(
      muted.message.guild,
      muted.message.member,
      muted.message.guild.members.me,
      15 * 60 * 1000,
      '[AutoMod] Blocked word detected',
      expect.objectContaining({
        caughtWords: ['blocked'],
        originalMessage: 'say blocked here',
        suggestedRephrase: 'say [...] here',
        note: expect.stringMatching(/\S/),
      }),
    );
  });

  it('logs the matched word and message content to the mod log channel', async () => {
    const config = baseConfig();
    config.wordFilter = { enabled: true, words: ['other', 'BadWord'], action: 'delete' };
    const fixture = buildFixture(config, 'this has a badword in it');
    const send = jest.fn<(payload: any) => Promise<void>>().mockResolvedValue(undefined);
    fixture.guild.channels.cache.set('log-1', { send } as never);
    fixture.client.db.getGuildConfig.mockResolvedValue({ moderation: { modLogChannelId: 'log-1' } });

    await expect(fixture.service.handleMessage(fixture.message as never)).resolves.toBe(true);
    const embed = send.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.description).toContain('this has a badword in it');
    expect(embed.fields).toContainEqual({ name: 'Triggered By', value: '`BadWord`' });
  });
});

describe('matchesBlockedWord', () => {
  it.each([
    ['anal', 'please analyze this', false],
    ['anal', 'my analysis is done', false],
    ['anal', 'canal boat', false],
    ['anal', 'that was anal.', true],
    ['anal', 'ANAL', true],
    ['bad word', 'such a Bad Word!', true],
    ['fuck*', 'fucking hell', true],
    ['fuck*', 'unfucking', false],
    ['fuck', 'fucking hell', false],
    ['*', 'anything', false],
  ])('%s vs %s → %s', async (word, content, expected) => {
    const { matchesBlockedWord } = await import('../../src/services/AutoModService.js');
    expect(matchesBlockedWord(content, word)).toBe(expected);
  });

  it.each([
    ['anal', 'that was ANAL.', 'ANAL'],
    ['bad word', 'such a Bad Word!', 'Bad Word'],
    ['fuck*', 'fucking hell', 'fucking'],
    ['fuck*', 'unfucking', null],
  ])('findBlockedWordMatch(%s, %s) → %s', (word, content, expected) => {
    expect(findBlockedWordMatch(content, word)).toBe(expected);
  });
});
