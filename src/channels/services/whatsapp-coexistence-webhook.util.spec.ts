import {
  contactKeyOf,
  dedupKeysOf,
  digitsOf,
  parseAccountUpdate,
  parseEchoReactions,
  parseEchoes,
  parseEditsAndRevokes,
  parseHistory,
  parseStateSync,
  splitWhatsAppChanges,
  WHATSAPP_INGEST_JOB,
  type WhatsAppChange,
} from './whatsapp-coexistence-webhook.util';
import { whatsappChangeDedup } from '../utils/webhook-dedup.util';

const PNID = '106540352242922';
const BIZ = '15550783881';
const WABA = '102290129340398';
const metadata = { display_phone_number: BIZ, phone_number_id: PNID };

/** One-change delivery. */
function delivery(
  field: string,
  value: Record<string, unknown>,
  entryExtra: Record<string, unknown> = {},
) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: WABA, ...entryExtra, changes: [{ value, field }] }],
  };
}

function changeOf(
  field: string,
  value: Record<string, unknown>,
  entryExtra: Record<string, unknown> = {},
): WhatsAppChange {
  const [change] = splitWhatsAppChanges(delivery(field, value, entryExtra));
  return change;
}

// ---- fixtures (meta-spec section 3, verbatim) ----------------------------

const ECHO_ID = 'wamid.HBgLMTY0NjcwNDM1OTUVAgARGBIyNDlBOEI5QUQ4NDc0N0FCNjMA';
const echoBody = () =>
  delivery('smb_message_echoes', {
    messaging_product: 'whatsapp',
    metadata,
    message_echoes: [
      {
        from: BIZ,
        to: '16505551234',
        id: ECHO_ID,
        timestamp: '1700255121',
        type: 'text',
        text: {
          body: "Here's the info you requested! https://www.meta.com/quest/quest-3/",
        },
      },
    ],
  });

const stateSyncBody = () =>
  delivery('smb_app_state_sync', {
    messaging_product: 'whatsapp',
    metadata,
    state_sync: [
      {
        type: 'contact',
        contact: {
          full_name: 'Pablo Morales',
          first_name: 'Pablo',
          phone_number: '16505551234',
          user_id: '<BSUID>',
          username: '<USERNAME>',
        },
        action: 'add',
        metadata: { timestamp: '1738346006' },
      },
    ],
  });

const historyValue = (chunk: Record<string, unknown>) => ({
  messaging_product: 'whatsapp',
  metadata,
  history: [chunk],
});

const chunk1 = {
  metadata: { phase: 0, chunk_order: 1, progress: 55 },
  threads: [
    {
      id: '16505551234',
      context: {
        wa_id: '16505551234',
        user_id: '<BSUID>',
        username: '<USERNAME>',
      },
      messages: [
        {
          from: BIZ,
          id: 'wamid.A',
          timestamp: '1739230955',
          type: 'text',
          text: { body: "Here's the info you requested!" },
          history_context: { status: 'read' },
        },
        {
          from: BIZ,
          id: 'wamid.B',
          timestamp: '1739230970',
          type: 'media_placeholder',
          history_context: { status: 'played' },
        },
        {
          from: '16505551234',
          from_user_id: '<BSUID>',
          id: 'wamid.C',
          timestamp: '1739230970',
          type: 'text',
          text: { body: 'Thanks!' },
          history_context: { status: 'read' },
        },
      ],
    },
  ],
};

const mediaFollowUpBody = () =>
  delivery('history', {
    messaging_product: 'whatsapp',
    metadata,
    message_echoes: [
      {
        from: BIZ,
        to: '16505551234',
        id: 'wamid.B',
        timestamp: '1738796547',
        type: 'image',
        image: {
          caption: 'Black Prince echeveria',
          mime_type: 'image/jpeg',
          sha256: '3f9d...',
          id: '24230790383178626',
        },
      },
    ],
  });

const declinedValue = () => ({
  messaging_product: 'whatsapp',
  metadata,
  history: [
    {
      errors: [
        {
          code: 2593109,
          title:
            'History sync is turned off by the business from the WhatsApp Business App',
          message:
            'History sync is turned off by the business from the WhatsApp Business App',
          error_data: {
            details: 'History sharing is turned off by the business',
          },
        },
      ],
    },
  ],
});

// ---- tests -----------------------------------------------------------------

describe('digitsOf / contactKeyOf', () => {
  it('keeps only digits and tolerates junk', () => {
    expect(digitsOf('+1 (650) 555-1234')).toBe('16505551234');
    expect(digitsOf(16505551234)).toBe('16505551234');
    expect(digitsOf(null)).toBe('');
    expect(digitsOf({})).toBe('');
  });

  it('prefers the wa_id digits, then the BSUID, else null', () => {
    expect(contactKeyOf('+1 650 555 1234', 'US.1')).toBe('16505551234');
    expect(contactKeyOf(undefined, 'US.123')).toBe('US.123');
    expect(contactKeyOf('', 'US.123')).toBe('US.123');
    expect(contactKeyOf(undefined, undefined)).toBeNull();
    expect(contactKeyOf('abc', '')).toBeNull();
  });
});

describe('WHATSAPP_INGEST_JOB', () => {
  it('keeps the pre-coexistence job name for messages', () => {
    expect(WHATSAPP_INGEST_JOB.messages).toBe('whatsapp-ingest');
  });
});

describe('splitWhatsAppChanges', () => {
  const messagesChange = {
    value: { metadata: { phone_number_id: '1010' }, messages: [] },
    field: 'messages',
  };

  it('returns one item per handled change, in order, across entries', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        { id: 'W1', time: 1700000000, changes: [messagesChange] },
        {
          id: 'W2',
          changes: [
            { value: historyValue(chunk1), field: 'history' },
            {
              value: { event: 'x' },
              field: 'message_template_status_update',
            },
          ],
        },
      ],
    };
    const changes = splitWhatsAppChanges(body);
    expect(changes.map((c) => c.field)).toEqual(['messages', 'history']);
    expect(changes[0]).toMatchObject({
      entryId: 'W1',
      entryTime: '1700000000',
      phoneNumberId: '1010',
      displayPhoneNumber: null,
    });
    expect(changes[1]).toMatchObject({
      entryId: 'W2',
      entryTime: null,
      phoneNumberId: PNID,
      displayPhoneNumber: BIZ,
    });
  });

  it('cuts the payload to its own entry and change', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        { id: 'W1', changes: [messagesChange] },
        {
          id: 'W2',
          changes: [{ value: historyValue(chunk1), field: 'history' }],
        },
      ],
    };
    const [first, second] = splitWhatsAppChanges(body);
    expect(first.payload.entry).toHaveLength(1);
    expect(first.payload.entry[0]).toMatchObject({ id: 'W1' });
    expect(second.payload.entry[0]).toMatchObject({ id: 'W2' });
    expect((second.payload.entry[0] as any).changes).toHaveLength(1);
  });

  it('a one-change delivery payload deep-equals the original body', () => {
    const body = echoBody();
    const [change] = splitWhatsAppChanges(body);
    expect(change.payload).toEqual(body);
  });

  it('copies every other entry key', () => {
    const body = delivery('smb_message_echoes', { metadata }, { time: 5 });
    const [change] = splitWhatsAppChanges(body);
    expect(change.payload.entry[0]).toMatchObject({ id: WABA, time: 5 });
  });

  it('drops unknown fields and non-WhatsApp objects', () => {
    expect(
      splitWhatsAppChanges(
        delivery('message_template_status_update', { event: 'APPROVED' }),
      ),
    ).toEqual([]);
    expect(splitWhatsAppChanges({ object: 'instagram', entry: [] })).toEqual(
      [],
    );
    expect(splitWhatsAppChanges(null)).toEqual([]);
    expect(splitWhatsAppChanges('x')).toEqual([]);
    expect(
      splitWhatsAppChanges({
        object: 'whatsapp_business_account',
        entry: [null, { changes: 'nope' }, { changes: [null, 3] }],
      }),
    ).toEqual([]);
  });
});

describe('parseEchoes', () => {
  it('parses the meta-spec text echo', () => {
    const [change] = splitWhatsAppChanges(echoBody());
    expect(parseEchoes(change)).toEqual([
      {
        phoneNumberId: PNID,
        messageId: ECHO_ID,
        contactKey: '16505551234',
        timestamp: new Date(1700255121 * 1000),
        isText: true,
        text: "Here's the info you requested! https://www.meta.com/quest/quest-3/",
      },
    ]);
  });

  it('falls back to to_user_id when the phone is missing', () => {
    const body = echoBody();
    const echo = (body.entry[0].changes[0].value as any).message_echoes[0];
    delete echo.to;
    echo.to_user_id = 'US.123';
    const [change] = splitWhatsAppChanges(body);
    expect(parseEchoes(change)[0].contactKey).toBe('US.123');
  });

  it('falls back to contacts[0].user_id, and skips an echo with no contact', () => {
    const body = echoBody();
    const value = body.entry[0].changes[0].value as any;
    delete value.message_echoes[0].to;
    expect(parseEchoes(splitWhatsAppChanges(body)[0])).toEqual([]);
    value.contacts = [{ wa_id: '', user_id: 'US.777' }];
    expect(parseEchoes(splitWhatsAppChanges(body)[0])[0].contactKey).toBe(
      'US.777',
    );
  });

  it('skips revoke and unknown types', () => {
    const revoke = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        {
          from: BIZ,
          to: '16505551234',
          id: 'wamid.R',
          timestamp: '1700255121',
          type: 'revoke',
          revoke: { original_message_id: 'wamid.ORIG' },
        },
        {
          from: BIZ,
          to: '16505551234',
          id: 'wamid.Z',
          timestamp: '1700255121',
          type: 'reaction',
        },
      ],
    });
    expect(parseEchoes(revoke)).toEqual([]);
  });

  it('keeps an image echo with its caption as text', () => {
    const change = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        {
          from: BIZ,
          to: '16505551234',
          id: 'wamid.I',
          timestamp: '1700255121',
          type: 'image',
          image: { id: 'M1', mime_type: 'image/jpeg', caption: 'Look' },
        },
      ],
    });
    const [echo] = parseEchoes(change);
    expect(echo.media).toMatchObject({
      kind: 'image',
      mediaId: 'M1',
      caption: 'Look',
    });
    expect(echo.text).toBe('Look');
    expect(echo.isText).toBe(false);
  });

  it('notes location and contacts echoes without data as Location / Contact', () => {
    const change = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        { from: BIZ, to: '1650', id: 'L', timestamp: '1', type: 'location' },
        { from: BIZ, to: '1650', id: 'C', timestamp: '1', type: 'contacts' },
      ],
    });
    const echoes = parseEchoes(change);
    expect(echoes.map((e) => e.note)).toEqual(['Location', 'Contact']);
    for (const e of echoes) {
      expect(e).not.toHaveProperty('location');
      expect(e).not.toHaveProperty('contact');
    }
  });

  it('keeps the location and the contact card of an echo', () => {
    const change = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        {
          from: BIZ,
          to: '1650',
          id: 'L',
          timestamp: '1',
          type: 'location',
          location: { latitude: 24.86, longitude: 67.01, name: 'Our shop' },
        },
        {
          from: BIZ,
          to: '1650',
          id: 'C',
          timestamp: '1',
          type: 'contacts',
          contacts: [
            {
              name: { formatted_name: 'Front desk' },
              phones: [{ phone: '+92 300 1234567' }],
            },
          ],
        },
      ],
    });
    const [loc, con] = parseEchoes(change);
    expect(loc).toMatchObject({
      note: 'Our shop',
      location: { latitude: 24.86, longitude: 67.01, name: 'Our shop' },
    });
    expect(con).toMatchObject({
      note: 'Front desk',
      contact: { name: 'Front desk', phones: ['+923001234567'], emails: [] },
    });
  });

  it('ignores other fields', () => {
    expect(parseEchoes(changeOf('messages', { metadata }))).toEqual([]);
  });
});

describe('parseEditsAndRevokes', () => {
  const editOn = (field: string, listKey: string, message: unknown) =>
    changeOf(field, {
      metadata,
      [listKey]: [
        {
          from: '16505551234',
          id: 'wamid.E',
          timestamp: '1700255200',
          type: 'edit',
          edit: { original_message_id: 'wamid.ORIG', message },
        },
      ],
    });

  it('reads a text edit on the messages field', () => {
    const { edits, revokes } = parseEditsAndRevokes(
      editOn('messages', 'messages', {
        type: 'text',
        text: { body: 'new' },
      }),
    );
    expect(revokes).toEqual([]);
    expect(edits).toEqual([
      {
        phoneNumberId: PNID,
        originalMessageId: 'wamid.ORIG',
        text: 'new',
        at: new Date(1700255200 * 1000),
      },
    ]);
  });

  it('uses the media caption for an image edit', () => {
    const { edits } = parseEditsAndRevokes(
      editOn('smb_message_echoes', 'message_echoes', {
        type: 'image',
        image: { id: 'M1', caption: 'better caption' },
      }),
    );
    expect(edits[0].text).toBe('better caption');
  });

  it('gives null text when the edit carries neither', () => {
    const { edits } = parseEditsAndRevokes(
      editOn('messages', 'messages', { type: 'image', image: { id: 'M1' } }),
    );
    expect(edits[0].text).toBeNull();
  });

  it('reads a revoke on the echo field', () => {
    const { edits, revokes } = parseEditsAndRevokes(
      changeOf('smb_message_echoes', {
        metadata,
        message_echoes: [
          {
            from: BIZ,
            to: '16505551234',
            id: 'wamid.R',
            timestamp: '1700255300',
            type: 'revoke',
            revoke: { original_message_id: 'wamid.ORIG' },
          },
        ],
      }),
    );
    expect(edits).toEqual([]);
    expect(revokes).toEqual([
      {
        phoneNumberId: PNID,
        originalMessageId: 'wamid.ORIG',
        at: new Date(1700255300 * 1000),
      },
    ]);
  });

  it('ignores plain messages and an edit with no original id', () => {
    const plain = changeOf('messages', {
      metadata,
      messages: [
        {
          from: '1650',
          id: 'wamid.P',
          timestamp: '1',
          type: 'text',
          text: { body: 'hi' },
        },
        { from: '1650', id: 'wamid.Q', timestamp: '1', type: 'edit', edit: {} },
      ],
    });
    expect(parseEditsAndRevokes(plain)).toEqual({ edits: [], revokes: [] });
  });
});

describe('parseHistory', () => {
  it('parses the meta-spec chunk', () => {
    const items = parseHistory(changeOf('history', historyValue(chunk1)));
    expect(items).toHaveLength(1);
    const [item] = items;
    if (item.kind !== 'chunk') throw new Error('expected a chunk');
    expect(item).toMatchObject({ phase: 0, chunkOrder: 1, progress: 55 });
    const [a, b, c] = item.messages;
    expect(a).toMatchObject({
      messageId: 'wamid.A',
      fromMe: true,
      kind: 'text',
      text: "Here's the info you requested!",
      contactKey: '16505551234',
      waId: '16505551234',
      status: 'read',
    });
    expect(b).toMatchObject({
      messageId: 'wamid.B',
      fromMe: true,
      kind: 'placeholder',
      text: '',
      status: 'played',
    });
    expect(c).toMatchObject({
      messageId: 'wamid.C',
      fromMe: false,
      contactKey: '16505551234',
      text: 'Thanks!',
    });
  });

  it('turns the declined payload into one declined item', () => {
    expect(parseHistory(changeOf('history', declinedValue()))).toEqual([
      { kind: 'declined' },
    ]);
  });

  it('turns any other error code into an error item', () => {
    const value = declinedValue();
    value.history[0].errors[0].code = 131000;
    expect(parseHistory(changeOf('history', value))).toEqual([
      {
        kind: 'error',
        code: 131000,
        message:
          'History sync is turned off by the business from the WhatsApp Business App',
      },
    ]);
  });

  it('parses the media follow-up as outbound media with its id', () => {
    const [change] = splitWhatsAppChanges(mediaFollowUpBody());
    const [item] = parseHistory(change);
    if (item.kind !== 'media') throw new Error('expected media');
    expect(item.messages).toHaveLength(1);
    expect(item.messages[0]).toMatchObject({
      messageId: 'wamid.B',
      kind: 'media',
      fromMe: true,
      contactKey: '16505551234',
      text: 'Black Prince echeveria',
    });
    expect(item.messages[0].media).toMatchObject({
      mediaId: '24230790383178626',
      kind: 'image',
    });
  });

  it('reads an inbound follow-up echo as the customer', () => {
    const body = mediaFollowUpBody();
    const echo = (body.entry[0].changes[0].value as any).message_echoes[0];
    echo.from = '16505551234';
    echo.to = BIZ;
    const [item] = parseHistory(splitWhatsAppChanges(body)[0]);
    if (item.kind !== 'media') throw new Error('expected media');
    expect(item.messages[0]).toMatchObject({
      fromMe: false,
      contactKey: '16505551234',
    });
  });

  it('clamps progress to 0–100', () => {
    const high = {
      ...chunk1,
      metadata: { phase: 0, chunk_order: 1, progress: 140 },
    };
    const low = {
      ...chunk1,
      metadata: { phase: 0, chunk_order: 2, progress: -5 },
    };
    const [h] = parseHistory(changeOf('history', historyValue(high)));
    const [l] = parseHistory(changeOf('history', historyValue(low)));
    expect(h).toMatchObject({ kind: 'chunk', progress: 100 });
    expect(l).toMatchObject({ kind: 'chunk', progress: 0 });
  });

  it('keys a BSUID-only thread on the BSUID and decides direction without the business number', () => {
    const value = {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: PNID },
      history: [
        {
          metadata: { phase: 1, chunk_order: 3, progress: 10 },
          threads: [
            {
              id: 'US.999',
              messages: [
                {
                  from_user_id: 'US.999',
                  id: 'wamid.U',
                  timestamp: '1739230955',
                  type: 'text',
                  text: { body: 'hi' },
                },
                {
                  from: BIZ,
                  id: 'wamid.V',
                  timestamp: '1739230956',
                  type: 'text',
                  text: { body: 'yo' },
                },
              ],
            },
          ],
        },
      ],
    };
    const [item] = parseHistory(changeOf('history', value));
    if (item.kind !== 'chunk') throw new Error('expected a chunk');
    expect(item.messages.map((m) => [m.contactKey, m.waId, m.fromMe])).toEqual([
      ['US.999', null, false],
      ['US.999', null, true],
    ]);
  });

  it('maps media, location and contacts, and skips the rest', () => {
    const value = historyValue({
      metadata: { phase: 0, chunk_order: 1, progress: 1 },
      threads: [
        {
          id: '16505551234',
          context: { wa_id: '16505551234' },
          messages: [
            {
              from: '16505551234',
              id: 'wamid.1',
              timestamp: '1',
              type: 'image',
              image: { id: 'M9', caption: 'c' },
            },
            {
              from: '16505551234',
              id: 'wamid.2',
              timestamp: '1',
              type: 'image',
              image: {},
            },
            {
              from: '16505551234',
              id: 'wamid.3',
              timestamp: '1',
              type: 'location',
            },
            {
              from: '16505551234',
              id: 'wamid.4',
              timestamp: '1',
              type: 'contacts',
            },
            {
              from: '16505551234',
              id: 'wamid.5',
              timestamp: '1',
              type: 'reaction',
            },
            {
              from: '16505551234',
              timestamp: '1',
              type: 'text',
              text: { body: 'no id' },
            },
          ],
        },
      ],
    });
    const [item] = parseHistory(changeOf('history', value));
    if (item.kind !== 'chunk') throw new Error('expected a chunk');
    expect(item.messages.map((m) => [m.messageId, m.kind, m.text])).toEqual([
      ['wamid.1', 'media', 'c'],
      ['wamid.3', 'note', 'Location'],
      ['wamid.4', 'note', 'Contact'],
    ]);
  });

  it('keeps the location and contact card of a history message', () => {
    const value = historyValue({
      metadata: { phase: 0, chunk_order: 1, progress: 1 },
      threads: [
        {
          id: '16505551234',
          context: { wa_id: '16505551234' },
          messages: [
            {
              from: '16505551234',
              id: 'wamid.L',
              timestamp: '1',
              type: 'location',
              location: { latitude: 1.5, longitude: 2.5, address: 'Elm St' },
            },
            {
              from: '16505551234',
              id: 'wamid.C',
              timestamp: '1',
              type: 'contacts',
              contacts: [
                {
                  name: { formatted_name: 'Ana' },
                  emails: [{ email: 'ana@x.io' }],
                },
              ],
            },
            {
              from: '16505551234',
              id: 'wamid.J',
              timestamp: '1',
              type: 'location',
              location: { latitude: 'north', longitude: 2 },
            },
          ],
        },
      ],
    });
    const [item] = parseHistory(changeOf('history', value));
    if (item.kind !== 'chunk') throw new Error('expected a chunk');
    const [loc, con, junk] = item.messages;
    expect(loc).toMatchObject({
      kind: 'note',
      text: 'Elm St',
      location: {
        latitude: 1.5,
        longitude: 2.5,
        name: null,
        address: 'Elm St',
      },
    });
    expect(con).toMatchObject({
      kind: 'note',
      text: 'Ana',
      contact: { name: 'Ana', phones: [], emails: ['ana@x.io'] },
    });
    expect(junk).toMatchObject({ kind: 'note', text: 'Location' });
    expect(junk).not.toHaveProperty('location');
  });

  it('skips a chunk without readable metadata and ignores other fields', () => {
    expect(
      parseHistory(
        changeOf('history', historyValue({ threads: [], metadata: {} })),
      ),
    ).toEqual([]);
    expect(parseHistory(changeOf('messages', { metadata }))).toEqual([]);
  });
});

describe('parseStateSync', () => {
  it('parses the meta-spec add', () => {
    const [change] = splitWhatsAppChanges(stateSyncBody());
    expect(parseStateSync(change)).toEqual([
      {
        action: 'add',
        contactKey: '16505551234',
        waId: '16505551234',
        userId: '<BSUID>',
        fullName: 'Pablo Morales',
        firstName: 'Pablo',
        at: new Date(1738346006 * 1000),
      },
    ]);
  });

  it('reads a remove without names', () => {
    const change = changeOf('smb_app_state_sync', {
      metadata,
      state_sync: [
        {
          type: 'contact',
          contact: { phone_number: '16505551234' },
          action: 'remove',
          metadata: { timestamp: '1738346100' },
        },
      ],
    });
    expect(parseStateSync(change)).toMatchObject([
      { action: 'remove', fullName: null, firstName: null, userId: null },
    ]);
  });

  it('keys a phone-less contact on its BSUID', () => {
    const change = changeOf('smb_app_state_sync', {
      metadata,
      state_sync: [
        {
          type: 'contact',
          contact: { user_id: 'US.5', full_name: 'Ana' },
          action: 'add',
        },
      ],
    });
    expect(parseStateSync(change)).toMatchObject([
      { contactKey: 'US.5', waId: null, userId: 'US.5' },
    ]);
  });

  it('cuts names over 255 characters to 255, so one long name never fails the batch', () => {
    const change = changeOf('smb_app_state_sync', {
      metadata,
      state_sync: [
        {
          type: 'contact',
          contact: {
            phone_number: '16505551234',
            full_name: 'F'.repeat(300),
            first_name: 'N'.repeat(300),
          },
          action: 'add',
        },
      ],
    });
    const [parsed] = parseStateSync(change);
    expect(parsed.fullName).toBe('F'.repeat(255));
    expect(parsed.firstName).toBe('N'.repeat(255));
  });

  it('ignores non-contact types and unknown actions', () => {
    const change = changeOf('smb_app_state_sync', {
      metadata,
      state_sync: [
        { type: 'label', contact: { phone_number: '1' }, action: 'add' },
        { type: 'contact', contact: { phone_number: '1' }, action: 'edit' },
      ],
    });
    expect(parseStateSync(change)).toEqual([]);
  });
});

describe('parseAccountUpdate', () => {
  it('reads PARTNER_REMOVED with its reason', () => {
    const change = changeOf(
      'account_update',
      {
        event: 'PARTNER_REMOVED',
        waba_info: {
          waba_id: WABA,
          owner_business_id: 'OB',
          partner_app_id: 'PA',
        },
        disconnection_info: {
          reason: 'PRIMARY_INACTIVITY',
          initiated_by: 'SYSTEM',
        },
      },
      { time: 1700000000 },
    );
    expect(parseAccountUpdate(change)).toEqual({
      event: 'PARTNER_REMOVED',
      wabaId: WABA,
      reason: 'PRIMARY_INACTIVITY',
      initiatedBy: 'SYSTEM',
      at: new Date(1700000000 * 1000),
    });
  });

  it('takes the WABA from entry.id for ACCOUNT_OFFBOARDED and ACCOUNT_RECONNECTED', () => {
    const offboarded = changeOf('account_update', {
      event: 'ACCOUNT_OFFBOARDED',
    });
    // changeOf's entry id is the fixed WABA; build one with the id from the brief.
    const custom = splitWhatsAppChanges({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '862475293675413',
          changes: [
            { field: 'account_update', value: { event: 'ACCOUNT_OFFBOARDED' } },
          ],
        },
      ],
    })[0];
    expect(parseAccountUpdate(custom)).toMatchObject({
      event: 'ACCOUNT_OFFBOARDED',
      wabaId: '862475293675413',
      reason: null,
      initiatedBy: null,
    });
    expect(parseAccountUpdate(offboarded)?.wabaId).toBe(WABA);
    expect(
      parseAccountUpdate(
        changeOf('account_update', { event: 'ACCOUNT_RECONNECTED' }),
      )?.wabaId,
    ).toBe(WABA);
  });

  it('takes the WABA from entry.id for every event without waba_info, PARTNER_REMOVED included', () => {
    for (const event of ['PARTNER_REMOVED', 'PARTNER_ADDED', 'SOMETHING_NEW']) {
      expect(
        parseAccountUpdate(changeOf('account_update', { event })),
      ).toMatchObject({ event, wabaId: WABA });
    }
  });

  it('waba_info wins over entry.id, and no id at all is null', () => {
    expect(
      parseAccountUpdate(
        changeOf('account_update', {
          event: 'PARTNER_REMOVED',
          waba_info: { waba_id: 'W9' },
        }),
      )?.wabaId,
    ).toBe('W9');
    const noId = splitWhatsAppChanges({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            { field: 'account_update', value: { event: 'PARTNER_REMOVED' } },
          ],
        },
      ],
    })[0];
    expect(parseAccountUpdate(noId)?.wabaId).toBeNull();
  });

  it('returns null without an event or on another field', () => {
    expect(parseAccountUpdate(changeOf('account_update', {}))).toBeNull();
    expect(parseAccountUpdate(changeOf('messages', { metadata }))).toBeNull();
  });
});

describe('dedupKeysOf', () => {
  const chunk = (order: number, ids: string[]) =>
    changeOf(
      'history',
      historyValue({
        metadata: { phase: 0, chunk_order: order, progress: 10 },
        threads: [
          {
            id: '16505551234',
            context: { wa_id: '16505551234' },
            messages: ids.map((id) => ({
              from: BIZ,
              id,
              timestamp: '1',
              type: 'text',
              text: { body: 'x' },
            })),
          },
        ],
      }),
    );

  it('keys a history chunk on phase, chunk order and every message id', () => {
    expect(dedupKeysOf(chunk(1, ['wamid.A', 'wamid.B']))).toEqual([
      'p0',
      'c1',
      'wamid.A',
      'wamid.B',
      PNID,
    ]);
  });

  it('gives chunks that share a first id different key sets', () => {
    const one = new Set(dedupKeysOf(chunk(1, ['wamid.A', 'wamid.B'])));
    const two = new Set(dedupKeysOf(chunk(2, ['wamid.A', 'wamid.C'])));
    expect([...one].sort()).not.toEqual([...two].sort());
  });

  it('gives the media follow-up and an echo of the same wamid equal keys', () => {
    const followUp = splitWhatsAppChanges(mediaFollowUpBody())[0];
    const echo = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        { from: BIZ, to: '16505551234', id: 'wamid.B', type: 'text' },
      ],
    });
    expect(dedupKeysOf(followUp)).toEqual(['wamid.B', PNID]);
    expect(dedupKeysOf(echo)).toEqual(dedupKeysOf(followUp));
  });

  it('keys messages on message ids only (statuses-only gives none)', () => {
    expect(
      dedupKeysOf(
        changeOf('messages', {
          metadata,
          messages: [{ id: 'wamid.1' }, { id: 'wamid.2' }, {}],
        }),
      ),
    ).toEqual(['wamid.1', 'wamid.2', PNID]);
    expect(
      dedupKeysOf(
        changeOf('messages', {
          metadata,
          statuses: [{ id: 'wamid.S', status: 'read' }],
        }),
      ),
    ).toEqual([]);
  });

  it('keys history errors on the code and the phone number id', () => {
    expect(dedupKeysOf(changeOf('history', declinedValue()))).toEqual([
      'err2593109',
      PNID,
    ]);
  });

  it('keys contacts on action, contact and timestamp', () => {
    const [change] = splitWhatsAppChanges(stateSyncBody());
    expect(dedupKeysOf(change)).toEqual(['add:16505551234:1738346006', PNID]);
  });

  const idOf = (change: WhatsAppChange) =>
    whatsappChangeDedup(change.field, dedupKeysOf(change)).deduplication?.id;

  it('the same contact event on two numbers is two dedup ids, a replay on one is one', () => {
    const onNumber = (pnid: string) =>
      changeOf('smb_app_state_sync', {
        metadata: { ...metadata, phone_number_id: pnid },
        state_sync: [
          {
            type: 'contact',
            contact: { phone_number: '16505551234', full_name: 'Pablo' },
            action: 'add',
            metadata: { timestamp: '1738346006' },
          },
        ],
      });
    expect(idOf(onNumber('106'))).toBeDefined();
    expect(idOf(onNumber('106'))).not.toBe(idOf(onNumber('107')));
    expect(idOf(onNumber('106'))).toBe(idOf(onNumber('106')));
  });

  it('the same history chunk on two numbers is two dedup ids', () => {
    const onNumber = (pnid: string) =>
      changeOf('history', {
        ...historyValue({
          metadata: { phase: 0, chunk_order: 1, progress: 10 },
          threads: [],
        }),
        metadata: { ...metadata, phone_number_id: pnid },
      });
    expect(idOf(onNumber('106'))).toBeDefined();
    expect(idOf(onNumber('106'))).not.toBe(idOf(onNumber('107')));
  });

  it('a change without a phone number is scoped by its WABA', () => {
    const change = changeOf('smb_app_state_sync', {
      state_sync: [
        {
          type: 'contact',
          contact: { phone_number: '1' },
          action: 'add',
          metadata: { timestamp: '5' },
        },
      ],
    });
    expect(dedupKeysOf(change)).toEqual(['add:1:5', WABA]);
  });

  it('keys an account update on event, WABA and entry time', () => {
    const change = changeOf(
      'account_update',
      { event: 'PARTNER_REMOVED', waba_info: { waba_id: 'W9' } },
      { time: 1700000000 },
    );
    expect(dedupKeysOf(change)).toEqual([
      'PARTNER_REMOVED:W9:1700000000',
      WABA,
    ]);
    expect(
      dedupKeysOf(changeOf('account_update', { event: 'ACCOUNT_OFFBOARDED' })),
    ).toEqual([`ACCOUNT_OFFBOARDED:${WABA}:`, WABA]);
  });
});

describe('reply context on echoes and history', () => {
  /** The first echo of a one-change delivery, to add fields to. */
  const firstEcho = (body: ReturnType<typeof delivery>) =>
    (
      body.entry[0].changes[0].value as {
        message_echoes: Record<string, unknown>[];
      }
    ).message_echoes[0];

  it('an echo reply carries context.id; a plain echo has no key', () => {
    const body = echoBody();
    firstEcho(body).context = { id: 'wamid.CUSTOMER' };
    const [change] = splitWhatsAppChanges(body);
    expect(parseEchoes(change)[0].parentMessageId).toBe('wamid.CUSTOMER');
    const [plain] = splitWhatsAppChanges(echoBody());
    expect(parseEchoes(plain)[0]).not.toHaveProperty('parentMessageId');
  });

  it('a history message that answers another carries its wamid; a forwarded one does not', () => {
    const c = structuredClone(chunk1);
    Object.assign(c.threads[0].messages[2], { context: { id: 'wamid.A' } });
    Object.assign(c.threads[0].messages[0], { context: { forwarded: true } });
    const [item] = parseHistory(changeOf('history', historyValue(c)));
    if (item.kind !== 'chunk') throw new Error('expected a chunk');
    const [a, b, m] = item.messages;
    expect(m.parentMessageId).toBe('wamid.A');
    expect(a).not.toHaveProperty('parentMessageId');
    expect(b).not.toHaveProperty('parentMessageId');
  });

  it('a media follow-up keeps it too', () => {
    const body = mediaFollowUpBody();
    firstEcho(body).context = { id: 'wamid.Q' };
    const items = parseHistory(splitWhatsAppChanges(body)[0]);
    const media = items.find((i) => i.kind === 'media');
    if (media?.kind !== 'media') throw new Error('expected media');
    expect(media.messages[0].parentMessageId).toBe('wamid.Q');
  });
});

describe('parseEchoReactions', () => {
  const echo = (over: Record<string, unknown>) => ({
    from: BIZ,
    to: '16505551234',
    id: 'wamid.E',
    timestamp: '1700255121',
    type: 'reaction',
    ...over,
  });

  it('reads a reaction the business made in the app, and its removal', () => {
    const change = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        echo({ reaction: { message_id: 'wamid.T', emoji: '❤️' } }),
        echo({ reaction: { message_id: 'wamid.T2' } }),
      ],
    });
    expect(parseEchoReactions(change)).toEqual([
      { phoneNumberId: PNID, targetId: 'wamid.T', emoji: '❤️' },
      { phoneNumberId: PNID, targetId: 'wamid.T2', emoji: null },
    ]);
  });

  it('drops an echo with no target, other types and other fields', () => {
    const change = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        echo({}),
        echo({ reaction: { emoji: '👍' } }),
        echo({ type: 'text', text: { body: 'hi' } }),
      ],
    });
    expect(parseEchoReactions(change)).toEqual([]);
    const live = changeOf('messages', {
      metadata,
      messages: [echo({ reaction: { message_id: 'wamid.T', emoji: '👍' } })],
    });
    expect(parseEchoReactions(live)).toEqual([]);
  });

  it('still keeps a reaction echo out of parseEchoes', () => {
    const change = changeOf('smb_message_echoes', {
      metadata,
      message_echoes: [
        echo({ reaction: { message_id: 'wamid.T', emoji: '👍' } }),
      ],
    });
    expect(parseEchoes(change)).toEqual([]);
  });
});
