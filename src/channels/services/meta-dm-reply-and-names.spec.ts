/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */

import { FacebookService } from './facebook.service';
import { InstagramService } from './instagram.service';

/**
 * Meta's Send API takes the quoted message as a top-level `reply_to: { mid }`
 * beside `recipient` and `message` (Messenger "Send a reply to a message",
 * Instagram "Send a reply"). These pin where it goes, that only the first
 * message of an attachment + text pair carries it, and that a send without a
 * target leaves the field out entirely.
 */
describe('Meta DM sends — reply_to', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    let n = 0;
    fetchMock = jest.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({ message_id: `m_${++n}`, recipient_id: 'r' }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  const bodies = () =>
    fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body as string));

  describe('Messenger', () => {
    const fb = () => new FacebookService();

    it('sendMessengerMessage puts reply_to.mid at the top level', async () => {
      await fb().sendMessengerMessage('page', 'tok', 'psid', 'hi', 'm_parent');
      expect(bodies()[0]).toEqual({
        recipient: { id: 'psid' },
        message: { text: 'hi' },
        messaging_type: 'RESPONSE',
        reply_to: { mid: 'm_parent' },
      });
    });

    it('sendMessengerMessage leaves reply_to out without a target', async () => {
      await fb().sendMessengerMessage('page', 'tok', 'psid', 'hi');
      expect(bodies()[0]).not.toHaveProperty('reply_to');
    });

    it('sendMessengerAttachmentMessage quotes on the attachment only', async () => {
      await fb().sendMessengerAttachmentMessage(
        'page',
        'tok',
        'psid',
        { kind: 'image', url: 'https://r2.test/a.png' },
        'caption',
        'm_parent',
      );
      const [first, second] = bodies();
      expect(first.reply_to).toEqual({ mid: 'm_parent' });
      expect(first.message.attachment.type).toBe('image');
      expect(second.message).toEqual({ text: 'caption' });
      expect(second).not.toHaveProperty('reply_to');
    });

    it('sendMessengerAttachmentMessage keeps the attachment id and names the text message as an alias', async () => {
      const out = await fb().sendMessengerAttachmentMessage(
        'page',
        'tok',
        'psid',
        { kind: 'image', url: 'https://r2.test/a.png' },
        'caption',
      );
      expect(out.platformItemId).toBe('m_1');
      expect(out.platformAliasIds).toEqual(['m_2']);
      const bare = await fb().sendMessengerAttachmentMessage(
        'page',
        'tok',
        'psid',
        { kind: 'image', url: 'https://r2.test/a.png' },
      );
      expect(bare).not.toHaveProperty('platformAliasIds');
    });

    it('sendMessengerAttachmentMessage leaves reply_to out without a target', async () => {
      await fb().sendMessengerAttachmentMessage('page', 'tok', 'psid', {
        kind: 'file',
        url: 'https://r2.test/a.pdf',
      });
      expect(bodies()[0]).not.toHaveProperty('reply_to');
    });
  });

  describe('Instagram', () => {
    const ig = () => new InstagramService();

    it('sendDirectMessage puts reply_to.mid at the top level', async () => {
      await ig().sendDirectMessage('ig', 'tok', 'ig:igsid', 'hi', 'm_parent');
      expect(bodies()[0]).toEqual({
        recipient: { id: 'igsid' },
        message: { text: 'hi' },
        reply_to: { mid: 'm_parent' },
      });
    });

    it('sendDirectMessage leaves reply_to out without a target', async () => {
      await ig().sendDirectMessage('ig', 'tok', 'ig:igsid', 'hi');
      expect(bodies()[0]).not.toHaveProperty('reply_to');
    });

    it('sendDirectAttachmentMessage quotes on the attachment only', async () => {
      await ig().sendDirectAttachmentMessage(
        'ig',
        'tok',
        'ig:igsid',
        { kind: 'video', url: 'https://r2.test/a.mp4' },
        'caption',
        'm_parent',
      );
      const [first, second] = bodies();
      expect(first.reply_to).toEqual({ mid: 'm_parent' });
      expect(first.message.attachment.type).toBe('video');
      expect(second).not.toHaveProperty('reply_to');
    });

    it('sendDirectAttachmentMessage keeps the attachment id and names the text message as an alias', async () => {
      const out = await ig().sendDirectAttachmentMessage(
        'ig',
        'tok',
        'ig:igsid',
        { kind: 'image', url: 'https://r2.test/a.png' },
        'caption',
      );
      expect(out.platformItemId).toBe('m_1');
      expect(out.platformAliasIds).toEqual(['m_2']);
      const bare = await ig().sendDirectAttachmentMessage(
        'ig',
        'tok',
        'ig:igsid',
        { kind: 'image', url: 'https://r2.test/a.png' },
      );
      expect(bare).not.toHaveProperty('platformAliasIds');
    });

    it('sendDirectAttachmentMessage leaves reply_to out without a target', async () => {
      await ig().sendDirectAttachmentMessage('ig', 'tok', 'ig:igsid', {
        kind: 'image',
        url: 'https://r2.test/a.png',
      });
      expect(bodies()[0]).not.toHaveProperty('reply_to');
    });
  });
});

/** The Graph thread mappers keep the original file name Meta returns. */
describe('Meta DM polling — attachment names', () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
  });

  const thread = (from: string) => ({
    data: [
      {
        id: 'm_1',
        message: '',
        created_time: '2026-12-21T10:00:00+0000',
        from: { id: from },
        attachments: {
          data: [
            {
              mime_type: 'application/pdf',
              name: 'invoice.pdf',
              file_url: 'https://cdn.fbsbx.test/invoice.pdf',
            },
            {
              mime_type: 'image/jpeg',
              image_data: { url: 'https://scontent.test/p.jpg' },
            },
          ],
        },
      },
    ],
  });

  function stub(lookup: unknown, messages: unknown) {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => lookup })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => messages,
      }) as unknown as typeof fetch;
  }

  it('Messenger keeps name, and null when Meta sends none', async () => {
    stub({ data: [{ id: 't_1' }] }, thread('psid'));
    const [msg] = await new FacebookService().fetchMessengerThread(
      'page',
      'tok',
      'page:psid',
    );
    expect(msg.attachments?.map((a) => [a.kind, a.name])).toEqual([
      ['file', 'invoice.pdf'],
      ['image', null],
    ]);
  });

  it('Instagram keeps name, and null when Meta sends none', async () => {
    stub({ data: [{ id: 't_1' }] }, thread('igsid'));
    const [msg] = await new InstagramService().fetchDmThread(
      'ig',
      'tok',
      'ig:igsid',
    );
    expect(msg.attachments?.map((a) => [a.kind, a.name])).toEqual([
      ['file', 'invoice.pdf'],
      ['image', null],
    ]);
  });
});
