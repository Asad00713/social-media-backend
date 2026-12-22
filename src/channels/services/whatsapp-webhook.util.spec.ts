import {
  contextIdOf,
  mediaOf,
  parseWhatsAppMessages,
  parseWhatsAppReactions,
  parseWhatsAppStatuses,
  reactionOf,
} from './whatsapp-webhook.util';

const payload = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA_ID',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: {
              display_phone_number: '15550000000',
              phone_number_id: '1010',
            },
            contacts: [{ profile: { name: 'Asad' }, wa_id: '15551234567' }],
            messages: [
              {
                from: '15551234567',
                id: 'wamid.HBgL',
                timestamp: '1719400000',
                type: 'text',
                text: { body: 'Hi, is this available?' },
                referral: { source_type: 'ad', source_id: 'AD123' },
              },
            ],
          },
        },
      ],
    },
  ],
};

describe('parseWhatsAppMessages', () => {
  it('extracts a text message with author + ad referral', () => {
    const [m] = parseWhatsAppMessages(payload);
    expect(m.phoneNumberId).toBe('1010');
    expect(m.fromWaId).toBe('15551234567');
    expect(m.messageId).toBe('wamid.HBgL');
    expect(m.text).toBe('Hi, is this available?');
    expect(m.authorName).toBe('Asad');
    expect(m.isText).toBe(true);
    expect(m.timestamp.getTime()).toBe(1719400000 * 1000);
    expect(m.referral?.source_id).toBe('AD123');
  });

  it('marks non-text (e.g. image) as isText=false', () => {
    const img = JSON.parse(JSON.stringify(payload));
    img.entry[0].changes[0].value.messages[0] = {
      from: '15551234567',
      id: 'wamid.IMG',
      timestamp: '1719400001',
      type: 'image',
      image: { id: 'media123' },
    };
    const [m] = parseWhatsAppMessages(img);
    expect(m.isText).toBe(false);
    expect(m.text).toBe('');
  });

  it('returns [] for status-only callbacks (delivery/read receipts)', () => {
    const status = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'X',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1010' },
                statuses: [{ id: 'wamid.X', status: 'delivered' }],
              },
            },
          ],
        },
      ],
    };
    expect(parseWhatsAppMessages(status)).toEqual([]);
  });
});

describe('parseWhatsAppMessages — media', () => {
  const wrap = (msg: any) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: '1010' },
              contacts: [{ profile: { name: 'Asad' }, wa_id: '15551234567' }],
              messages: [
                {
                  from: '15551234567',
                  id: 'wamid.M',
                  timestamp: '1719400000',
                  ...msg,
                },
              ],
            },
          },
        ],
      },
    ],
  });

  it('captures an image with caption', () => {
    const [m] = parseWhatsAppMessages(
      wrap({
        type: 'image',
        image: { id: 'mid', mime_type: 'image/jpeg', caption: 'look' },
      }),
    );
    expect(m.isText).toBe(false);
    expect(m.media).toEqual({
      mediaId: 'mid',
      kind: 'image',
      mimeType: 'image/jpeg',
      caption: 'look',
      filename: undefined,
    });
    expect(m.text).toBe('look');
  });

  it('maps a voice note (audio.voice=true) to kind voice', () => {
    const [m] = parseWhatsAppMessages(
      wrap({
        type: 'audio',
        audio: { id: 'a1', mime_type: 'audio/ogg', voice: true },
      }),
    );
    expect(m.media?.kind).toBe('voice');
  });

  it('maps non-voice audio to kind audio', () => {
    const [m] = parseWhatsAppMessages(
      wrap({ type: 'audio', audio: { id: 'a2', mime_type: 'audio/mpeg' } }),
    );
    expect(m.media?.kind).toBe('audio');
  });

  it('maps a document to kind file with filename', () => {
    const [m] = parseWhatsAppMessages(
      wrap({
        type: 'document',
        document: {
          id: 'd1',
          mime_type: 'application/pdf',
          filename: 'invoice.pdf',
          caption: 'bill',
        },
      }),
    );
    expect(m.media).toEqual({
      mediaId: 'd1',
      kind: 'file',
      mimeType: 'application/pdf',
      caption: 'bill',
      filename: 'invoice.pdf',
    });
  });

  it('maps a sticker to kind image', () => {
    const [m] = parseWhatsAppMessages(
      wrap({ type: 'sticker', sticker: { id: 's1', mime_type: 'image/webp' } }),
    );
    expect(m.media?.kind).toBe('image');
  });

  it('captures a video', () => {
    const [m] = parseWhatsAppMessages(
      wrap({ type: 'video', video: { id: 'v1', mime_type: 'video/mp4' } }),
    );
    expect(m.media?.kind).toBe('video');
  });

  it('parses a location: its data, and its name as the note', () => {
    const [loc] = parseWhatsAppMessages(
      wrap({
        type: 'location',
        location: {
          latitude: 37.4847,
          longitude: -122.1477,
          name: 'Philz Coffee',
          address: '101 Forest Ave, Palo Alto',
          url: 'https://philzcoffee.com',
        },
      }),
    );
    expect(loc.isText).toBe(false);
    expect(loc.note).toBe('Philz Coffee');
    expect(loc.location).toEqual({
      latitude: 37.4847,
      longitude: -122.1477,
      name: 'Philz Coffee',
      address: '101 Forest Ave, Palo Alto',
    });
  });

  it('a location without a name reads its address, else Location', () => {
    const [byAddress] = parseWhatsAppMessages(
      wrap({
        type: 'location',
        location: { latitude: 1, longitude: 2, address: '12 Elm St' },
      }),
    );
    expect(byAddress.note).toBe('12 Elm St');
    const [bare] = parseWhatsAppMessages(
      wrap({ type: 'location', location: { latitude: 1, longitude: 2 } }),
    );
    expect(bare.note).toBe('Location');
    expect(bare.location).toEqual({
      latitude: 1,
      longitude: 2,
      name: null,
      address: null,
    });
  });

  it('a location without coordinates keeps the message, without a location', () => {
    const [junk] = parseWhatsAppMessages(
      wrap({ type: 'location', location: { name: 'Somewhere' } }),
    );
    expect(junk.note).toBe('Location');
    expect(junk).not.toHaveProperty('location');
    const [missing] = parseWhatsAppMessages(wrap({ type: 'location' }));
    expect(missing.note).toBe('Location');
    expect(missing).not.toHaveProperty('location');
  });

  it('parses the first shared contact: name, phones and emails', () => {
    const [con] = parseWhatsAppMessages(
      wrap({
        type: 'contacts',
        contacts: [
          {
            name: { formatted_name: 'Barbara J. Johnson', first_name: 'B' },
            phones: [
              {
                phone: '+1 (940) 555-1234',
                wa_id: '19405551234',
                type: 'HOME',
              },
              { wa_id: '16505550000' },
            ],
            emails: [{ email: 'bjohnson@example.com', type: 'WORK' }],
          },
          { name: { formatted_name: 'Second' } },
        ],
      }),
    );
    expect(con.note).toBe('Barbara J. Johnson');
    expect(con.contact).toEqual({
      name: 'Barbara J. Johnson',
      // A phone without `phone` falls back to its wa_id.
      phones: ['+19405551234', '+16505550000'],
      emails: ['bjohnson@example.com'],
    });
  });

  it('a contact without formatted_name is named from its parts', () => {
    const [con] = parseWhatsAppMessages(
      wrap({
        type: 'contacts',
        contacts: [{ name: { first_name: 'Ana', last_name: 'Diaz' } }],
      }),
    );
    expect(con.note).toBe('Ana Diaz');
    expect(con.contact).toEqual({ name: 'Ana Diaz', phones: [], emails: [] });
  });

  it('a contact without a name keeps the message as Contact, without a card', () => {
    for (const contacts of [
      [{ phones: [{ phone: '+16505551234' }] }],
      [],
      'junk',
      undefined,
    ]) {
      const [con] = parseWhatsAppMessages(wrap({ type: 'contacts', contacts }));
      expect(con.note).toBe('Contact');
      expect(con).not.toHaveProperty('contact');
    }
  });

  it('skips unsupported types (e.g. reaction)', () => {
    expect(
      parseWhatsAppMessages(
        wrap({ type: 'reaction', reaction: { emoji: '👍' } }),
      ),
    ).toEqual([]);
  });
});

describe('parseWhatsAppMessages — BSUID and edits', () => {
  const withMessage = (msg: Record<string, unknown>) => {
    const p = JSON.parse(JSON.stringify(payload));
    p.entry[0].changes[0].value.messages = [msg];
    return p;
  };

  it('falls back to from_user_id when the phone number is absent', () => {
    const [m] = parseWhatsAppMessages(
      withMessage({
        from_user_id: 'US.9',
        id: 'wamid.U',
        timestamp: '1719400000',
        type: 'text',
        text: { body: 'hi' },
      }),
    );
    expect(m.fromWaId).toBe('US.9');
  });

  it('prefers the phone number over the BSUID', () => {
    const [m] = parseWhatsAppMessages(
      withMessage({
        from: '15551234567',
        from_user_id: 'US.9',
        id: 'wamid.U',
        timestamp: '1719400000',
        type: 'text',
        text: { body: 'hi' },
      }),
    );
    expect(m.fromWaId).toBe('15551234567');
  });

  it('still skips edit and revoke messages (they are not new messages)', () => {
    const edit = withMessage({
      from: '15551234567',
      id: 'wamid.E',
      timestamp: '1719400000',
      type: 'edit',
      edit: {
        original_message_id: 'wamid.ORIG',
        message: { type: 'text', text: { body: 'new' } },
      },
    });
    const revoke = withMessage({
      from: '15551234567',
      id: 'wamid.R',
      timestamp: '1719400000',
      type: 'revoke',
      revoke: { original_message_id: 'wamid.ORIG' },
    });
    expect(parseWhatsAppMessages(edit)).toEqual([]);
    expect(parseWhatsAppMessages(revoke)).toEqual([]);
  });
});

describe('parseWhatsAppMessages — reply context', () => {
  type Message =
    (typeof payload)['entry'][0]['changes'][0]['value']['messages'][0];
  const withMessage = (msg: Record<string, unknown>) => {
    const p = structuredClone(payload);
    p.entry[0].changes[0].value.messages = [msg as unknown as Message];
    return p;
  };
  const text = {
    from: '15551234567',
    id: 'wamid.R',
    timestamp: '1719400000',
    type: 'text',
    text: { body: 'yes that one' },
  };

  it('a reply carries the wamid it answers (context.id)', () => {
    const [m] = parseWhatsAppMessages(
      withMessage({
        ...text,
        context: { from: '15550000000', id: 'wamid.PARENT' },
      }),
    );
    expect(m.parentMessageId).toBe('wamid.PARENT');
  });

  it('a media reply carries it too', () => {
    const [m] = parseWhatsAppMessages(
      withMessage({
        ...text,
        type: 'image',
        image: { id: 'media1' },
        context: { id: 'wamid.PARENT' },
      }),
    );
    expect(m.media?.kind).toBe('image');
    expect(m.parentMessageId).toBe('wamid.PARENT');
  });

  it('no context, or a context without an id (forwarded), answers nothing', () => {
    const [plain] = parseWhatsAppMessages(withMessage(text));
    expect(plain).not.toHaveProperty('parentMessageId');
    const [fwd] = parseWhatsAppMessages(
      withMessage({ ...text, context: { forwarded: true } }),
    );
    expect(fwd).not.toHaveProperty('parentMessageId');
  });
});

describe('contextIdOf', () => {
  it('reads only a non-blank string context.id', () => {
    expect(contextIdOf({ context: { id: 'wamid.P' } })).toBe('wamid.P');
    expect(contextIdOf({ context: { id: '  ' } })).toBeUndefined();
    expect(contextIdOf({ context: { id: 42 } })).toBeUndefined();
    expect(
      contextIdOf({ context: { frequently_forwarded: true } }),
    ).toBeUndefined();
    expect(
      contextIdOf({
        context: {
          referred_product: { catalog_id: 'c', product_retailer_id: 'p' },
        },
      }),
    ).toBeUndefined();
    expect(contextIdOf({ context: null })).toBeUndefined();
    expect(contextIdOf(null)).toBeUndefined();
    expect(contextIdOf('junk')).toBeUndefined();
  });
});

describe('mediaOf', () => {
  it('maps each media type to its kind', () => {
    expect(mediaOf('image', { id: '1' })?.kind).toBe('image');
    expect(mediaOf('sticker', { id: '1' })?.kind).toBe('image');
    expect(mediaOf('video', { id: '1' })?.kind).toBe('video');
    expect(mediaOf('audio', { id: '1' })?.kind).toBe('audio');
    expect(mediaOf('audio', { id: '1', voice: true })?.kind).toBe('voice');
    expect(mediaOf('document', { id: '1' })?.kind).toBe('file');
  });

  it('carries id, mime type, caption and (documents only) filename', () => {
    expect(
      mediaOf('document', {
        id: 'D1',
        mime_type: 'application/pdf',
        caption: 'cap',
        filename: 'a.pdf',
      }),
    ).toEqual({
      mediaId: 'D1',
      kind: 'file',
      mimeType: 'application/pdf',
      caption: 'cap',
      filename: 'a.pdf',
    });
    expect(mediaOf('image', { id: 'I', filename: 'x.png' })?.filename).toBe(
      undefined,
    );
  });

  it('returns null for non-media types and tolerates a missing node', () => {
    expect(mediaOf('text', { id: '1' })).toBeNull();
    expect(mediaOf('location', undefined)).toBeNull();
    expect(mediaOf('image', undefined)).toMatchObject({
      mediaId: '',
      kind: 'image',
    });
  });
});

describe('parseWhatsAppStatuses', () => {
  const wrap = (statuses: unknown, phoneNumberId: unknown = '1010') => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '15550000000',
                phone_number_id: phoneNumberId,
              },
              statuses,
            },
          },
        ],
      },
    ],
  });
  const status = (over: Record<string, unknown>) => ({
    id: 'wamid.A',
    status: 'sent',
    timestamp: '1719400000',
    recipient_id: '15551234567',
    ...over,
  });

  it('turns sent, delivered and read for one wamid into three entries with a Date', () => {
    const out = parseWhatsAppStatuses(
      wrap([
        status({ status: 'sent', timestamp: '1719400000' }),
        status({ status: 'delivered', timestamp: '1719400005' }),
        status({ status: 'read', timestamp: '1719400060' }),
      ]),
    );
    expect(out.map((s) => s.status)).toEqual(['sent', 'delivered', 'read']);
    expect(out.every((s) => s.messageId === 'wamid.A')).toBe(true);
    expect(out.every((s) => s.phoneNumberId === '1010')).toBe(true);
    expect(out.every((s) => s.recipientId === '15551234567')).toBe(true);
    expect(out[0].timestamp).toBeInstanceOf(Date);
    expect(out[0].timestamp.getTime()).toBe(1719400000 * 1000);
    expect(out[2].timestamp.getTime()).toBe(1719400060 * 1000);
    expect(out.every((s) => s.errors.length === 0)).toBe(true);
  });

  it('maps a failed status with its errors, error_data.details becoming details', () => {
    const [f] = parseWhatsAppStatuses(
      wrap([
        status({
          status: 'failed',
          errors: [
            {
              code: 131049,
              title:
                'This message was not delivered to maintain healthy ecosystem engagement.',
              message: 'Message undeliverable',
              error_data: { details: 'Healthy ecosystem engagement.' },
            },
          ],
        }),
      ]),
    );
    expect(f.status).toBe('failed');
    expect(f.errors).toEqual([
      {
        code: 131049,
        title:
          'This message was not delivered to maintain healthy ecosystem engagement.',
        message: 'Message undeliverable',
        details: 'Healthy ecosystem engagement.',
      },
    ]);
  });

  it('keeps a missing title, message or details as null and reads a numeric string code', () => {
    const [f] = parseWhatsAppStatuses(
      wrap([status({ status: 'failed', errors: [{ code: '131026' }] })]),
    );
    expect(f.errors).toEqual([
      { code: 131026, title: null, message: null, details: null },
    ]);
  });

  it('drops an error without a numeric code, and keeps the status', () => {
    const [f] = parseWhatsAppStatuses(
      wrap([
        status({
          status: 'failed',
          errors: [
            { title: 'no code' },
            { code: 'abc' },
            null,
            { code: 131050 },
          ],
        }),
      ]),
    );
    expect(f.errors.map((e) => e.code)).toEqual([131050]);
  });

  it.each(['deleted', 'warning', 'unknown', 'SENT', ''])(
    'drops a status of %p',
    (value) => {
      expect(parseWhatsAppStatuses(wrap([status({ status: value })]))).toEqual(
        [],
      );
    },
  );

  it('keeps the valid statuses next to a dropped one', () => {
    const out = parseWhatsAppStatuses(
      wrap([
        status({ status: 'deleted' }),
        status({ id: 'wamid.B', status: 'read' }),
      ]),
    );
    expect(out.map((s) => s.messageId)).toEqual(['wamid.B']);
  });

  it('returns [] for a messages-only payload', () => {
    expect(parseWhatsAppStatuses(payload)).toEqual([]);
  });

  it('returns [] when value.statuses is missing or not a list', () => {
    expect(parseWhatsAppStatuses(wrap(undefined))).toEqual([]);
    expect(parseWhatsAppStatuses(wrap('nope'))).toEqual([]);
    expect(
      parseWhatsAppStatuses(wrap({ id: 'wamid.A', status: 'read' })),
    ).toEqual([]);
  });

  it('skips malformed entries: no wamid, a bad time, no phone number id', () => {
    expect(parseWhatsAppStatuses(wrap([status({ id: undefined })]))).toEqual(
      [],
    );
    expect(parseWhatsAppStatuses(wrap([status({ id: '' })]))).toEqual([]);
    expect(
      parseWhatsAppStatuses(wrap([status({ timestamp: 'soon' })])),
    ).toEqual([]);
    // `undefined` would take wrap's '1010' default: pass the absent values.
    expect(parseWhatsAppStatuses(wrap([status({})], null))).toEqual([]);
    expect(parseWhatsAppStatuses(wrap([status({})], ''))).toEqual([]);
    expect(parseWhatsAppStatuses(wrap([null, 'x', 7]))).toEqual([]);
  });

  it.each([
    ['an empty string', ''],
    ['true', true],
    ['an array', []],
    ['an object', {}],
    ['a number too large for a Date', 1e20],
    ['a numeric string too large for a Date', '1e20'],
    ['Infinity', Infinity],
  ])('skips an entry whose timestamp is %s', (_name, timestamp) => {
    expect(parseWhatsAppStatuses(wrap([status({ timestamp })]))).toEqual([]);
  });

  it('reads a timestamp given as a number or a numeric string, and a missing one as now', () => {
    const [asNumber] = parseWhatsAppStatuses(
      wrap([status({ timestamp: 1719400000 })]),
    );
    expect(asNumber.timestamp.toISOString()).toBe('2024-06-26T11:06:40.000Z');
    const before = Date.now();
    const [missing] = parseWhatsAppStatuses(
      wrap([status({ timestamp: undefined })]),
    );
    expect(missing.timestamp.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it.each([
    ['an empty string', ''],
    ['true', true],
    ['an array', []],
    ['null', null],
    ['text', 'abc'],
    ['a blank string', '  '],
  ])(
    'drops an error whose code is %s, never reading it as 0 or 1',
    (_name, code) => {
      const [f] = parseWhatsAppStatuses(
        wrap([
          status({ status: 'failed', errors: [{ code }, { code: 131050 }] }),
        ]),
      );
      expect(f.errors.map((e) => e.code)).toEqual([131050]);
    },
  );

  it('ignores another field and another object', () => {
    const other = wrap([status({})]);
    other.entry[0].changes[0].field = 'message_template_status_update';
    expect(parseWhatsAppStatuses(other)).toEqual([]);
    expect(
      parseWhatsAppStatuses({ ...wrap([status({})]), object: 'instagram' }),
    ).toEqual([]);
  });

  it('never throws on junk', () => {
    for (const junk of [
      null,
      undefined,
      1,
      'x',
      [],
      {},
      { object: 'whatsapp_business_account', entry: 'x' },
    ]) {
      expect(parseWhatsAppStatuses(junk)).toEqual([]);
    }
  });
});

describe('parseWhatsAppReactions', () => {
  const delivery = (messages: unknown[], phoneNumberId: unknown = '1010') => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'Asad' }, wa_id: '15551234567' }],
              messages,
            },
          },
        ],
      },
    ],
  });
  const reaction = (reactionNode: unknown, over: object = {}) => ({
    from: '15551234567',
    id: 'wamid.R1',
    timestamp: '1719400000',
    type: 'reaction',
    reaction: reactionNode,
    ...over,
  });

  it('reads a reaction: its target, emoji and sender', () => {
    expect(
      parseWhatsAppReactions(
        delivery([reaction({ message_id: 'wamid.T', emoji: '👍' })]),
      ),
    ).toEqual([
      {
        phoneNumberId: '1010',
        from: '15551234567',
        messageId: 'wamid.R1',
        targetId: 'wamid.T',
        emoji: '👍',
      },
    ]);
  });

  it('keeps the "U+..." text as sent (the inbox turns it into the character)', () => {
    const [r] = parseWhatsAppReactions(
      delivery([reaction({ message_id: 'wamid.T', emoji: 'U+1F44D' })]),
    );
    expect(r.emoji).toBe('U+1F44D');
  });

  it('a removal has no emoji key → emoji null', () => {
    const [r] = parseWhatsAppReactions(
      delivery([reaction({ message_id: 'wamid.T' })]),
    );
    expect(r).toMatchObject({ targetId: 'wamid.T', emoji: null });
    const [blank] = parseWhatsAppReactions(
      delivery([reaction({ message_id: 'wamid.T', emoji: '' })]),
    );
    expect(blank.emoji).toBeNull();
  });

  it('falls back to the BSUID when there is no phone', () => {
    const [r] = parseWhatsAppReactions(
      delivery([
        reaction(
          { message_id: 'wamid.T', emoji: '😂' },
          { from: undefined, from_user_id: 'US.123' },
        ),
      ]),
    );
    expect(r.from).toBe('US.123');
  });

  it('drops junk: no target, a non-text emoji, no sender, no number, other types', () => {
    expect(
      parseWhatsAppReactions(
        delivery([
          reaction({ emoji: '👍' }),
          reaction({ message_id: '', emoji: '👍' }),
          reaction({ message_id: 'wamid.T', emoji: 42 }),
          reaction('not an object'),
          reaction(null),
          reaction({ message_id: 'wamid.T', emoji: '👍' }, { from: '' }),
          { type: 'text', text: { body: 'hi' }, from: '1', id: 'w' },
          null,
          'junk',
        ]),
      ),
    ).toEqual([]);
    expect(
      parseWhatsAppReactions(
        delivery([reaction({ message_id: 'wamid.T', emoji: '👍' })], ''),
      ),
    ).toEqual([]);
    for (const junk of [null, undefined, {}, { object: 'page' }, 'x', 3]) {
      expect(parseWhatsAppReactions(junk)).toEqual([]);
    }
  });

  it('stays out of parseWhatsAppMessages, so a reaction never becomes a row (or a Maestro turn)', () => {
    expect(
      parseWhatsAppMessages(
        delivery([reaction({ message_id: 'wamid.T', emoji: '👍' })]),
      ),
    ).toEqual([]);
  });

  it('reactionOf ignores every other message type', () => {
    expect(reactionOf({ type: 'text', reaction: { message_id: 'x' } })).toBe(
      null,
    );
    expect(reactionOf(undefined)).toBeNull();
  });
});
