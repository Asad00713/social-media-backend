import type { InboxItem } from '../../../drizzle/schema/inbox.schema';
import type { InboxNote } from '../../../drizzle/schema/inbox-notes.schema';
import type { ScheduledInboxMessage } from '../../../drizzle/schema/scheduled-inbox-messages.schema';
import {
  contactOf,
  deliveryOf,
  dmByPlatformIdOf,
  editedAtOf,
  locationOf,
  mediaPlaceholderOf,
  messageEntryOf,
  templateOf,
  noteEntryOf,
  replyToOf,
  scheduledEntryOf,
} from './timeline-entry';

const row = (over: Partial<InboxItem> = {}): InboxItem =>
  ({
    id: 'i1',
    fromMe: false,
    authorHandle: 'ana',
    authorDisplayName: 'Ana',
    authorAvatarUrl: 'https://a/x.png',
    text: 'hello',
    platformCreatedAt: new Date('2026-10-26T10:00:00.000Z'),
    metadata: {},
    ...over,
  }) as InboxItem;

describe('messageEntryOf', () => {
  it('maps an inbound row to from: them', () => {
    expect(messageEntryOf(row(), null, false)).toEqual({
      kind: 'message',
      id: 'i1',
      from: 'them',
      author: {
        handle: 'ana',
        displayName: 'Ana',
        avatarUrl: 'https://a/x.png',
      },
      text: 'hello',
      at: '2026-10-26T10:00:00.000Z',
      attachments: [],
      sentBy: null,
      canDelete: false,
    });
  });

  it('maps an outbound row to from: me and carries sentBy', () => {
    const by = { id: 'u1', name: 'Sam', avatarUrl: null };
    const e = messageEntryOf(row({ fromMe: true }), by, true);
    expect(e).toMatchObject({ from: 'me', sentBy: by, canDelete: true });
  });

  it('uses text: "" when the text is null', () => {
    expect(messageEntryOf(row({ text: null }), null, false)).toMatchObject({
      text: '',
    });
  });

  it('reads attachments from metadata and fills the optional fields with null', () => {
    const e = messageEntryOf(
      row({
        metadata: {
          attachments: [
            { kind: 'image', url: 'https://a/1.png' },
            {
              kind: 'voice',
              url: 'https://a/2.ogg',
              contentType: 'audio/ogg',
              thumbnailUrl: 'https://a/t.png',
            },
          ],
        },
      }),
      null,
      false,
    );
    expect(e).toMatchObject({
      attachments: [
        {
          kind: 'image',
          url: 'https://a/1.png',
          contentType: null,
          thumbnailUrl: null,
        },
        {
          kind: 'voice',
          url: 'https://a/2.ogg',
          contentType: 'audio/ogg',
          thumbnailUrl: 'https://a/t.png',
        },
      ],
    });
  });

  it('keeps the file name and byte size, and an old row without them reads null', () => {
    const e = messageEntryOf(
      row({
        metadata: {
          attachments: [
            {
              kind: 'file',
              url: 'https://a/3f9a.pdf',
              contentType: 'application/pdf',
              name: 'Q3 report.pdf',
              size: 48213,
            },
            { kind: 'image', url: 'https://a/1.png' },
            // A malformed name or size is dropped, not shown.
            { kind: 'file', url: 'https://a/x.bin', name: 7, size: '12' },
          ],
        },
      }),
      null,
      false,
    );
    expect(e.attachments).toEqual([
      {
        kind: 'file',
        url: 'https://a/3f9a.pdf',
        contentType: 'application/pdf',
        thumbnailUrl: null,
        name: 'Q3 report.pdf',
        size: 48213,
      },
      {
        kind: 'image',
        url: 'https://a/1.png',
        contentType: null,
        thumbnailUrl: null,
        name: null,
        size: null,
      },
      {
        kind: 'file',
        url: 'https://a/x.bin',
        contentType: null,
        thumbnailUrl: null,
        name: null,
        size: null,
      },
    ]);
  });
});

const sam = { id: 'u1', name: 'Sam', avatarUrl: null };
const bo = { id: 'u2', name: 'Bo', avatarUrl: 'https://a/bo.png' };

const note = (over: Partial<InboxNote> = {}): InboxNote =>
  ({
    id: 'n1',
    authorUserId: 'u1',
    body: 'call them back',
    mentionedUserIds: ['u2'],
    createdAt: new Date('2026-10-26T11:00:00.000Z'),
    ...over,
  }) as InboxNote;

describe('noteEntryOf', () => {
  it('maps a note and lets its author delete it', () => {
    expect(noteEntryOf(note(), sam, [bo], 'u1')).toEqual({
      kind: 'note',
      id: 'n1',
      author: sam,
      body: 'call them back',
      mentions: [bo],
      at: '2026-10-26T11:00:00.000Z',
      canDelete: true,
    });
  });

  it('does not let another viewer delete it', () => {
    expect(noteEntryOf(note(), sam, [], 'u2')).toMatchObject({
      canDelete: false,
      mentions: [],
    });
  });

  it('never grants delete on an authorless note', () => {
    expect(
      noteEntryOf(note({ authorUserId: null }), sam, [], 'u1'),
    ).toMatchObject({ canDelete: false });
  });
});

const sched = (
  over: Partial<ScheduledInboxMessage> = {},
): ScheduledInboxMessage =>
  ({
    id: 's1',
    text: 'later reply',
    scheduledAt: new Date('2026-10-27T09:00:00.000Z'),
    status: 'pending',
    errorMessage: null,
    parentItemId: 'i1',
    attachments: [],
    ...over,
  }) as ScheduledInboxMessage;

describe('scheduledEntryOf', () => {
  it('maps a pending scheduled reply', () => {
    expect(scheduledEntryOf(sched(), sam)).toEqual({
      kind: 'scheduled',
      id: 's1',
      text: 'later reply',
      attachments: [],
      sendAt: '2026-10-27T09:00:00.000Z',
      by: sam,
      status: 'pending',
      error: null,
      parentItemId: 'i1',
      replyToItemId: null,
    });
  });

  it('a scheduled DM reply names its target as replyToItemId, not parentItemId', () => {
    expect(
      scheduledEntryOf(sched({ type: 'dm', parentItemId: 'dm-parent' }), sam),
    ).toMatchObject({ parentItemId: null, replyToItemId: 'dm-parent' });
  });

  it('a scheduled comment reply keeps parentItemId and no reply target', () => {
    expect(
      scheduledEntryOf(sched({ type: 'comment', parentItemId: 'c1' }), sam),
    ).toMatchObject({ parentItemId: 'c1', replyToItemId: null });
  });

  it('maps a failed one with its error and no author', () => {
    expect(
      scheduledEntryOf(
        sched({ status: 'failed', errorMessage: 'token expired' }),
        null,
      ),
    ).toMatchObject({ status: 'failed', error: 'token expired', by: null });
  });

  it('defaults attachments and parentItemId when absent', () => {
    const e = scheduledEntryOf(
      sched({
        attachments: undefined as never,
        parentItemId: null,
        status: 'sending',
      }),
      null,
    );
    expect(e).toMatchObject({
      attachments: [],
      parentItemId: null,
      status: 'pending',
    });
  });

  it('passes attachments through', () => {
    const a = {
      kind: 'image' as const,
      url: 'https://a/i.png',
      contentType: null,
      thumbnailUrl: null,
    };
    expect(scheduledEntryOf(sched({ attachments: [a] }), null)).toMatchObject({
      attachments: [a],
    });
  });
});

describe('template and delivery on a message entry', () => {
  const template = {
    templateId: 'tpl-1',
    name: 'order_confirmation',
    language: 'en_US',
    category: 'UTILITY',
    header: { kind: 'text', text: 'Your order is confirmed' },
    body: 'Hi Amy, thanks for your order #1042.',
    footer: 'Daybreak Coffee · Elm St',
    buttons: [{ type: 'URL', text: 'Track order' }],
  };
  const delivery = {
    state: 'read',
    at: '2026-12-16T10:05:00.000Z',
    error: null,
  };

  it('carries metadata.template (without language) and metadata.delivery', () => {
    const e = messageEntryOf(
      row({ fromMe: true, metadata: { template, delivery } }),
      null,
      false,
    );
    if (e.kind !== 'message') throw new Error('expected a message entry');
    expect(e.template).toEqual({
      templateId: 'tpl-1',
      name: 'order_confirmation',
      category: 'UTILITY',
      header: { kind: 'text', text: 'Your order is confirmed' },
      body: 'Hi Amy, thanks for your order #1042.',
      footer: 'Daybreak Coffee · Elm St',
      buttons: [{ type: 'URL', text: 'Track order' }],
    });
    expect('language' in (e.template ?? {})).toBe(false);
    expect(e.delivery).toEqual(delivery);
  });

  it('leaves both keys out when the row has neither', () => {
    const e = messageEntryOf(row(), null, false);
    expect('template' in e).toBe(false);
    expect('delivery' in e).toBe(false);
  });

  it('drops a delivery with an unknown state', () => {
    const e = messageEntryOf(
      row({ metadata: { delivery: { ...delivery, state: 'bogus' } } }),
      null,
      false,
    );
    expect('delivery' in e).toBe(false);
  });

  it('drops a template without a name', () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { name: _name, ...nameless } = template;
    const e = messageEntryOf(
      row({ metadata: { template: nameless } }),
      null,
      false,
    );
    expect('template' in e).toBe(false);
  });

  it('keeps a failed delivery with its error', () => {
    const failed = {
      state: 'failed',
      at: '2026-12-16T10:05:00.000Z',
      error: {
        code: 'UNDELIVERABLE',
        metaCode: 131026,
        title: 'Not delivered: this number can’t receive WhatsApp messages.',
        detail: 'Meta error 131026.',
      },
    };
    expect(deliveryOf({ delivery: failed })).toEqual(failed);
  });

  it('drops a delivery whose error is malformed', () => {
    expect(
      deliveryOf({
        delivery: { ...delivery, state: 'failed', error: { code: 'NOPE' } },
      }),
    ).toBeUndefined();
  });

  it('reads a media header, a location header, and no header', () => {
    expect(
      templateOf({
        template: {
          ...template,
          header: {
            kind: 'document',
            url: 'https://cdn.x/i.pdf',
            filename: 'i.pdf',
          },
        },
      })?.header,
    ).toEqual({
      kind: 'document',
      url: 'https://cdn.x/i.pdf',
      filename: 'i.pdf',
    });
    expect(
      templateOf({
        template: {
          ...template,
          header: { kind: 'location', name: 'Daybreak', address: '12 Elm St' },
        },
      })?.header,
    ).toEqual({ kind: 'location', name: 'Daybreak', address: '12 Elm St' });
    const bare = templateOf({
      template: { ...template, header: null, footer: null },
    });
    expect(bare).toMatchObject({ header: null, footer: null });
  });

  it('drops a template with a malformed header or button', () => {
    expect(
      templateOf({ template: { ...template, header: { kind: 'image' } } }),
    ).toBeUndefined();
    expect(
      templateOf({ template: { ...template, buttons: [{ type: 'URL' }] } }),
    ).toBeUndefined();
  });

  it('reads nothing from empty or non-object metadata', () => {
    expect(templateOf(null)).toBeUndefined();
    expect(deliveryOf(null)).toBeUndefined();
  });
});

describe('mediaPlaceholder and editedAt on a message entry', () => {
  it('carries a placeholder with an unknown kind', () => {
    const e = messageEntryOf(
      row({ metadata: { mediaPlaceholder: { kind: null } } }),
      null,
      false,
    );
    if (e.kind !== 'message') throw new Error('expected a message entry');
    expect(e.mediaPlaceholder).toEqual({ kind: null });
  });

  it('carries a placeholder with a known kind', () => {
    const e = messageEntryOf(
      row({ metadata: { mediaPlaceholder: { kind: 'image' } } }),
      null,
      false,
    );
    if (e.kind !== 'message') throw new Error('expected a message entry');
    expect(e.mediaPlaceholder).toEqual({ kind: 'image' });
  });

  it('drops a placeholder with a bogus kind or shape', () => {
    expect(
      mediaPlaceholderOf({ mediaPlaceholder: { kind: 'sticker' } }),
    ).toBeUndefined();
    expect(mediaPlaceholderOf({ mediaPlaceholder: 'image' })).toBeUndefined();
    expect(mediaPlaceholderOf(null)).toBeUndefined();
  });

  it('carries metadata.editedAt', () => {
    const e = messageEntryOf(
      row({ metadata: { editedAt: '2026-12-17T10:00:00.000Z' } }),
      null,
      false,
    );
    if (e.kind !== 'message') throw new Error('expected a message entry');
    expect(e.editedAt).toBe('2026-12-17T10:00:00.000Z');
  });

  it('ignores a non-string editedAt', () => {
    expect(editedAtOf({ editedAt: 12 })).toBeUndefined();
    expect(editedAtOf({ editedAt: '' })).toBeUndefined();
  });

  it('leaves both keys out of a plain row', () => {
    const e = messageEntryOf(row(), null, false);
    expect('mediaPlaceholder' in e).toBe(false);
    expect('editedAt' in e).toBe(false);
  });
});

describe('contact and location on a message entry', () => {
  it('reads a stored contact card and location', () => {
    const contact = {
      name: 'Ana',
      phones: ['+16505551234'],
      emails: ['a@x.io'],
    };
    const location = {
      latitude: 1.5,
      longitude: -2.5,
      name: 'Cafe',
      address: null,
    };
    expect(
      messageEntryOf(row({ metadata: { contact } }), null, false),
    ).toMatchObject({ contact });
    expect(
      messageEntryOf(row({ metadata: { location } }), null, false),
    ).toMatchObject({ location });
  });

  it('a row without them has no contact / location key', () => {
    const e = messageEntryOf(row(), null, false);
    expect(e).not.toHaveProperty('contact');
    expect(e).not.toHaveProperty('location');
  });

  it.each([
    ['missing latitude', { longitude: 1, name: null, address: null }],
    ['latitude out of range', { latitude: 91, longitude: 1 }],
    ['longitude out of range', { latitude: 1, longitude: 181 }],
    ['NaN', { latitude: NaN, longitude: 1 }],
    ['not an object', 'Paris'],
    ['an array', [1, 2]],
  ])('junk location (%s) → absent', (_label, location) => {
    expect(locationOf({ location })).toBeUndefined();
    const e = messageEntryOf(row({ metadata: { location } }), null, false);
    expect(e).not.toHaveProperty('location');
  });

  it('a location with junk name / address keeps the place, with null text', () => {
    expect(
      locationOf({
        location: { latitude: 0, longitude: 0, name: 7, address: ' ' },
      }),
    ).toEqual({ latitude: 0, longitude: 0, name: null, address: null });
  });

  it.each([
    ['no name', { phones: ['+16505551234'], emails: [] }],
    ['blank name', { name: ' ', phones: [], emails: [] }],
    ['non-text name', { name: 5, phones: [], emails: [] }],
    ['not an object', 'Ana'],
    ['null', null],
  ])('junk contact (%s) → absent', (_label, contact) => {
    expect(contactOf({ contact })).toBeUndefined();
    const e = messageEntryOf(row({ metadata: { contact } }), null, false);
    expect(e).not.toHaveProperty('contact');
  });

  it('a contact drops non-text phones / emails and reads a non-list as empty', () => {
    expect(
      contactOf({
        contact: {
          name: 'Ana',
          phones: ['+1 650 555 1234', 42, null],
          emails: 'a@x.io',
        },
      }),
    ).toEqual({ name: 'Ana', phones: ['+16505551234'], emails: [] });
  });

  it('metadata that is not an object reads no card', () => {
    expect(contactOf(null)).toBeUndefined();
    expect(locationOf(['x'] as never)).toBeUndefined();
  });
});

describe('replyToOf', () => {
  const parent = row({
    id: 'p1',
    platformItemId: 'm-1',
    text: '  the question  ',
  });
  const map = new Map([['m-1', parent]]);

  it('quotes the answered message by its author', () => {
    expect(replyToOf(row({ platformParentId: 'm-1' }), map, 'discord')).toEqual(
      {
        authorName: 'Ana',
        text: 'the question',
        attachment: null,
        thumbnailUrl: null,
      },
    );
  });

  it('names our own message You, falls back to the handle', () => {
    const mine = new Map([
      ['m-1', row({ fromMe: true, platformItemId: 'm-1' })],
    ]);
    expect(
      replyToOf(row({ platformParentId: 'm-1' }), mine, 'discord')?.authorName,
    ).toBe('You');
    const handleOnly = new Map([
      ['m-1', row({ authorDisplayName: null, platformItemId: 'm-1' })],
    ]);
    expect(
      replyToOf(row({ platformParentId: 'm-1' }), handleOnly, 'discord')
        ?.authorName,
    ).toBe('ana');
  });

  it('cuts a long quote to 140 characters with an ellipsis', () => {
    const long = new Map([
      ['m-1', row({ platformItemId: 'm-1', text: 'x'.repeat(300) })],
    ]);
    const q = replyToOf(row({ platformParentId: 'm-1' }), long, 'discord')!;
    expect(Array.from(q.text)).toHaveLength(140);
    expect(q.text.endsWith('…')).toBe(true);
  });

  it('is null when the answered message is not in the thread', () => {
    expect(
      replyToOf(row({ platformParentId: 'gone' }), map, 'discord'),
    ).toBeNull();
  });

  it('is undefined when the message answers nothing or names itself', () => {
    expect(
      replyToOf(row({ platformParentId: null }), map, 'discord'),
    ).toBeUndefined();
    expect(
      replyToOf(
        row({ platformItemId: 'm-1', platformParentId: 'm-1' }),
        map,
        'discord',
      ),
    ).toBeUndefined();
  });

  it('quotes on Discord, Telegram, Facebook, Instagram and WhatsApp only', () => {
    const reply = row({ platformParentId: 'm-1' });
    for (const p of [
      'discord',
      'telegram',
      'facebook',
      'instagram',
      'whatsapp',
    ])
      expect(replyToOf(reply, map, p)).toMatchObject({ text: 'the question' });
    // Mastodon chains every status to the previous one; a Slack parent is
    // the thread root. Neither is a message the user chose to answer.
    for (const p of ['mastodon', 'slack', 'bluesky'])
      expect(replyToOf(reply, map, p)).toBeUndefined();
    expect(replyToOf(row({ platformParentId: 'gone' }), map, 'slack')).toBe(
      undefined,
    );
  });

  it('names the first valid attachment of an image-only parent', () => {
    const img = new Map([
      [
        'm-1',
        row({
          platformItemId: 'm-1',
          text: null,
          metadata: {
            attachments: [
              { kind: 'image' },
              { kind: 'sticker', url: 'https://x/s.webp' },
              { kind: 'image', url: 'https://x/a.jpg' },
              { kind: 'file', url: 'https://x/f.pdf' },
            ],
          },
        }),
      ],
    ]);
    expect(replyToOf(row({ platformParentId: 'm-1' }), img, 'discord')).toEqual(
      {
        authorName: 'Ana',
        text: '',
        attachment: 'image',
        thumbnailUrl: 'https://x/a.jpg',
      },
    );
  });

  it('falls back to a media placeholder kind; a deleted parent shows none', () => {
    const ph = new Map([
      [
        'm-1',
        row({
          platformItemId: 'm-1',
          metadata: { mediaPlaceholder: { kind: 'video' } },
        }),
      ],
    ]);
    expect(
      replyToOf(row({ platformParentId: 'm-1' }), ph, 'discord')?.attachment,
    ).toBe('video');
    const gone = new Map([
      [
        'm-1',
        row({
          platformItemId: 'm-1',
          metadata: {
            deletedAt: '2026-12-19T10:00:00.000Z',
            attachments: [{ kind: 'image', url: 'https://x/a.jpg' }],
          },
        }),
      ],
    ]);
    expect(
      replyToOf(row({ platformParentId: 'm-1' }), gone, 'discord')?.attachment,
    ).toBeNull();
  });

  it('never leaves the author blank', () => {
    const nameless = new Map([
      [
        'm-1',
        row({
          platformItemId: 'm-1',
          authorDisplayName: null,
          authorHandle: null,
        }),
      ],
    ]);
    expect(
      replyToOf(row({ platformParentId: 'm-1' }), nameless, 'discord')
        ?.authorName,
    ).toBe('Someone');
    const empty = new Map([
      [
        'm-1',
        row({ platformItemId: 'm-1', authorDisplayName: '', authorHandle: '' }),
      ],
    ]);
    expect(
      replyToOf(row({ platformParentId: 'm-1' }), empty, 'discord')?.authorName,
    ).toBe('Someone');
  });
});

describe('replyToOf — thumbnail of the answered message', () => {
  const quoteOf = (metadata: Record<string, unknown>) =>
    replyToOf(
      row({ platformParentId: 'm-1' }),
      new Map([['m-1', row({ platformItemId: 'm-1', metadata })]]),
      'whatsapp',
    );

  it('an image parent: its url', () => {
    expect(
      quoteOf({
        attachments: [{ kind: 'image', url: 'https://r2/p.jpg' }],
      }),
    ).toMatchObject({ attachment: 'image', thumbnailUrl: 'https://r2/p.jpg' });
  });

  it('an image parent with a thumbnail: the thumbnail, not the full image', () => {
    expect(
      quoteOf({
        attachments: [
          {
            kind: 'image',
            url: 'https://r2/p.webp',
            thumbnailUrl: 'https://r2/p-thumb.jpg',
          },
        ],
      }),
    ).toMatchObject({
      attachment: 'image',
      thumbnailUrl: 'https://r2/p-thumb.jpg',
    });
  });

  it('a video parent: its thumbnail when it has one, else null', () => {
    expect(
      quoteOf({
        attachments: [
          {
            kind: 'video',
            url: 'https://r2/v.mp4',
            thumbnailUrl: 'https://r2/v.jpg',
          },
        ],
      }),
    ).toMatchObject({ attachment: 'video', thumbnailUrl: 'https://r2/v.jpg' });
    expect(
      quoteOf({ attachments: [{ kind: 'video', url: 'https://r2/v.mp4' }] }),
    ).toMatchObject({ attachment: 'video', thumbnailUrl: null });
  });

  it('a file, audio or voice parent has none', () => {
    for (const kind of ['file', 'audio', 'voice'])
      expect(
        quoteOf({ attachments: [{ kind, url: 'https://r2/f.pdf' }] }),
      ).toMatchObject({ attachment: kind, thumbnailUrl: null });
  });

  it('uses the FIRST valid attachment only', () => {
    expect(
      quoteOf({
        attachments: [
          { kind: 'image' },
          { kind: 'file', url: 'https://r2/f.pdf' },
          { kind: 'image', url: 'https://r2/p.jpg' },
        ],
      }),
    ).toMatchObject({ attachment: 'file', thumbnailUrl: null });
  });

  it('a deleted parent, a placeholder or a text parent has none', () => {
    expect(
      quoteOf({
        deletedAt: '2026-12-19T10:00:00.000Z',
        attachments: [{ kind: 'image', url: 'https://r2/p.jpg' }],
      }),
    ).toMatchObject({ attachment: null, thumbnailUrl: null });
    expect(quoteOf({ mediaPlaceholder: { kind: 'image' } })).toMatchObject({
      attachment: 'image',
      thumbnailUrl: null,
    });
    expect(quoteOf({})).toMatchObject({ attachment: null, thumbnailUrl: null });
  });
});

describe('replyToOf — a reply we chose on a chain platform (Mastodon)', () => {
  const parent = row({ platformItemId: 's-1', text: 'which size?' });
  const map = new Map([['s-1', parent]]);

  it('an inbound chain reply is not quoted', () => {
    expect(
      replyToOf(row({ platformParentId: 's-1' }), map, 'mastodon'),
    ).toBeUndefined();
  });

  it('our sent reply marked replyChosen is quoted', () => {
    const ours = row({
      fromMe: true,
      platformParentId: 's-1',
      metadata: { replyChosen: true },
    });
    expect(replyToOf(ours, map, 'mastodon')).toEqual({
      authorName: 'Ana',
      text: 'which size?',
      attachment: null,
      thumbnailUrl: null,
    });
    // The chosen message is not loaded: same meaning as on every platform.
    expect(
      replyToOf(
        row({ platformParentId: 'gone', metadata: { replyChosen: true } }),
        map,
        'mastodon',
      ),
    ).toBeNull();
  });

  it('only a literal true counts', () => {
    expect(
      replyToOf(
        row({ platformParentId: 's-1', metadata: { replyChosen: 'true' } }),
        map,
        'mastodon',
      ),
    ).toBeUndefined();
  });
});

describe('dmByPlatformIdOf — every platform id of one send finds its row', () => {
  const multi = row({
    id: 'sent-3-photos',
    fromMe: true,
    platformItemId: 'wamid.3',
    text: 'our photos',
    metadata: {
      platformAliases: ['wamid.1', 'wamid.2'],
      attachments: [{ kind: 'image', url: 'https://r2/1.jpg' }],
    },
  });

  it('a reply to an earlier message of the send is quoted from that row', () => {
    const map = dmByPlatformIdOf([multi]);
    expect(map.get('wamid.3')).toBe(multi);
    expect(map.get('wamid.1')).toBe(multi);
    expect(map.get('wamid.2')).toBe(multi);
    expect(
      replyToOf(row({ platformParentId: 'wamid.1' }), map, 'whatsapp'),
    ).toEqual({
      authorName: 'You',
      text: 'our photos',
      attachment: 'image',
      thumbnailUrl: 'https://r2/1.jpg',
    });
  });

  it('a row stored under the id itself wins over an alias of another row', () => {
    const own = row({ id: 'echo-row', platformItemId: 'wamid.2' });
    expect(dmByPlatformIdOf([multi, own]).get('wamid.2')).toBe(own);
    expect(dmByPlatformIdOf([own, multi]).get('wamid.2')).toBe(own);
  });

  it('ignores aliases that are not a list of strings', () => {
    const bad = row({
      platformItemId: 'm-9',
      metadata: { platformAliases: 'm-8' },
    });
    const mixed = row({
      platformItemId: 'm-7',
      metadata: { platformAliases: [6, null, 'm-5'] },
    });
    const map = dmByPlatformIdOf([bad, mixed]);
    expect([...map.keys()].sort()).toEqual(['m-5', 'm-7', 'm-9']);
  });
});

describe('reactions on a message entry', () => {
  const withReactions = (reactions: unknown) =>
    messageEntryOf(row({ metadata: { reactions } }), null, false).reactions;

  it('groups by emoji, ours first, then by count', () => {
    expect(
      withReactions({
        u1: '❤️',
        u2: '😂',
        u3: '😂',
        me: '👍',
        u4: '👍',
        u5: '😂',
      }),
    ).toEqual([
      { emoji: '👍', count: 2, isMine: true },
      { emoji: '😂', count: 3, isMine: false },
      { emoji: '❤️', count: 1, isMine: false },
    ]);
  });

  it('keeps the first-seen order between equal counts', () => {
    expect(withReactions({ a: '😮', b: '🙏', c: '😢' })).toEqual([
      { emoji: '😮', count: 1, isMine: false },
      { emoji: '🙏', count: 1, isMine: false },
      { emoji: '😢', count: 1, isMine: false },
    ]);
  });

  it('marks ours even when it is the only one', () => {
    expect(withReactions({ me: '🙏' })).toEqual([
      { emoji: '🙏', count: 1, isMine: true },
    ]);
  });

  it.each([
    ['no reactions key', undefined],
    ['an empty object', {}],
    ['an array', ['👍']],
    ['a string', '👍'],
    ['only empty or non-string values', { a: '', b: null, c: 3, d: {} }],
  ])('is absent for %s', (_name, reactions) => {
    const entry = messageEntryOf(
      row({ metadata: reactions === undefined ? {} : { reactions } }),
      null,
      false,
    );
    expect('reactions' in entry).toBe(false);
  });

  it('skips malformed values and keeps the rest', () => {
    expect(withReactions({ a: '', b: 7, me: '👍' })).toEqual([
      { emoji: '👍', count: 1, isMine: true },
    ]);
  });
});

describe('canEdit on a message entry', () => {
  const ours = (over: Partial<InboxItem> = {}) =>
    row({
      fromMe: true,
      platform: 'telegram',
      platformItemId: '42',
      text: 'hello',
      ...over,
    } as Partial<InboxItem>);
  const canEdit = (it: InboxItem) => messageEntryOf(it, null, false).canEdit;

  it.each(['telegram', 'discord', 'mastodon', 'slack'])(
    'is true for our text message on %s',
    (platform) => {
      expect(canEdit(ours({ platform } as Partial<InboxItem>))).toBe(true);
    },
  );

  it.each(['whatsapp', 'facebook', 'instagram', 'bluesky'])(
    'is absent on %s',
    (platform) => {
      expect(canEdit(ours({ platform } as Partial<InboxItem>))).toBeUndefined();
    },
  );

  it.each([
    ['their message', { fromMe: false }],
    ['a deleted message', { metadata: { deletedAt: '2026-12-22T00:00:00Z' } }],
    ['no platform id', { platformItemId: '' }],
    ['no text', { text: '' }],
    ['null text', { text: null }],
    [
      'attachments',
      {
        metadata: {
          attachments: [{ kind: 'image', url: 'https://x/a.jpg' }],
        },
      },
    ],
    [
      'a contact card',
      { metadata: { contact: { name: 'Sara', phones: [], emails: [] } } },
    ],
    ['a location', { metadata: { location: { latitude: 1, longitude: 2 } } }],
    ['a template', { metadata: { template: { name: 't', body: 'b' } } }],
    ['a media placeholder', { metadata: { mediaPlaceholder: { kind: null } } }],
  ])('is absent for %s', (_name, over) => {
    expect(canEdit(ours(over as Partial<InboxItem>))).toBeUndefined();
  });

  it('stays true after an edit and with reactions', () => {
    expect(
      canEdit(
        ours({
          metadata: {
            editedAt: '2026-12-22T00:00:00Z',
            reactions: { me: '👍' },
          },
        }),
      ),
    ).toBe(true);
  });
});
