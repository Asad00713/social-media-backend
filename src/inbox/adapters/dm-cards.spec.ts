// A contact card or a location goes out as the platform's own message type,
// and a reply carries the platform's reply field like every other send.
import { Logger } from '@nestjs/common';
import { WhatsAppService } from '../../channels/services/whatsapp.service';
import {
  TelegramClient,
  type TelegramService,
} from '../../channels/services/telegram.service';
import type { VoiceNoteService } from '../../media/voice-note.service';
import { WhatsAppDmAdapter } from './whatsapp-dm.adapter';
import { TelegramDmAdapter, telegramContactVcard } from './telegram-dm.adapter';
import type { ResolvedChannel } from './inbox-adapter.interface';
import type { ContactCard, SharedLocation } from '../lib/dm-card';

const channel = (platform: ResolvedChannel['platform']): ResolvedChannel => ({
  id: 1,
  workspaceId: 'ws',
  platform,
  platformAccountId: '1010',
  accessToken: 'tok',
  metadata: { phoneNumberId: '1010' },
  username: null,
  accountName: 'My Biz',
  profilePictureUrl: null,
});

const CONTACT: ContactCard = {
  name: 'Sara Khan Ali',
  phones: ['+92 300 1234567', '+92 21 111'],
  emails: ['sara@example.com'],
};
const PLACE: SharedLocation = {
  latitude: 24.8607,
  longitude: 67.0011,
  name: 'Office',
  address: 'Shahrah-e-Faisal, Karachi',
};
const PIN: SharedLocation = {
  latitude: -33.8688,
  longitude: 151.2093,
  name: null,
  address: null,
};

let fetchSpy: jest.SpyInstance;
const bodyOf = (i = 0): Record<string, unknown> =>
  JSON.parse(
    (fetchSpy.mock.calls[i] as [string, RequestInit])[1].body as string,
  ) as Record<string, unknown>;
const urlOf = (i = 0): string =>
  (fetchSpy.mock.calls[i] as [string, RequestInit])[0];

afterEach(() => fetchSpy?.mockRestore());

describe('WhatsAppService contact + location bodies', () => {
  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ messages: [{ id: 'wamid.C' }] }), {
          status: 200,
        }),
      ),
    );
  });
  const wa = new WhatsAppService();

  it('sends a contacts message: formatted + first name, CELL phones, WORK emails', async () => {
    const out = await wa.sendContacts('tok', '1010', '155', CONTACT);
    expect(out).toEqual({ messageId: 'wamid.C' });
    expect(urlOf()).toMatch(/\/1010\/messages$/);
    expect(bodyOf()).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '155',
      type: 'contacts',
      contacts: [
        {
          name: { formatted_name: 'Sara Khan Ali', first_name: 'Sara' },
          phones: [
            { phone: '+92 300 1234567', type: 'CELL' },
            { phone: '+92 21 111', type: 'CELL' },
          ],
          emails: [{ email: 'sara@example.com', type: 'WORK' }],
        },
      ],
    });
  });

  it('a contact without emails sends no emails key, and a reply carries context', async () => {
    await wa.sendContacts(
      'tok',
      '1010',
      '155',
      { ...CONTACT, emails: [] },
      'wamid.P',
    );
    const body = bodyOf();
    expect(
      (body.contacts as Array<Record<string, unknown>>)[0],
    ).not.toHaveProperty('emails');
    expect(body.context).toEqual({ message_id: 'wamid.P' });
  });

  it('sends a location with its name and address', async () => {
    await wa.sendLocation('tok', '1010', '155', PLACE, 'wamid.P');
    expect(bodyOf()).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '155',
      type: 'location',
      location: {
        latitude: 24.8607,
        longitude: 67.0011,
        name: 'Office',
        address: 'Shahrah-e-Faisal, Karachi',
      },
      context: { message_id: 'wamid.P' },
    });
  });

  it('a pin with no name or address sends just the coordinates and no context', async () => {
    await wa.sendLocation('tok', '1010', '155', PIN);
    const body = bodyOf();
    expect(body.location).toEqual({ latitude: -33.8688, longitude: 151.2093 });
    expect(body).not.toHaveProperty('context');
  });

  it('a Graph error is thrown', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 100, message: 'bad' } }), {
        status: 400,
      }),
    );
    await expect(wa.sendLocation('tok', '1010', '155', PIN)).rejects.toThrow();
  });
});

describe('WhatsAppDmAdapter.sendDmCard', () => {
  function build() {
    const wa = {
      sendContacts: jest.fn().mockResolvedValue({ messageId: 'wamid.C' }),
      sendLocation: jest.fn().mockResolvedValue({ messageId: 'wamid.L' }),
    };
    const adapter = new WhatsAppDmAdapter(
      wa as unknown as WhatsAppService,
      {} as VoiceNoteService,
    );
    return { wa, adapter };
  }

  it('a contact goes to the customer, with the reply, and the text is the name', async () => {
    const { wa, adapter } = build();
    const out = await adapter.sendDmCard(
      channel('whatsapp'),
      '1010:155',
      { contact: CONTACT },
      { replyToPlatformId: 'wamid.P' },
    );
    expect(wa.sendContacts).toHaveBeenCalledWith(
      'tok',
      '1010',
      '155',
      CONTACT,
      'wamid.P',
    );
    expect(out).toMatchObject({
      conversationId: '1010:155',
      platformItemId: 'wamid.C',
      text: 'Sara Khan Ali',
    });
  });

  it('a location without a reply calls without the reply argument', async () => {
    const { wa, adapter } = build();
    const out = await adapter.sendDmCard(channel('whatsapp'), '1010:155', {
      location: PIN,
    });
    expect(wa.sendLocation.mock.calls[0]).toEqual(['tok', '1010', '155', PIN]);
    expect(out.text).toBe('Location');
  });
});

describe('TelegramClient contact + location bodies', () => {
  beforeEach(() => {
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, result: { message_id: 7, date: 1 } }),
          ),
        ),
      );
  });
  const client = new TelegramClient('T', new Logger('test'));

  it('sendContact: phone, first and last name, reply_parameters', async () => {
    await client.sendContact(
      '42',
      { phoneNumber: '+92 300 1234567', firstName: 'Sara', lastName: 'Khan' },
      { replyToMessageId: 55 },
    );
    expect(urlOf()).toBe('https://api.telegram.org/botT/sendContact');
    expect(bodyOf()).toEqual({
      chat_id: '42',
      phone_number: '+92 300 1234567',
      first_name: 'Sara',
      last_name: 'Khan',
      reply_parameters: { message_id: 55, allow_sending_without_reply: true },
    });
  });

  it('sendContact without a last name or reply sends neither key', async () => {
    await client.sendContact('42', { phoneNumber: '123', firstName: 'Sara' });
    expect(bodyOf()).toEqual({
      chat_id: '42',
      phone_number: '123',
      first_name: 'Sara',
    });
  });

  it('sendContact passes the vCard when given', async () => {
    await client.sendContact('42', {
      phoneNumber: '123',
      firstName: 'Sara',
      vcard: 'BEGIN:VCARD\r\nEND:VCARD',
    });
    expect(bodyOf()).toEqual({
      chat_id: '42',
      phone_number: '123',
      first_name: 'Sara',
      vcard: 'BEGIN:VCARD\r\nEND:VCARD',
    });
  });

  it('sendLocation and sendVenue', async () => {
    await client.sendLocation('42', 1.5, -2.5);
    expect(urlOf(0)).toMatch(/\/sendLocation$/);
    expect(bodyOf(0)).toEqual({
      chat_id: '42',
      latitude: 1.5,
      longitude: -2.5,
    });

    await client.sendVenue('42', 1.5, -2.5, 'Office', 'Street 1', {
      replyToMessageId: 9,
    });
    expect(urlOf(1)).toMatch(/\/sendVenue$/);
    expect(bodyOf(1)).toEqual({
      chat_id: '42',
      latitude: 1.5,
      longitude: -2.5,
      title: 'Office',
      address: 'Street 1',
      reply_parameters: { message_id: 9, allow_sending_without_reply: true },
    });
  });
});

describe('TelegramDmAdapter.sendDmCard', () => {
  const sent = { message_id: 77, date: 1_700_000_000 };
  function build() {
    const client = {
      sendContact: jest.fn().mockResolvedValue(sent),
      sendLocation: jest.fn().mockResolvedValue(sent),
      sendVenue: jest.fn().mockResolvedValue(sent),
    };
    const adapter = new TelegramDmAdapter(
      { forToken: () => client } as unknown as TelegramService,
      {} as VoiceNoteService,
    );
    return { client, adapter };
  }

  it('a contact sends the first phone, the name split on the first space, every phone and email in a vCard, and the reply', async () => {
    const { client, adapter } = build();
    const out = await adapter.sendDmCard(
      channel('telegram'),
      '42',
      { contact: CONTACT },
      { replyToPlatformId: '55' },
    );
    expect(client.sendContact).toHaveBeenCalledWith(
      '42',
      {
        phoneNumber: '+92 300 1234567',
        firstName: 'Sara',
        lastName: 'Khan Ali',
        vcard: [
          'BEGIN:VCARD',
          'VERSION:3.0',
          'N:Khan Ali;Sara;;;',
          'FN:Sara Khan Ali',
          'TEL;TYPE=CELL:+92 300 1234567',
          'TEL;TYPE=CELL:+92 21 111',
          'EMAIL;TYPE=INTERNET:sara@example.com',
          'END:VCARD',
        ].join('\r\n'),
      },
      { replyToMessageId: 55 },
    );
    expect(out).toEqual({
      conversationId: '42',
      platformItemId: '42:77',
      text: 'Sara Khan Ali',
      platformCreatedAt: new Date(1_700_000_000_000),
    });
  });

  it('a one-word name has no last name', async () => {
    const { client, adapter } = build();
    await adapter.sendDmCard(channel('telegram'), '42', {
      contact: { ...CONTACT, name: 'Sara' },
    });
    expect(client.sendContact.mock.calls[0]).toEqual([
      '42',
      {
        phoneNumber: '+92 300 1234567',
        firstName: 'Sara',
        vcard: expect.stringContaining('\r\nN:;Sara;;;\r\n') as unknown,
      },
    ]);
  });

  it('a place with a name and an address goes as a venue', async () => {
    const { client, adapter } = build();
    const out = await adapter.sendDmCard(
      channel('telegram'),
      '42',
      { location: PLACE },
      { replyToPlatformId: '55' },
    );
    expect(client.sendVenue).toHaveBeenCalledWith(
      '42',
      24.8607,
      67.0011,
      'Office',
      'Shahrah-e-Faisal, Karachi',
      { replyToMessageId: 55 },
    );
    expect(client.sendLocation).not.toHaveBeenCalled();
    expect(out.text).toBe('Office');
  });

  it('a pin with neither a name nor an address goes as a plain location', async () => {
    const { client, adapter } = build();
    await adapter.sendDmCard(
      channel('telegram'),
      '42',
      { location: PIN },
      { replyToPlatformId: '55' },
    );
    expect(client.sendVenue).not.toHaveBeenCalled();
    expect(client.sendLocation.mock.calls).toEqual([
      ['42', -33.8688, 151.2093, { replyToMessageId: 55 }],
    ]);
  });

  it('a place with only a name, or only an address, still goes as a venue: the coordinates fill the address line', async () => {
    const { client, adapter } = build();
    await adapter.sendDmCard(
      channel('telegram'),
      '42',
      { location: { ...PLACE, address: null } },
      { replyToPlatformId: '55' },
    );
    await adapter.sendDmCard(channel('telegram'), '42', {
      location: { ...PLACE, name: null },
    });
    expect(client.sendLocation).not.toHaveBeenCalled();
    expect(client.sendVenue.mock.calls).toEqual([
      [
        '42',
        24.8607,
        67.0011,
        'Office',
        '24.8607, 67.0011',
        { replyToMessageId: 55 },
      ],
      ['42', 24.8607, 67.0011, 'Shahrah-e-Faisal, Karachi', '24.8607, 67.0011'],
    ]);
  });
});

describe('telegramContactVcard', () => {
  it('escapes commas, semicolons, backslashes and newlines', () => {
    const v = telegramContactVcard({
      name: 'Khan, Sara; \\Ops\nTeam',
      phones: ['+1 555 0100'],
      emails: [],
    });
    expect(v).toContain('\r\nFN:Khan\\, Sara\\; \\\\Ops\\nTeam\r\n');
  });

  it("stays within Telegram's 2048 bytes by dropping entries from the end", () => {
    const emails = Array.from(
      { length: 10 },
      (_, i) => `${'x'.repeat(200)}${i}@example.com`,
    );
    const v = telegramContactVcard({
      name: 'Sara',
      phones: ['+1 555 0100', '+1 555 0101'],
      emails,
    })!;
    expect(Buffer.byteLength(v, 'utf8')).toBeLessThanOrEqual(2048);
    expect(v).toContain('TEL;TYPE=CELL:+1 555 0100');
    expect(v).toContain('TEL;TYPE=CELL:+1 555 0101');
    expect(v).toContain(`EMAIL;TYPE=INTERNET:${emails[0]}`);
    expect(v).not.toContain(emails[9]);
    expect(v.endsWith('\r\nEND:VCARD')).toBe(true);
  });
});
