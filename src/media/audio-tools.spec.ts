import { EventEmitter } from 'events';
import { existsSync, readFileSync } from 'fs';
import { PassThrough } from 'stream';
import {
  OGG_OPUS_OUTPUT_ARGS,
  RecordingUnreadableError,
  transcodeToOggOpus,
} from './audio-tools';

/** A stand-in for the ffmpeg child: the test decides what it prints and how it ends. */
function fakeFfmpeg() {
  const calls: { cmd: string; args: string[]; inputBytes: Buffer | null }[] =
    [];
  let behave: (child: FakeChild) => void = () => undefined;
  const spawn = jest.fn((cmd: string, args: string[]) => {
    const child = new FakeChild();
    const inputPath = args[args.indexOf('-i') + 1];
    calls.push({
      cmd,
      args,
      inputBytes: existsSync(inputPath) ? readFileSync(inputPath) : null,
    });
    setImmediate(() => behave(child));
    return child;
  });
  return {
    spawn: spawn as unknown as typeof import('child_process').spawn,
    calls,
    on(fn: (child: FakeChild) => void) {
      behave = fn;
    },
  };
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  kill = jest.fn(() => {
    this.killed = true;
    return true;
  });
  finish(code: number, out = Buffer.alloc(0), err = '') {
    if (out.length) this.stdout.write(out);
    if (err) this.stderr.write(err);
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('close', code));
  }
}

const OGG = Buffer.from('OggS fake opus bytes');

describe('transcodeToOggOpus', () => {
  it('asks ffmpeg for mono 48 kHz Opus in an Ogg file — what a WhatsApp voice note must be', () => {
    const joined = OGG_OPUS_OUTPUT_ARGS.join(' ');
    expect(joined).toContain('-ac 1');
    expect(joined).toContain('-ar 48000');
    expect(joined).toContain('-c:a libopus');
    expect(joined).toContain('-f ogg');
    expect(OGG_OPUS_OUTPUT_ARGS[OGG_OPUS_OUTPUT_ARGS.length - 1]).toBe(
      'pipe:1',
    );
  });

  it('hands ffmpeg the recording as a file and returns what it writes', async () => {
    const ff = fakeFfmpeg();
    ff.on((c) => c.finish(0, OGG));
    const wav = Buffer.from('RIFF....WAVEfmt fake');

    const out = await transcodeToOggOpus(wav, {
      spawn: ff.spawn,
      ffmpegPath: '/usr/bin/ffmpeg',
    });

    expect(out.equals(OGG)).toBe(true);
    expect(ff.calls[0].cmd).toBe('/usr/bin/ffmpeg');
    // A file, not stdin: an MP4 from Safari keeps its index at the end and
    // cannot be read from a pipe.
    expect(ff.calls[0].inputBytes?.equals(wav)).toBe(true);
    expect(ff.calls[0].args).toEqual(
      expect.arrayContaining(OGG_OPUS_OUTPUT_ARGS),
    );
  });

  it('removes the temporary input file afterwards', async () => {
    const ff = fakeFfmpeg();
    ff.on((c) => c.finish(0, OGG));
    await transcodeToOggOpus(Buffer.from('x'), { spawn: ff.spawn });
    const inputPath = ff.calls[0].args[ff.calls[0].args.indexOf('-i') + 1];
    expect(existsSync(inputPath)).toBe(false);
  });

  it('fails with ffmpeg’s own reason when it exits non-zero', async () => {
    const ff = fakeFfmpeg();
    ff.on((c) =>
      c.finish(1, Buffer.alloc(0), 'Invalid data found when processing input'),
    );
    const err: unknown = await transcodeToOggOpus(Buffer.from('junk'), {
      spawn: ff.spawn,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecordingUnreadableError);
    expect((err as Error).message).toMatch(/Invalid data found/);
  });

  it('fails when ffmpeg exits cleanly but writes nothing', async () => {
    const ff = fakeFfmpeg();
    ff.on((c) => c.finish(0));
    await expect(
      transcodeToOggOpus(Buffer.from('x'), { spawn: ff.spawn }),
    ).rejects.toThrow(/no audio/i);
  });

  it('says ffmpeg is missing when it is not installed', async () => {
    const ff = fakeFfmpeg();
    ff.on((c) => {
      const err = Object.assign(new Error('spawn ffmpeg ENOENT'), {
        code: 'ENOENT',
      });
      c.emit('error', err);
    });
    await expect(
      transcodeToOggOpus(Buffer.from('x'), { spawn: ff.spawn }),
    ).rejects.toThrow(/ffmpeg is not installed/);
  });

  it('kills ffmpeg and fails when it runs past the time limit', async () => {
    const ff = fakeFfmpeg();
    let child: FakeChild | null = null;
    ff.on((c) => {
      child = c;
      c.kill.mockImplementation(() => {
        c.finish(255);
        return true;
      });
    });
    await expect(
      transcodeToOggOpus(Buffer.from('x'), { spawn: ff.spawn, timeoutMs: 20 }),
    ).rejects.toThrow(/took too long/);
    expect(child!.kill).toHaveBeenCalled();
  });

  it('refuses an empty recording without starting ffmpeg', async () => {
    const ff = fakeFfmpeg();
    await expect(
      transcodeToOggOpus(Buffer.alloc(0), { spawn: ff.spawn }),
    ).rejects.toThrow(/empty/i);
    expect(ff.spawn).not.toHaveBeenCalled();
  });
});
