import { ValidationPipe } from '@nestjs/common';
import { SendDmDto } from './send-dm.dto';
import { CreateScheduledMessageDto } from './create-scheduled-message.dto';
import { UpdateScheduledMessageDto } from './update-scheduled-message.dto';
import { toSendOptions } from './send-options.dto';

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

/**
 * The Inbox upload hook builds every attachment as
 * `{ kind, url, contentType, thumbnailUrl }` and sends it as is. With
 * forbidNonWhitelisted, an unknown `thumbnailUrl` turned every attachment send
 * into a 400 ("Not sent · Something went wrong").
 */
describe('DmAttachmentDto: what the live Inbox sends', () => {
  const image = {
    kind: 'image',
    url: 'https://cdn.example.com/a.jpg',
    contentType: 'image/jpeg',
    thumbnailUrl: 'https://cdn.example.com/a.jpg',
  };
  const file = {
    kind: 'file',
    url: 'https://cdn.example.com/a.pdf',
    contentType: 'application/pdf',
    thumbnailUrl: null,
  };

  it('a message with an image and its thumbnailUrl is accepted', async () => {
    expect(await accepts(SendDmDto, { text: '', attachments: [image] })).toBe(
      true,
    );
  });

  it('a file with thumbnailUrl null is accepted', async () => {
    expect(await accepts(SendDmDto, { text: '', attachments: [file] })).toBe(
      true,
    );
  });

  it('an attachment without thumbnailUrl is still accepted', async () => {
    const bare: Partial<typeof image> = { ...image };
    delete bare.thumbnailUrl;
    expect(await accepts(SendDmDto, { text: '', attachments: [bare] })).toBe(
      true,
    );
  });

  it('a thumbnailUrl that is not a web URL is refused', async () => {
    expect(
      await accepts(SendDmDto, {
        text: '',
        attachments: [{ ...image, thumbnailUrl: 'javascript:alert(1)' }],
      }),
    ).toBe(false);
  });

  it('any other unknown field is still refused', async () => {
    expect(
      await accepts(SendDmDto, {
        text: '',
        attachments: [{ ...image, extra: 1 }],
      }),
    ).toBe(false);
  });

  it('a file with its original name and byte size is accepted, now or scheduled', async () => {
    const named = { ...file, name: 'Q3 report.pdf', size: 48213 };
    expect(await accepts(SendDmDto, { text: '', attachments: [named] })).toBe(
      true,
    );
    expect(
      await accepts(CreateScheduledMessageDto, {
        inboxConversationId: '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f',
        text: 'The report',
        attachments: [named],
        sendAt: '2030-01-01T10:00:00.000Z',
        timezone: 'Asia/Karachi',
      }),
    ).toBe(true);
  });

  it('a null name and size mean "not known" and are accepted', async () => {
    expect(
      await accepts(SendDmDto, {
        text: '',
        attachments: [{ ...file, name: null, size: null }],
      }),
    ).toBe(true);
  });

  it.each([[{ size: -1 }], [{ size: 1.5 }], [{ name: 'a'.repeat(256) }]])(
    'an attachment with %j is refused',
    async (bad) => {
      expect(
        await accepts(SendDmDto, {
          text: '',
          attachments: [{ ...file, ...bad }],
        }),
      ).toBe(false);
    },
  );

  it('a scheduled message with an image and its thumbnailUrl is accepted', async () => {
    expect(
      await accepts(CreateScheduledMessageDto, {
        inboxConversationId: '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f',
        text: 'Here it is',
        attachments: [image],
        sendAt: '2030-01-01T10:00:00.000Z',
        timezone: 'Asia/Karachi',
      }),
    ).toBe(true);
  });
});

describe('replyToItemId: the message a DM answers', () => {
  const ID = '0b6f5c1e-8a0e-4d2b-9a77-1f1f3c0d9e21';

  it('a send takes it as a uuid and toSendOptions copies it', async () => {
    expect(await accepts(SendDmDto, { text: 'hi', replyToItemId: ID })).toBe(
      true,
    );
    expect(toSendOptions({ replyToItemId: ID })).toEqual({ replyToItemId: ID });
  });

  it('a send refuses one that is not a uuid', async () => {
    expect(
      await accepts(SendDmDto, { text: 'hi', replyToItemId: 'wamid.X' }),
    ).toBe(false);
  });

  it('an explicit null is "no reply"', () => {
    expect(toSendOptions({ replyToItemId: null })).toEqual({});
  });

  it('a scheduled create and update take it', async () => {
    expect(
      await accepts(CreateScheduledMessageDto, {
        type: 'dm',
        threadKey: '7:conv',
        text: 'hi',
        sendAt: '2030-01-01T10:00:00.000Z',
        replyToItemId: ID,
      }),
    ).toBe(true);
    expect(
      await accepts(UpdateScheduledMessageDto, { replyToItemId: ID }),
    ).toBe(true);
    expect(
      await accepts(UpdateScheduledMessageDto, { replyToItemId: null }),
    ).toBe(true);
    expect(
      await accepts(UpdateScheduledMessageDto, { replyToItemId: 'nope' }),
    ).toBe(false);
  });
});
