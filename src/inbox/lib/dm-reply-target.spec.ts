import { BadRequestException } from '@nestjs/common';
import {
  CANNOT_REPLY_TO_MESSAGE,
  DM_REPLY_PLATFORMS,
  assertDmRepliesSupported,
  checkDmReplyTarget,
} from './dm-reply-target';

const WHERE = { channelId: 7, conversationId: 'conv' };
const PARENT = {
  channelId: 7,
  conversationId: 'conv',
  type: 'dm' as const,
  platformItemId: 'wamid.PARENT',
  metadata: {},
};

describe('assertDmRepliesSupported', () => {
  it.each([...DM_REPLY_PLATFORMS])('lets %s reply to one message', (p) => {
    expect(() => assertDmRepliesSupported(p)).not.toThrow();
  });

  it.each([
    ['slack', 'Slack'],
    ['bluesky', 'Bluesky'],
  ] as const)('refuses %s with its name in the copy', (platform, label) => {
    let caught: unknown;
    try {
      assertDmRepliesSupported(platform);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).message).toBe(
      `Replies to a single message aren't supported on ${label}.`,
    );
  });

  it('is exactly the six platforms of the plan', () => {
    expect([...DM_REPLY_PLATFORMS].sort()).toEqual(
      [
        'discord',
        'facebook',
        'instagram',
        'mastodon',
        'telegram',
        'whatsapp',
      ].sort(),
    );
  });
});

describe('checkDmReplyTarget', () => {
  it('accepts a sent message of the same conversation and gives its platform id', () => {
    expect(checkDmReplyTarget(PARENT, WHERE)).toEqual({
      ok: true,
      platformItemId: 'wamid.PARENT',
    });
  });

  it('a missing row is gone', () => {
    expect(checkDmReplyTarget(undefined, WHERE)).toEqual({
      ok: false,
      reason: 'gone',
    });
  });

  it('a deleted message is gone', () => {
    expect(
      checkDmReplyTarget(
        { ...PARENT, metadata: { deletedAt: '2026-12-21T10:00:00Z' } },
        WHERE,
      ),
    ).toEqual({ ok: false, reason: 'gone' });
  });

  it.each([
    ['another conversation', { conversationId: 'other' }],
    ['another channel', { channelId: 8 }],
    ['a comment', { type: 'comment' as const }],
    ['a mention', { type: 'mention' as const }],
    ['a message with no platform id yet', { platformItemId: '' }],
    ['a message with a blank platform id', { platformItemId: '   ' }],
  ])('%s is invalid', (_name, patch) => {
    expect(checkDmReplyTarget({ ...PARENT, ...patch }, WHERE)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('a Discord /ask question is invalid: its id is an interaction, not a message', () => {
    expect(
      checkDmReplyTarget(
        {
          ...PARENT,
          platformItemId: '1452000000000000001',
          metadata: { guildId: 'g1', source: 'slash:ask' },
        },
        WHERE,
      ),
    ).toEqual({ ok: false, reason: 'invalid' });
  });

  it('keeps the plain copy the plan names', () => {
    expect(CANNOT_REPLY_TO_MESSAGE).toBe("That message can't be replied to.");
  });
});
