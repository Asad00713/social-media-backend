import { createHash } from 'crypto';
import {
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ATTACHMENT_TOO_LARGE } from '../common/net/attachment-refusal';
import {
  fetchPublicMedia,
  UnsafeMediaUrlError,
} from '../common/net/public-fetch';
import { RecordingUnreadableError, transcodeToOggOpus } from './audio-tools';
import type { CloudflareR2Service } from './cloudflare-r2.service';
import { VOICE_OGG_PREFIX, VoiceNoteService } from './voice-note.service';

jest.mock('../common/net/public-fetch', () => {
  const actual = jest.requireActual<
    typeof import('../common/net/public-fetch')
  >('../common/net/public-fetch');
  return { ...actual, fetchPublicMedia: jest.fn() };
});
jest.mock('./audio-tools', () => {
  const actual =
    jest.requireActual<typeof import('./audio-tools')>('./audio-tools');
  return { ...actual, transcodeToOggOpus: jest.fn() };
});
const mockedFetch = fetchPublicMedia as unknown as jest.Mock;
const mockedTranscode = transcodeToOggOpus as unknown as jest.Mock;

const R2_BASE = 'https://pub.r2.dev';
const WAV_URL = 'https://pub.r2.dev/inbox/voice/ws/u/1-a.wav';
const WAV = Buffer.from('RIFF fake wav');
const OGG = Buffer.from('OggS fake opus');

function make() {
  const stored = new Map<string, Buffer>();
  const r2 = {
    verifyObject: jest.fn((key: string) =>
      Promise.resolve({ exists: stored.has(key) }),
    ),
    putObject: jest.fn((key: string, buffer: Buffer) => {
      stored.set(key, buffer);
      return Promise.resolve({ key, publicUrl: `${R2_BASE}/${key}` });
    }),
    publicUrlOf: jest.fn((key: string) => `${R2_BASE}/${key}`),
  };
  const service = new VoiceNoteService(r2 as unknown as CloudflareR2Service);
  return { service, r2, stored };
}

beforeEach(() => {
  mockedFetch.mockReset();
  mockedTranscode.mockReset();
});

describe('VoiceNoteService.ensureOggUrl', () => {
  it('converts the recording to Ogg/Opus and stores the copy', async () => {
    const { service, r2, stored } = make();
    mockedFetch.mockResolvedValue(new Response(new Uint8Array(WAV)));
    mockedTranscode.mockResolvedValue(OGG);

    const url = await service.ensureOggUrl(WAV_URL);

    const key = `${VOICE_OGG_PREFIX}/${createHash('sha256').update(WAV_URL).digest('hex')}.ogg`;
    expect(url).toBe(`${R2_BASE}/${key}`);
    expect((mockedTranscode.mock.calls[0] as unknown[])[0]).toEqual(WAV);
    expect(r2.putObject).toHaveBeenCalledWith(key, OGG, 'audio/ogg');
    expect(stored.get(key)?.equals(OGG)).toBe(true);
  });

  it('reuses the copy on a retry instead of converting again', async () => {
    const { service } = make();
    mockedFetch.mockResolvedValue(new Response(new Uint8Array(WAV)));
    mockedTranscode.mockResolvedValue(OGG);

    const first = await service.ensureOggUrl(WAV_URL);
    mockedFetch.mockClear();
    mockedTranscode.mockClear();
    const second = await service.ensureOggUrl(WAV_URL);

    expect(second).toBe(first);
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedTranscode).not.toHaveBeenCalled();
  });

  it('says the voice note could not be downloaded when R2 answers an error', async () => {
    const { service, r2 } = make();
    mockedFetch.mockResolvedValue(new Response('nope', { status: 404 }));

    await expect(service.ensureOggUrl(WAV_URL)).rejects.toThrow(
      /voice note could not be downloaded/i,
    );
    expect(r2.putObject).not.toHaveBeenCalled();
  });

  it('stores nothing when the conversion fails', async () => {
    const { service, r2 } = make();
    mockedFetch.mockResolvedValue(new Response(new Uint8Array(WAV)));
    mockedTranscode.mockRejectedValue(new Error('ffmpeg is not installed'));

    await expect(service.ensureOggUrl(WAV_URL)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(r2.putObject).not.toHaveBeenCalled();
  });

  it('turns a too-large or unreachable recording into the plain attachment 400', async () => {
    const { service } = make();
    mockedFetch.mockRejectedValue(
      new UnsafeMediaUrlError('over the cap', 'too_large'),
    );
    const err: unknown = await service
      .ensureOggUrl(WAV_URL)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe(ATTACHMENT_TOO_LARGE);
  });
});

describe('VoiceNoteService.toOggOpus', () => {
  it('converts a recording held in memory', async () => {
    const { service } = make();
    mockedTranscode.mockResolvedValue(OGG);
    const out = await service.toOggOpus(WAV);
    expect(out.equals(OGG)).toBe(true);
  });

  it('calls a recording ffmpeg cannot read the sender’s problem (400), without ffmpeg’s own output', async () => {
    const { service } = make();
    mockedTranscode.mockRejectedValue(
      new RecordingUnreadableError('Invalid data found in /tmp/voice-123'),
    );
    const err: unknown = await service.toOggOpus(WAV).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe(
      'This voice note could not be read. Record it again and send it.',
    );
  });

  it('calls a missing ffmpeg or a timeout a server fault (500), not the sender’s', async () => {
    const { service } = make();
    mockedTranscode.mockRejectedValue(new Error('ffmpeg is not installed'));
    const err: unknown = await service.toOggOpus(WAV).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect((err as Error).message).toBe(
      'This voice note could not be converted right now. Try again in a moment.',
    );
  });
});
