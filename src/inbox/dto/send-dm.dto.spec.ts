import { ValidationPipe } from '@nestjs/common';
import { SendDmDto } from './send-dm.dto';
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
