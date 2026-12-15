import 'reflect-metadata';
import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ThrottlerGuard } from '@nestjs/throttler';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { LibraryUploadController } from '../library-upload.controller';
import { MediaLibraryController } from '../media-library.controller';
import {
  MEDIA_LINK_THROTTLE,
  MEDIA_UPLOAD_THROTTLE,
  mediaUploadTracker,
} from './upload-throttle';

const upload = (name: string) =>
  Reflect.get(LibraryUploadController.prototype, name) as object;

/**
 * Every route that stores or registers a file is limited per person, so one
 * account (or a stolen token) cannot hammer storage. Generous on purpose: a
 * dropped folder of pictures is one presign and one registration each.
 */
describe('media upload throttles', () => {
  it.each([
    'uploadFile',
    'uploadFromBase64',
    'presignComposerImage',
    'presignComposerVideo',
    'presignComposerDocument',
  ])('%s: JwtAuthGuard first, then a per-person upload throttle', (name) => {
    const h = upload(name);
    const guards = Reflect.getMetadata(GUARDS_METADATA, h) as unknown[];
    expect(guards.indexOf(JwtAuthGuard)).toBe(0);
    expect(guards).toContain(ThrottlerGuard);
    const { limit, ttl } = MEDIA_UPLOAD_THROTTLE.default;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', h)).toBe(limit);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', h)).toBe(ttl);
    expect(Reflect.getMetadata('THROTTLER:TRACKERdefault', h)).toBe(
      mediaUploadTracker,
    );
  });

  it('upload/url (the server downloads) has the tighter link throttle', () => {
    const h = upload('uploadFromUrl');
    expect(Reflect.getMetadata(GUARDS_METADATA, h)).toEqual([
      JwtAuthGuard,
      ThrottlerGuard,
    ]);
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', h)).toBe(
      MEDIA_LINK_THROTTLE.default.limit,
    );
    expect(MEDIA_LINK_THROTTLE.default.limit).toBeLessThan(
      MEDIA_UPLOAD_THROTTLE.default.limit,
    );
  });

  it('POST items (the registration after a presign) is throttled too', () => {
    const h = Reflect.get(
      MediaLibraryController.prototype,
      'createMediaItem',
    ) as object;
    expect(Reflect.getMetadata(GUARDS_METADATA, h)).toContain(ThrottlerGuard);
    expect(Reflect.getMetadata('THROTTLER:TRACKERdefault', h)).toBe(
      mediaUploadTracker,
    );
  });

  it('the tracker keys by person, and is a 401 without one', () => {
    expect(mediaUploadTracker({ user: { userId: 'u1' } })).toBe(
      'media-upload:u1',
    );
    expect(() => mediaUploadTracker({})).toThrow(UnauthorizedException);
  });
});
