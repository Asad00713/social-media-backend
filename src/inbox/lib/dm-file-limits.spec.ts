import { dmFileRefusal } from './dm-file-limits';

const MB = 1_000_000;
const MIB = 1024 * 1024;

const photo = (size?: number, contentType = 'image/jpeg', name = 'a.jpg') => ({
  kind: 'image' as const,
  contentType,
  size,
  name,
});

describe('dmFileRefusal', () => {
  it('refuses a 6 MB photo on WhatsApp with the exact copy', () => {
    expect(dmFileRefusal('whatsapp', photo(6 * MB))).toBe(
      'WhatsApp takes photos up to 5 MB.',
    );
  });

  it('takes the same 6 MB photo on Telegram', () => {
    expect(dmFileRefusal('telegram', photo(6 * MB))).toBeNull();
  });

  it('takes a WhatsApp photo at exactly the limit', () => {
    expect(dmFileRefusal('whatsapp', photo(5 * MB))).toBeNull();
    expect(dmFileRefusal('whatsapp', photo(5 * MB + 1))).not.toBeNull();
  });

  it('refuses a Word document on Instagram by its extension', () => {
    expect(
      dmFileRefusal('instagram', {
        kind: 'file',
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 1000,
        name: 'brief.docx',
      }),
    ).toBe("Instagram doesn't take DOCX files.");
  });

  it('takes a PDF on Instagram', () => {
    expect(
      dmFileRefusal('instagram', {
        kind: 'file',
        contentType: 'application/pdf',
        size: 1000,
        name: 'brief.pdf',
      }),
    ).toBeNull();
  });

  it('names the type from the MIME when there is no file name', () => {
    expect(
      dmFileRefusal('whatsapp', {
        kind: 'image',
        contentType: 'image/gif',
        size: 1000,
      }),
    ).toBe("WhatsApp doesn't take GIF files.");
    expect(
      dmFileRefusal('whatsapp', {
        kind: 'video',
        contentType: 'video/quicktime',
      }),
    ).toBe("WhatsApp doesn't take MOV files.");
  });

  it('an unknown size checks the type only', () => {
    expect(dmFileRefusal('whatsapp', photo(undefined))).toBeNull();
    expect(dmFileRefusal('whatsapp', photo(null as unknown as number))).toBe(
      null,
    );
    expect(
      dmFileRefusal('whatsapp', photo(undefined, 'image/heic', 'x.heic')),
    ).toBe("WhatsApp doesn't take HEIC files.");
  });

  it('a MIME with parameters is matched on its bare type', () => {
    expect(
      dmFileRefusal('whatsapp', {
        kind: 'audio',
        contentType: 'audio/mpeg; charset=binary',
        size: 1000,
        name: 'a.mp3',
      }),
    ).toBeNull();
  });

  it('uses our upload cap when it is below the platform limit', () => {
    // WhatsApp documents go to 100 MB; our file uploads stop at 25 MiB.
    const file = (size: number) => ({
      kind: 'file' as const,
      contentType: 'application/pdf',
      size,
      name: 'a.pdf',
    });
    expect(dmFileRefusal('whatsapp', file(25 * MIB))).toBeNull();
    expect(dmFileRefusal('whatsapp', file(25 * MIB + 1))).toBe(
      'WhatsApp takes files up to 25 MB.',
    );
    // Slack has no lower limit of its own.
    expect(dmFileRefusal('slack', photo(10 * MIB + 1))).toBe(
      'Slack takes photos up to 10 MB.',
    );
  });

  it('names each kind in the copy', () => {
    expect(
      dmFileRefusal('whatsapp', {
        kind: 'video',
        contentType: 'video/mp4',
        size: 17 * MB,
      }),
    ).toBe('WhatsApp takes videos up to 16 MB.');
    expect(
      dmFileRefusal('whatsapp', {
        kind: 'audio',
        contentType: 'audio/mpeg',
        size: 17 * MB,
      }),
    ).toBe('WhatsApp takes audio files up to 16 MB.');
  });

  it('a voice note on WhatsApp/Telegram is converted, so only our cap applies', () => {
    const voice = (size: number) => ({
      kind: 'voice' as const,
      contentType: 'audio/wav',
      size,
    });
    expect(dmFileRefusal('whatsapp', voice(20 * MB))).toBeNull();
    expect(dmFileRefusal('telegram', voice(20 * MB))).toBeNull();
    expect(dmFileRefusal('whatsapp', voice(25 * MIB + 1))).toBe(
      'WhatsApp takes audio files up to 25 MB.',
    );
    // Instagram sends the recording as it is.
    expect(dmFileRefusal('instagram', voice(26 * MB))).toBe(
      'Instagram takes audio files up to 25 MB.',
    );
  });

  it('Messenger photos stop at 8 MB (sent by URL)', () => {
    expect(dmFileRefusal('facebook', photo(9 * MB))).toBe(
      'Facebook takes photos up to 8 MB.',
    );
    expect(dmFileRefusal('facebook', photo(8 * MB))).toBeNull();
  });

  it('Discord takes up to 20 MiB a file', () => {
    const video = (size: number) => ({
      kind: 'video' as const,
      contentType: 'video/mp4',
      size,
    });
    expect(dmFileRefusal('discord', video(20 * MIB))).toBeNull();
    expect(dmFileRefusal('discord', video(20 * MIB + 1))).toBe(
      'Discord takes videos up to 20 MB.',
    );
  });

  it('Mastodon takes no documents and Bluesky no files at all', () => {
    expect(
      dmFileRefusal('mastodon', {
        kind: 'file',
        contentType: 'application/pdf',
        name: 'a.pdf',
      }),
    ).toBe("Mastodon doesn't take PDF files.");
    expect(dmFileRefusal('mastodon', photo(1000))).toBeNull();
    expect(dmFileRefusal('bluesky', photo(1000))).toBe(
      "Bluesky doesn't take JPG files.",
    );
  });
});
