import { presentRow, type ConversationRecord } from './present-row';

const NOW = new Date('2026-10-26T12:00:00.000Z');

function rec(over: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'c1',
    kind: 'dm',
    threadKey: '1:abc',
    channelId: 1,
    platform: 'instagram',
    status: 'open',
    title: null,
    participantName: 'Sam',
    participantHandle: 'sam',
    participantAvatarUrl: 'https://a/sam.png',
    thumbnailUrl: 'https://a/post.png',
    lastAuthorLabel: 'Sam',
    lastSnippet: 'hi',
    lastFromMe: false,
    lastAttachmentKind: null,
    isGroup: false,
    unreadCount: 2,
    lastMessageAt: new Date('2026-10-26T11:00:00.000Z'),
    assignedAt: null,
    laterUntil: null,
    laterUntilReply: false,
    replyWindowClosesAt: null,
    channelUsername: '@daybreak.coffee',
    channelAccountName: 'Daybreak Coffee',
    assignee: null,
    assignedBy: null,
    scheduled: null,
    ...over,
  };
}

describe('presentRow', () => {
  it('snippet.attachment carries the latest attachment kind, else null', () => {
    for (const kind of ['image', 'video', 'audio', 'voice', 'file'] as const) {
      expect(
        presentRow(rec({ lastAttachmentKind: kind, lastSnippet: null }), NOW)
          .snippet,
      ).toEqual({
        authorLabel: 'Sam',
        text: '',
        fromMe: false,
        attachment: kind,
      });
    }
    expect(presentRow(rec(), NOW).snippet.attachment).toBeNull();
    // A value outside the five kinds never reaches the client.
    expect(
      presentRow(rec({ lastAttachmentKind: 'sticker' }), NOW).snippet
        .attachment,
    ).toBeNull();
  });

  it('isGroup is passed through', () => {
    expect(presentRow(rec(), NOW).isGroup).toBe(false);
    expect(presentRow(rec({ isGroup: true }), NOW).isGroup).toBe(true);
  });

  it('status is normalised and the done fields are null', () => {
    const row = presentRow(rec({ status: 'done' }), NOW);
    expect(row).toMatchObject({
      status: 'open',
      doneBy: null,
      doneAt: null,
      doneVia: null,
    });
    expect(presentRow(rec({ status: 'later' }), NOW).status).toBe('later');
  });

  it('strips the leading @ from the channel username', () => {
    expect(presentRow(rec(), NOW).channelLabel).toBe('daybreak.coffee');
  });

  it('falls back to the account name without a username', () => {
    expect(presentRow(rec({ channelUsername: null }), NOW).channelLabel).toBe(
      'Daybreak Coffee',
    );
  });

  it('a dm has the avatar and no thumbnail', () => {
    const row = presentRow(rec(), NOW);
    expect(row.avatarUrl).toBe('https://a/sam.png');
    expect(row.thumbnailUrl).toBeNull();
    expect(row.title).toBe('Sam');
  });

  it('a comment_thread has the thumbnail and no avatar', () => {
    const row = presentRow(rec({ kind: 'comment_thread', title: 'Post' }), NOW);
    expect(row.avatarUrl).toBeNull();
    expect(row.thumbnailUrl).toBe('https://a/post.png');
    expect(row.title).toBe('Post');
  });

  it('flags a wiped YouTube snippet as redacted, not an Instagram one', () => {
    expect(
      presentRow(rec({ platform: 'youtube', lastSnippet: null }), NOW)
        .contentRedacted,
    ).toBe(true);
    expect(
      presentRow(rec({ platform: 'instagram', lastSnippet: null }), NOW)
        .contentRedacted,
    ).toBe(false);
    expect(
      presentRow(rec({ platform: 'youtube', lastSnippet: '' }), NOW)
        .contentRedacted,
    ).toBe(false);
  });

  it('computes the reply window state at the injected now', () => {
    const closes = new Date('2026-10-26T12:30:00.000Z');
    const r = rec({ replyWindowClosesAt: closes });
    expect(presentRow(r, NOW).replyWindow).toEqual({
      closesAt: closes.toISOString(),
      state: 'closing',
    });
    expect(
      presentRow(r, new Date('2026-10-26T10:00:00.000Z')).replyWindow.state,
    ).toBe('open');
    expect(
      presentRow(r, new Date('2026-10-26T13:00:00.000Z')).replyWindow.state,
    ).toBe('closed');
    expect(presentRow(rec(), NOW).replyWindow).toEqual({
      closesAt: null,
      state: 'none',
    });
  });

  it('a whatsapp dm with no window is closed, so the template card shows', () => {
    expect(
      presentRow(rec({ platform: 'whatsapp', replyWindowClosesAt: null }), NOW)
        .replyWindow,
    ).toEqual({ closesAt: null, state: 'closed' });
  });

  it('an instagram dm with no window stays none', () => {
    expect(
      presentRow(rec({ platform: 'instagram', replyWindowClosesAt: null }), NOW)
        .replyWindow,
    ).toEqual({ closesAt: null, state: 'none' });
  });

  it('a whatsapp dm with an open window is open', () => {
    const closes = new Date('2026-10-26T20:00:00.000Z');
    expect(
      presentRow(
        rec({ platform: 'whatsapp', replyWindowClosesAt: closes }),
        NOW,
      ).replyWindow,
    ).toEqual({ closesAt: closes.toISOString(), state: 'open' });
  });

  it('a whatsapp comment_thread is not forced closed', () => {
    expect(
      presentRow(rec({ platform: 'whatsapp', kind: 'comment_thread' }), NOW)
        .replyWindow.state,
    ).toBe('none');
  });

  it('serialises dates and the snippet', () => {
    const row = presentRow(
      rec({ lastSnippet: null, lastFromMe: true, lastAuthorLabel: null }),
      NOW,
    );
    expect(row.lastMessageAt).toBe('2026-10-26T11:00:00.000Z');
    expect(row.snippet).toEqual({
      authorLabel: null,
      text: '',
      fromMe: true,
      attachment: null,
    });
  });

  describe('a reaction newer than the latest message (WhatsApp)', () => {
    const reaction = {
      emoji: '😂',
      fromMe: true,
      actorLabel: null,
      targetText: 'see you at 5',
      targetAttachmentKind: null,
    };

    it('the snippet names the reaction, the reactor and the target', () => {
      const row = presentRow(
        rec({
          lastActivityAt: new Date('2026-10-26T11:31:00.000Z'),
          reaction,
        }),
        NOW,
      );
      expect(row.snippet).toEqual({
        authorLabel: null,
        text: 'see you at 5',
        fromMe: true,
        attachment: null,
        reaction: {
          emoji: '😂',
          targetText: 'see you at 5',
          targetAttachment: null,
        },
      });
      // The time label and the sort follow the reaction.
      expect(row.lastMessageAt).toBe('2026-10-26T11:31:00.000Z');
    });

    it('their reaction on a photo: their name, the photo kind', () => {
      const row = presentRow(
        rec({
          reaction: {
            emoji: '❤️',
            fromMe: false,
            actorLabel: 'Maya',
            targetText: '',
            targetAttachmentKind: 'image',
          },
        }),
        NOW,
      );
      expect(row.snippet).toEqual({
        authorLabel: 'Maya',
        text: '',
        fromMe: false,
        attachment: 'image',
        reaction: { emoji: '❤️', targetText: '', targetAttachment: 'image' },
      });
    });

    it('an unknown target attachment kind never reaches the client', () => {
      const row = presentRow(
        rec({ reaction: { ...reaction, targetAttachmentKind: 'sticker' } }),
        NOW,
      );
      expect(row.snippet.reaction?.targetAttachment).toBeNull();
      expect(row.snippet.attachment).toBeNull();
    });

    it('no reaction: the latest message snippet, no reaction key', () => {
      const row = presentRow(rec({ reaction: null }), NOW);
      expect(row.snippet).not.toHaveProperty('reaction');
      expect(row.snippet.text).toBe('hi');
    });
  });
});
