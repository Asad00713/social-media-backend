import { createHash } from 'crypto';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { spawn } from 'child_process';
import { attachmentRefusal } from '../common/net/attachment-refusal';
import { fetchPublicMedia } from '../common/net/public-fetch';
import { RecordingUnreadableError, transcodeToOggOpus } from './audio-tools';
import { CloudflareR2Service } from './cloudflare-r2.service';
import { WorkSlots } from './image-slots';

/**
 * Where the Ogg/Opus copies of voice notes are kept. Like the Instagram JPEG
 * copies (`derived/ig-jpeg`), they are no upload's own file.
 */
export const VOICE_OGG_PREFIX = 'derived/voice-ogg';

/** The R2 cap on a recorded voice note (`MAX_BYTES.voice`). */
const MAX_VOICE_BYTES = 25 * 1024 * 1024;

/** At most two conversions at once, per process (web and worker each). */
const voiceWork = new WorkSlots(2);

/**
 * A voice note is recorded in the browser as WAV, which Mastodon, Messenger
 * and Instagram take. WhatsApp and Telegram take a voice note only as Ogg/Opus
 * (mono, for WhatsApp), so before one goes out on those two it is converted
 * with ffmpeg.
 *
 * Done at send time, not at upload, as with the Instagram JPEG: only two
 * platforms need it, and the inbox keeps playing the original. The copy's key
 * is the SHA-256 of the source URL, so a retry reuses it.
 */
@Injectable()
export class VoiceNoteService implements OnModuleInit {
  private readonly logger = new Logger(VoiceNoteService.name);
  private readonly ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';

  constructor(private readonly r2: CloudflareR2Service) {}

  /** A missing ffmpeg fails every WhatsApp/Telegram voice note: say so at boot, loudly. */
  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    const probe = spawn(this.ffmpegPath, ['-version'], { stdio: 'ignore' });
    probe.on('error', () =>
      this.logger.error(
        `ffmpeg was not found ("${this.ffmpegPath}"): voice notes to WhatsApp and Telegram will fail until it is installed`,
      ),
    );
  }

  /** The recording as mono Ogg/Opus. */
  async toOggOpus(recording: Buffer): Promise<Buffer> {
    return voiceWork.run(async () => {
      try {
        return await transcodeToOggOpus(recording, {
          ffmpegPath: this.ffmpegPath,
        });
      } catch (error) {
        // ffmpeg's own words (and the temp path in them) go to the log only.
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Voice note conversion failed: ${reason}`);
        if (error instanceof RecordingUnreadableError) {
          throw new BadRequestException(
            'This voice note could not be read. Record it again and send it.',
          );
        }
        // A missing ffmpeg or a timeout is the server's fault, and may pass.
        throw new InternalServerErrorException(
          'This voice note could not be converted right now. Try again in a moment.',
        );
      }
    });
  }

  /** A public URL of the recording as mono Ogg/Opus, converting it once. */
  async ensureOggUrl(url: string): Promise<string> {
    const key = `${VOICE_OGG_PREFIX}/${createHash('sha256').update(url).digest('hex')}.ogg`;
    const existing = await this.r2.verifyObject(key);
    if (existing.exists) return this.r2.publicUrlOf(key);

    const recording = await this.download(url);
    const ogg = await this.toOggOpus(recording);
    const stored = await this.r2.putObject(key, ogg, 'audio/ogg');
    this.logger.log(
      `Converted a voice note to Ogg/Opus (${recording.length} → ${ogg.length} bytes): ${key}`,
    );
    return stored.publicUrl;
  }

  private async download(url: string): Promise<Buffer> {
    let res: Response;
    try {
      res = await fetchPublicMedia(url, { maxBytes: MAX_VOICE_BYTES });
    } catch (err) {
      throw attachmentRefusal(err) ?? err;
    }
    if (!res.ok) {
      throw new BadRequestException(
        `This voice note could not be downloaded to convert it (HTTP ${res.status})`,
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }
}
