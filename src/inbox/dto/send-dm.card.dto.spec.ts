import { ValidationPipe } from '@nestjs/common';
import { SendDmDto } from './send-dm.dto';
import { CreateInboxUploadUrlDto } from './create-upload-url.dto';
import { CreateScheduledMessageDto } from './create-scheduled-message.dto';

/** The same pipe main.ts installs globally. */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

async function accepts(metatype: new () => object, body: unknown) {
  try {
    await pipe.transform(body, { type: 'body', metatype });
    return true;
  } catch {
    return false;
  }
}

const CONTACT = {
  name: 'Sara Khan',
  phones: ['+92 300 1234567'],
  emails: ['sara@example.com'],
};
const LOCATION = {
  latitude: 24.8607,
  longitude: 67.0011,
  name: 'Office',
  address: 'Shahrah-e-Faisal, Karachi',
};
const FILE = {
  kind: 'file',
  url: 'https://cdn.example.com/a.pdf',
  contentType: 'application/pdf',
};

describe('SendDmDto contact card', () => {
  it('takes a contact with empty text', async () => {
    expect(await accepts(SendDmDto, { text: '', contact: CONTACT })).toBe(true);
  });

  it('emails may be left out or empty', async () => {
    const noEmails = { name: CONTACT.name, phones: CONTACT.phones };
    expect(await accepts(SendDmDto, { text: '', contact: noEmails })).toBe(
      true,
    );
    expect(
      await accepts(SendDmDto, {
        text: '',
        contact: { ...CONTACT, emails: [] },
      }),
    ).toBe(true);
  });

  it.each([
    ['no name', { ...CONTACT, name: '' }],
    ['a blank name', { ...CONTACT, name: '   ' }],
    ['a name over 200', { ...CONTACT, name: 'a'.repeat(201) }],
    ['no phones', { ...CONTACT, phones: [] }],
    ['six phones', { ...CONTACT, phones: Array(6).fill('+123456') }],
    ['a phone with letters', { ...CONTACT, phones: ['+12abc'] }],
    ['a phone under 3', { ...CONTACT, phones: ['12'] }],
    ['a phone over 32', { ...CONTACT, phones: ['1'.repeat(33)] }],
    // The stored card's reader keeps 3 to 20 digits: a phone outside that
    // would be sent and then shown without its number.
    ['a phone of 21 digits', { ...CONTACT, phones: ['+' + '1'.repeat(21)] }],
    ['a phone of 2 digits padded to 3+', { ...CONTACT, phones: ['1 - 2'] }],
    ['a bad email', { ...CONTACT, emails: ['not-an-email'] }],
    ['six emails', { ...CONTACT, emails: Array(6).fill('a@b.co') }],
    ['an unknown field', { ...CONTACT, org: 'x' }],
  ])('refuses %s', async (_label, contact) => {
    expect(await accepts(SendDmDto, { text: '', contact })).toBe(false);
  });

  it('takes a phone of exactly 3 and of exactly 20 digits, up to 32 characters', async () => {
    for (const p of [
      '123',
      '+' + '1'.repeat(20),
      '+1 (650) 555-1234',
      '+12 (345) 678-901 234 567 890',
    ]) {
      expect(
        await accepts(SendDmDto, {
          text: '',
          contact: { ...CONTACT, phones: [p] },
        }),
      ).toBe(true);
    }
  });
});

describe('SendDmDto location', () => {
  it('takes a location with empty text, name and address optional or null', async () => {
    expect(await accepts(SendDmDto, { text: '', location: LOCATION })).toBe(
      true,
    );
    expect(
      await accepts(SendDmDto, {
        text: '',
        location: { latitude: 0, longitude: 0 },
      }),
    ).toBe(true);
    expect(
      await accepts(SendDmDto, {
        text: '',
        location: { latitude: -90, longitude: 180, name: null, address: null },
      }),
    ).toBe(true);
  });

  it.each([
    ['latitude over 90', { ...LOCATION, latitude: 90.0001 }],
    ['latitude under -90', { ...LOCATION, latitude: -91 }],
    ['longitude over 180', { ...LOCATION, longitude: 181 }],
    ['longitude under -180', { ...LOCATION, longitude: -180.5 }],
    ['no latitude', { longitude: 1 }],
    ['a string latitude', { ...LOCATION, latitude: 'north' }],
    ['a name over 200', { ...LOCATION, name: 'a'.repeat(201) }],
    ['an address over 200', { ...LOCATION, address: 'a'.repeat(201) }],
  ])('refuses %s', async (_label, location) => {
    expect(await accepts(SendDmDto, { text: '', location })).toBe(false);
  });
});

describe('SendDmDto: one card, and never with files', () => {
  it('refuses a contact and a location together', async () => {
    expect(
      await accepts(SendDmDto, {
        text: '',
        contact: CONTACT,
        location: LOCATION,
      }),
    ).toBe(false);
  });

  it('refuses a card with attachments', async () => {
    expect(
      await accepts(SendDmDto, {
        text: '',
        contact: CONTACT,
        attachments: [FILE],
      }),
    ).toBe(false);
    expect(
      await accepts(SendDmDto, {
        text: '',
        location: LOCATION,
        attachments: [FILE],
      }),
    ).toBe(false);
  });

  it('a card with an empty attachments list is fine', async () => {
    expect(
      await accepts(SendDmDto, {
        text: '',
        contact: CONTACT,
        attachments: [],
      }),
    ).toBe(true);
  });

  it('text stays required as a string', async () => {
    expect(await accepts(SendDmDto, { contact: CONTACT })).toBe(false);
  });
});

describe('cards are not schedulable', () => {
  it('a scheduled message refuses a contact or a location', async () => {
    const base = {
      inboxConversationId: '6f1f0d8e-4b9e-4c4c-9a7c-2f7f0a0b1c2d',
      sendAt: '2030-01-01T10:00:00.000Z',
      text: 'hi',
    };
    expect(await accepts(CreateScheduledMessageDto, base)).toBe(true);
    expect(
      await accepts(CreateScheduledMessageDto, { ...base, contact: CONTACT }),
    ).toBe(false);
    expect(
      await accepts(CreateScheduledMessageDto, { ...base, location: LOCATION }),
    ).toBe(false);
  });
});

describe('CreateInboxUploadUrlDto', () => {
  it('takes the audio kind', async () => {
    expect(
      await accepts(CreateInboxUploadUrlDto, {
        kind: 'audio',
        contentType: 'audio/mpeg',
        sizeBytes: 1000,
        filename: 'song.mp3',
      }),
    ).toBe(true);
  });
});
