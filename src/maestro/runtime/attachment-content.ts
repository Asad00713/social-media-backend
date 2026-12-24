import type { MaestroAttachment } from '../maestro.types';

/**
 * Which attachments a runtime turns into content blocks, and the text lines it
 * adds for them -- shared by both runtimes so they can never disagree.
 *
 * Only `image` and `pdf` are content blocks. A video, an audio file or any
 * other file (`video` / `audio` / `file`, from the WhatsApp agent bridge) is
 * NEVER fetched or base64'd: Claude cannot watch or play it, an image block
 * holding a video is a 400 from the API, and fetching a 16 MB clip to throw it
 * away would only slow the turn. The model is told the file exists and where
 * it is instead, so it can import it or put it in a post by URL.
 */

/** True for the kinds the model reads directly (image/document blocks). */
export function isContentBlockAttachment(att: MaestroAttachment): boolean {
  return att.kind === 'image' || att.kind === 'pdf';
}

const NON_VISUAL_NOUN: Record<string, string> = {
  video: 'video',
  audio: 'audio file',
  file: 'file',
};

const NON_VISUAL_VERB: Record<string, string> = {
  video: 'watch it',
  audio: 'listen to it',
  file: 'open it',
};

/**
 * One line per attachment the model cannot read, e.g.
 * `[Attached video "clip.mp4" — saved at <url>; you can't watch it, but you
 * can import it to the Library or use it in a post]`. Empty when every
 * attachment is an image or a PDF.
 */
export function nonVisualAttachmentLines(atts: MaestroAttachment[]): string[] {
  return atts
    .filter((a) => !isContentBlockAttachment(a))
    .map((a) => {
      const noun = NON_VISUAL_NOUN[a.kind] ?? 'file';
      const verb = NON_VISUAL_VERB[a.kind] ?? 'open it';
      return `[Attached ${noun} "${a.name}" — saved at ${a.url}; you can't ${verb}, but you can import it to the Library or use it in a post]`;
    });
}

/**
 * The tool-use note listing every attachment's URL (all kinds), followed by
 * the lines for the ones the model cannot read. Null when there are none.
 */
export function attachmentNote(atts: MaestroAttachment[]): string | null {
  if (atts.length === 0) return null;
  const list = atts
    .map((a, i) => `${i + 1}. ${a.name} (${a.kind}) — ${a.url}`)
    .join('\n');
  const note = `[Attached files — for TOOL USE ONLY; never paste these URLs in your reply. If asked to send/post an attached file, pass its URL to the relevant tool:\n${list}]`;
  const extra = nonVisualAttachmentLines(atts);
  return extra.length ? `${note}\n${extra.join('\n')}` : note;
}
