import { spawn as nodeSpawn } from 'child_process';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Hand-rolled (product-specific): a thin spawn of the ffmpeg binary the image
 * ships (`apk add ffmpeg` in the Dockerfile). The npm wrappers (fluent-ffmpeg
 * is archived; ffmpeg-static bundles a second 70 MB binary) add nothing over
 * these few lines.
 *
 * What WhatsApp needs for a voice note: "Ogg files encoded with the OPUS
 * codec", mono only (WhatsApp audio-messages docs). Telegram's sendVoice
 * takes the same file. 32 kb/s VoIP-tuned Opus is what the apps send
 * themselves: two minutes come to about half a megabyte.
 */
export const OGG_OPUS_OUTPUT_ARGS: readonly string[] = [
  '-vn',
  '-map_metadata',
  '-1',
  '-ac',
  '1',
  '-ar',
  '48000',
  '-c:a',
  'libopus',
  '-b:a',
  '32k',
  '-application',
  'voip',
  '-f',
  'ogg',
  'pipe:1',
];

/** A two-minute note converts in well under a second; this only stops a hang. */
export const TRANSCODE_TIMEOUT_MS = 30_000;

/** WhatsApp's audio cap. A voice note that converts larger than this is not one. */
export const MAX_OGG_BYTES = 16 * 1024 * 1024;

/** ffmpeg ran and could not read the input: the recording is at fault, not the server. */
export class RecordingUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordingUnreadableError';
  }
}

export interface TranscodeDeps {
  spawn?: typeof nodeSpawn;
  ffmpegPath?: string;
  timeoutMs?: number;
}

/**
 * Convert any recording ffmpeg reads (WAV, WebM/Opus, MP4/AAC, MP3) into a
 * mono Ogg/Opus file. The input goes through a temporary file, not stdin: an
 * MP4 from Safari keeps its index at the end, which a pipe cannot seek to.
 */
export async function transcodeToOggOpus(
  input: Buffer,
  deps: TranscodeDeps = {},
): Promise<Buffer> {
  if (input.length === 0) throw new Error('The recording is empty');
  const spawn = deps.spawn ?? nodeSpawn;
  const ffmpegPath = deps.ffmpegPath ?? 'ffmpeg';
  const timeoutMs = deps.timeoutMs ?? TRANSCODE_TIMEOUT_MS;

  const inputPath = join(
    tmpdir(),
    `voice-${Date.now()}-${randomBytes(6).toString('hex')}`,
  );
  try {
    await fs.writeFile(inputPath, input);
    return await run(spawn, ffmpegPath, inputPath, timeoutMs);
  } finally {
    await fs.rm(inputPath, { force: true });
  }
}

function run(
  spawn: typeof nodeSpawn,
  ffmpegPath: string,
  inputPath: string,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-i',
        inputPath,
        ...OGG_OPUS_OUTPUT_ARGS,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = '';
    let failure: Error | null = null;
    let settled = false;

    const fail = (e: Error) => {
      if (failure) return;
      failure = e;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(
      () => fail(new Error('Converting the recording took too long')),
      timeoutMs,
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OGG_BYTES) {
        fail(new Error('The converted recording is larger than 16 MB'));
        return;
      }
      out.push(chunk);
    });
    // Only the tail matters for the reason; keep it bounded.
    child.stderr?.on('data', (chunk: Buffer) => {
      err = (err + chunk.toString('utf8')).slice(-2000);
    });

    const finish = (e: Error | null, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (e) reject(e);
      else resolve(value!);
    };

    child.on('error', (e: NodeJS.ErrnoException) => {
      finish(
        e.code === 'ENOENT'
          ? new Error('ffmpeg is not installed on this server')
          : e,
      );
    });
    child.on('close', (code: number | null) => {
      if (failure) return finish(failure);
      if (code !== 0) {
        return finish(
          new RecordingUnreadableError(
            `ffmpeg could not read the recording: ${err.trim() || `exit code ${code}`}`,
          ),
        );
      }
      const result = Buffer.concat(out);
      if (result.length === 0) {
        return finish(new Error('ffmpeg wrote no audio'));
      }
      finish(null, result);
    });
  });
}
