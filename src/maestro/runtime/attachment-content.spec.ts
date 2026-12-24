import { ClaudeAgentSdkRuntime } from './claude-agent-sdk.runtime';
import { MessagesApiRuntime } from './messages-api.runtime';
import { attachmentNote, nonVisualAttachmentLines } from './attachment-content';
import type { AgentRunInput, MaestroAttachment } from '../maestro.types';

/**
 * Both runtimes send ONLY image/pdf attachments as content blocks. A video,
 * an audio file or any other file must never be fetched (it can be 16 MB)
 * nor sent as an image block (a 400 from the API): it is named to the model
 * with its URL instead.
 */

const att = (
  kind: MaestroAttachment['kind'],
  name: string,
  mediaType: string,
): MaestroAttachment => ({
  kind,
  name,
  mediaType,
  url: `https://r2.test/${name}`,
  size: 10,
});

const ALL: MaestroAttachment[] = [
  att('image', 'a.jpg', 'image/jpeg'),
  att('pdf', 'b.pdf', 'application/pdf'),
  att('video', 'clip.mp4', 'video/mp4'),
  att('audio', 'song.mp3', 'audio/mpeg'),
  att('file', 'plan.docx', 'application/vnd.openxmlformats'),
];

const input = (attachments: MaestroAttachment[]): AgentRunInput =>
  ({
    ctx: { userId: 'u', workspaceId: 'w' },
    systemPrompt: 'x',
    history: [],
    userMessage: 'look',
    attachments,
    tools: [],
    model: 'm',
  }) as AgentRunInput;

type Block = { type: string; text?: string; source?: { media_type?: string } };

interface Fetching {
  fetchBase64: jest.Mock;
}

async function sdkBlocks(atts: MaestroAttachment[]) {
  const rt = new ClaudeAgentSdkRuntime();
  const fetchBase64 = jest.fn().mockResolvedValue('QUJD');
  (rt as unknown as Fetching).fetchBase64 = fetchBase64;
  const gen = (await (
    rt as unknown as {
      buildMultimodalPrompt(i: AgentRunInput): Promise<AsyncIterable<unknown>>;
    }
  ).buildMultimodalPrompt(input(atts))) as AsyncIterable<{
    message: { content: Block[] };
  }>;
  const blocks: Block[] = [];
  for await (const m of gen) blocks.push(...m.message.content);
  return { blocks, fetchBase64 };
}

async function apiBlocks(atts: MaestroAttachment[]) {
  const rt = new MessagesApiRuntime();
  const fetchBase64 = jest.fn().mockResolvedValue('QUJD');
  (rt as unknown as Fetching).fetchBase64 = fetchBase64;
  const messages = await (
    rt as unknown as {
      buildMessages(i: AgentRunInput): Promise<Array<{ content: Block[] }>>;
    }
  ).buildMessages(input(atts));
  return { blocks: messages.at(-1)!.content, fetchBase64 };
}

describe.each([
  ['ClaudeAgentSdkRuntime', sdkBlocks],
  ['MessagesApiRuntime', apiBlocks],
])('%s attachment blocks', (_name, build) => {
  it('sends only the image and the PDF as content blocks', async () => {
    const { blocks, fetchBase64 } = await build(ALL);
    const media = blocks.filter((b) => b.type !== 'text');
    expect(media.map((b) => [b.type, b.source?.media_type])).toEqual([
      ['image', 'image/jpeg'],
      ['document', 'application/pdf'],
    ]);
    // The other three are never downloaded.
    expect(fetchBase64.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'https://r2.test/a.jpg',
      'https://r2.test/b.pdf',
    ]);
  });

  it('names each file the model cannot open, with its URL', async () => {
    const { blocks } = await build(ALL);
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain(
      '[Attached video "clip.mp4" — saved at https://r2.test/clip.mp4; you can\'t watch it, but you can import it to the Library or use it in a post]',
    );
    expect(text).toContain('[Attached audio file "song.mp3"');
    expect(text).toContain('[Attached file "plan.docx"');
    expect(text).not.toContain('[Attached file "a.jpg"');
  });

  it('a video alone is text only: no block, no fetch', async () => {
    const { blocks, fetchBase64 } = await build([ALL[2]]);
    expect(blocks.every((b) => b.type === 'text')).toBe(true);
    expect(fetchBase64).not.toHaveBeenCalled();
  });
});

describe('attachmentNote', () => {
  it('is unchanged for a web turn (images/PDFs only)', () => {
    expect(attachmentNote([ALL[0]])).toBe(
      '[Attached files — for TOOL USE ONLY; never paste these URLs in your reply. If asked to send/post an attached file, pass its URL to the relevant tool:\n1. a.jpg (image) — https://r2.test/a.jpg]',
    );
    expect(nonVisualAttachmentLines([ALL[0], ALL[1]])).toEqual([]);
  });

  it('is null with no attachments', () => {
    expect(attachmentNote([])).toBeNull();
  });
});
