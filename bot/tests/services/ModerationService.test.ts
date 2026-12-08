import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ModerationService } from '../../src/services/ModerationService.js';

const buildFixture = (dmOnAction = true) => {
  const addWarning = jest.fn<() => Promise<number>>().mockResolvedValue(2);
  const logModAction = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const getGuildConfig = jest.fn<() => Promise<unknown>>().mockResolvedValue({
    moderation: { dmOnAction },
  });
  const send = jest.fn<(payload: any) => Promise<void>>().mockResolvedValue(undefined);
  const timeoutMember = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

  const client = {
    db: { addWarning, logModAction, getGuildConfig },
  };
  const guild = {
    id: 'guild-1',
    name: 'Test Server',
    members: { me: { id: 'bot-1' } },
    channels: { cache: new Map() },
  };
  const target = {
    id: 'user-1',
    moderatable: true,
    send,
    timeout: timeoutMember,
    toString: () => '<@user-1>',
  };
  const moderator = {
    id: 'bot-1',
    toString: () => '<@bot-1>',
  };

  const service = new ModerationService(client as never);
  return { service, guild, target, moderator, send, timeoutMember };
};

describe('ModerationService DMs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('includes caught word, original message, suggested rephrase, and tip in warn DMs', async () => {
    const { service, guild, target, moderator, send } = buildFixture(true);

    await service.warn(guild as never, target as never, moderator as never, '[AutoMod] Blocked word detected', {
      caughtWords: ['badword'],
      originalMessage: 'this has a badword in it',
      suggestedRephrase: 'this has a [...] in it',
      suggestedRephraseIsGuidance: false,
      note: 'Try rephrasing what you felt instead.',
    });

    expect(send).toHaveBeenCalledTimes(1);
    const embed = send.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.title).toBe('⚠️ Warning in Test Server');
    expect(embed.description).toBe('You have been warned by AutoMod.');
    expect(embed.fields).toEqual([
      { name: 'Reason', value: '[AutoMod] Blocked word detected' },
      { name: 'Total Warnings', value: '2' },
      { name: 'Caught Word', value: '`badword`' },
      { name: 'Original Message', value: '>>> this has a badword in it' },
      { name: '✏️ Suggested Rephrase', value: '>>> this has a [...] in it' },
      { name: '💬 A thought', value: 'Try rephrasing what you felt instead.' },
    ]);
  });

  it('pluralizes Caught Words and renders guidance rephrases unquoted in timeout DMs', async () => {
    const { service, guild, target, moderator, send } = buildFixture(true);

    await service.timeout(
      guild as never,
      target as never,
      moderator as never,
      15 * 60 * 1000,
      '[AutoMod] Blocked word detected',
      {
        caughtWords: ['fucking', 'shit'],
        originalMessage: 'what a fucking shit show',
        suggestedRephrase: 'Try saying what you meant without `fucking`.',
        suggestedRephraseIsGuidance: true,
        note: 'Try saying the same point without the harsh words.',
      },
    );

    expect(send).toHaveBeenCalledTimes(1);
    const embed = send.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.title).toBe('🔇 Timed out in Test Server');
    expect(embed.fields).toEqual([
      { name: 'Reason', value: '[AutoMod] Blocked word detected' },
      { name: 'Duration', value: '15m 0s' },
      { name: 'Caught Words', value: '`fucking`, `shit`' },
      { name: 'Original Message', value: '>>> what a fucking shit show' },
      { name: '✏️ Suggested Rephrase', value: 'Try saying what you meant without `fucking`.' },
      { name: '💬 A thought', value: 'Try saying the same point without the harsh words.' },
    ]);
  });

  it('truncates long original messages and escapes backticks in caught words to stay within Discord limits', async () => {
    const { service, guild, target, moderator, send } = buildFixture(true);
    const longMessage = 'a'.repeat(1500);

    await service.warn(guild as never, target as never, moderator as never, '[AutoMod] Blocked word detected', {
      caughtWord: 'bad`word',
      originalMessage: longMessage,
      note: 'Keep it kind.',
    });

    const embed = send.mock.calls[0][0].embeds[0].toJSON();
    const caughtField = embed.fields.find((f: { name: string }) => f.name === 'Caught Word');
    const messageField = embed.fields.find((f: { name: string }) => f.name === 'Original Message');
    expect(caughtField.value).toBe("`bad'word`");
    expect(messageField.value.startsWith('>>> ')).toBe(true);
    expect(messageField.value.endsWith('…')).toBe(true);
    expect(messageField.value.length).toBe(1024);
  });

  it('supports plain string dmNote and omits extra fields when undefined', async () => {
    const { service, guild, target, moderator, send } = buildFixture(true);

    await service.warn(guild as never, target as never, moderator as never, 'Manual warn', 'Plain tip');
    let embed = send.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.fields).toEqual([
      { name: 'Reason', value: 'Manual warn' },
      { name: 'Total Warnings', value: '2' },
      { name: '💬 A thought', value: 'Plain tip' },
    ]);

    send.mockClear();
    await service.warn(guild as never, target as never, moderator as never, 'Manual warn');
    embed = send.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.fields).toEqual([
      { name: 'Reason', value: 'Manual warn' },
      { name: 'Total Warnings', value: '2' },
    ]);
  });

  it('does not DM when dmOnAction is disabled', async () => {
    const { service, guild, target, moderator, send } = buildFixture(false);

    await service.warn(guild as never, target as never, moderator as never, '[AutoMod] Blocked word detected', {
      caughtWord: 'badword',
      originalMessage: 'badword',
      note: 'Tip',
    });

    expect(send).not.toHaveBeenCalled();
  });
});
