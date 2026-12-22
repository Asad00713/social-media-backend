import { Test } from '@nestjs/testing';
import { PinterestPublisher } from './pinterest.publisher';
import { PinterestService } from '../../channels/services/pinterest.service';
import type { PublishOptions } from './base.publisher';

/**
 * A customer's Pins were blocked twice (2026-12-20, 2026-12-22) by two rules
 * of ours, not Pinterest's: a title was required, and a link typed as
 * `www.example.com` was refused for having no https://. PinCreate needs only
 * a board and media; the link is now read as the address the person meant.
 */
describe('PinterestPublisher - optional title and typed links', () => {
  let publisher: PinterestPublisher;
  let createPin: jest.Mock;

  beforeEach(async () => {
    createPin = jest.fn().mockResolvedValue({ pinId: 'pin-1' });
    const moduleRef = await Test.createTestingModule({
      providers: [
        PinterestPublisher,
        { provide: PinterestService, useValue: { createPin } },
      ],
    }).compile();
    publisher = moduleRef.get(PinterestPublisher);
  });

  const options = (
    metadata: Record<string, unknown>,
    content = 'Caption',
  ): PublishOptions =>
    ({
      content,
      mediaItems: [{ type: 'image', url: 'https://x/a.jpg' }],
      accessToken: 'token',
      platformAccountId: 'acct',
      channelMetadata: {},
      channelId: 1,
      metadata: { boardId: 'board-1', ...metadata },
    }) as unknown as PublishOptions;

  /** createPin(token, board, title, description, url, opts) */
  const call = (): unknown[] => (createPin.mock.calls as unknown[][])[0];
  const sentTitle = (): unknown => call()[2];
  const sentLink = (): unknown =>
    (call()[5] as { link?: string } | undefined)?.link;

  it('publishes a Pin with no title, and sends no title', async () => {
    await publisher.publish(options({ description: 'Peace & Calm' }));
    expect(createPin).toHaveBeenCalledTimes(1);
    // Never the caption, never "Pin": a title nobody wrote.
    expect(sentTitle()).toBeUndefined();
  });

  it('treats a blank title as none', async () => {
    await publisher.publish(options({ title: '   ' }));
    expect(sentTitle()).toBeUndefined();
  });

  it('sends a typed title, trimmed', async () => {
    await publisher.publish(options({ title: '  Peace & Calm ' }));
    expect(sentTitle()).toBe('Peace & Calm');
  });

  it('still refuses a title over 100 characters', async () => {
    await expect(
      publisher.publish(options({ title: 'x'.repeat(101) })),
    ).rejects.toThrow(/100/);
    expect(createPin).not.toHaveBeenCalled();
  });

  it('sends a link typed without https:// as an https address', async () => {
    await publisher.publish(
      options({ title: 'T', destinationLink: 'www.universalflowhealing.one' }),
    );
    expect(sentLink()).toBe('https://www.universalflowhealing.one');
  });

  it('reads the legacy `link` key the same way', async () => {
    await publisher.publish(options({ title: 'T', link: 'example.com/shop' }));
    expect(sentLink()).toBe('https://example.com/shop');
  });

  it('sends no link when none was typed', async () => {
    await publisher.publish(options({ title: 'T' }));
    expect(sentLink()).toBeUndefined();
  });

  it('refuses what is no web address before anything is uploaded', async () => {
    await expect(
      publisher.publish(options({ title: 'T', destinationLink: 'not a link' })),
    ).rejects.toThrow('not a web address');
    expect(createPin).not.toHaveBeenCalled();
  });
});
