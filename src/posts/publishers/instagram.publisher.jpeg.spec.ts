/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/require-await -- test doubles are loosely typed */

import { Test } from '@nestjs/testing';
import { InstagramPublisher } from './instagram.publisher';
import { InstagramService } from '../../channels/services/instagram.service';
import { InstagramJpegService } from '../../media/instagram-jpeg.service';

/**
 * "JPEG is the only image format supported" (IG content publishing): every
 * picture Instagram gets passes through InstagramJpegService first, and the
 * URL it answers is the one sent. Videos are never touched.
 */
describe('InstagramPublisher — pictures go out as JPEG', () => {
  let publisher: InstagramPublisher;
  let svc: Record<string, jest.Mock>;
  let jpeg: { ensureJpeg: jest.Mock };

  beforeEach(async () => {
    svc = {
      createImagePostWithUserToken: jest
        .fn()
        .mockResolvedValue({ postId: '1' }),
      createCarouselPostWithUserToken: jest
        .fn()
        .mockResolvedValue({ postId: '1' }),
      createStoryWithUserToken: jest.fn().mockResolvedValue({ postId: '1' }),
      createVideoPostWithUserToken: jest
        .fn()
        .mockResolvedValue({ postId: '1' }),
      postCommentWithUserToken: jest.fn(),
    };
    jpeg = {
      ensureJpeg: jest.fn(async (url: string) => `${url}.as.jpg`),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        InstagramPublisher,
        { provide: InstagramService, useValue: svc },
        { provide: InstagramJpegService, useValue: jpeg },
      ],
    }).compile();
    publisher = moduleRef.get(InstagramPublisher);
  });

  const options = (mediaItems: any[], metadata: Record<string, any> = {}) => ({
    content: 'x',
    mediaItems,
    accessToken: 'token',
    platformAccountId: 'acct',
    channelMetadata: {},
    channelId: 1,
    metadata,
  });
  const img = (url: string) => ({ type: 'image', url });
  const vid = (url: string) => ({ type: 'video', url });

  it('a single feed picture is sent as its JPEG', async () => {
    await publisher.publish(options([img('https://s/a.png')]));
    expect(svc.createImagePostWithUserToken.mock.calls[0][2]).toBe(
      'https://s/a.png.as.jpg',
    );
  });

  it.each(['feed', 'carousel'])(
    'every %s carousel picture is sent as its JPEG, videos as they are',
    async (postType) => {
      await publisher.publish(
        options([img('https://s/a.png'), vid('https://s/v.mp4')], { postType }),
      );
      const items = svc.createCarouselPostWithUserToken.mock.calls[0][2];
      expect(items.map((i: { url: string }) => i.url)).toEqual([
        'https://s/a.png.as.jpg',
        'https://s/v.mp4',
      ]);
      expect(jpeg.ensureJpeg).toHaveBeenCalledTimes(1);
    },
  );

  it('a story picture is sent as its JPEG', async () => {
    await publisher.publish(
      options([img('https://s/a.webp')], { postType: 'story' }),
    );
    expect(svc.createStoryWithUserToken.mock.calls[0][2]).toBe(
      'https://s/a.webp.as.jpg',
    );
  });

  it('a reel video is never converted', async () => {
    await publisher.publish(
      options([vid('https://s/v.mp4')], { postType: 'reel' }),
    );
    expect(jpeg.ensureJpeg).not.toHaveBeenCalled();
    expect(svc.createVideoPostWithUserToken.mock.calls[0][2]).toBe(
      'https://s/v.mp4',
    );
  });

  it('a picture that cannot be converted fails the publish before Meta is called', async () => {
    jpeg.ensureJpeg.mockRejectedValue(new Error('Instagram needs a JPEG'));
    await expect(
      publisher.publish(options([img('https://s/a.png')])),
    ).rejects.toThrow('Instagram needs a JPEG');
    expect(svc.createImagePostWithUserToken).not.toHaveBeenCalled();
  });
});
