import { SlackIngestProcessor } from './slack-ingest.processor';

// Slack and R2 are mocks and the db hands out canned rows, so nothing here
// reaches the network or a database.

/** Results the mocked db hands out, one array per awaited query, in order. */
const dbResults: unknown[][] = [];

jest.mock('../../drizzle/db', () => {
  const chain = (): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) =>
              res(dbResults.shift() ?? []);
          }
          return () => chain();
        },
      },
    );
  return { db: { select: jest.fn(() => chain()) } };
});

function setup(buffer: Buffer) {
  dbResults.length = 0;
  dbResults.push([{ id: 7, workspaceId: 'ws' }]);
  const inbox = { upsertDm: jest.fn(() => Promise.resolve(null)) };
  const channelService = { getAccessToken: () => Promise.resolve('tok') };
  const slack = {
    getUserInfo: () => Promise.resolve(null),
    resolveSlackMentions: (_t: string, text: string) => Promise.resolve(text),
    downloadFile: jest.fn(() =>
      Promise.resolve({ buffer, contentType: 'application/octet-stream' }),
    ),
  };
  const r2 = {
    uploadBuffer: jest.fn(() =>
      Promise.resolve({ publicUrl: 'https://r2.example/f' }),
    ),
  };
  const proc = new SlackIngestProcessor(
    inbox as never,
    channelService as never,
    slack as never,
    r2 as never,
  );
  return { proc, inbox };
}

const run = (proc: SlackIngestProcessor, file: object) =>
  proc.process({
    data: {
      team_id: 'T1',
      event: {
        type: 'message',
        channel: 'D1',
        user: 'U1',
        ts: '1766300000.000100',
        text: '',
        files: [{ id: 'F1', url_private: 'https://files.slack/F1', ...file }],
      },
    },
  } as never);

const attachmentsOf = (inbox: { upsertDm: jest.Mock }) =>
  (inbox.upsertDm.mock.calls[0] as [{ attachments?: unknown[] }])[0]
    .attachments;

describe('SlackIngestProcessor attachments', () => {
  it('a file arrives with its name and the size we stored', async () => {
    const { proc, inbox } = setup(Buffer.alloc(2048));
    await run(proc, {
      name: 'menu.pdf',
      mimetype: 'application/pdf',
      // What Slack claims; the stored size must come from the bytes.
      size: 999_999,
    });
    expect(attachmentsOf(inbox)).toEqual([
      {
        kind: 'file',
        url: 'https://r2.example/f',
        contentType: 'application/pdf',
        name: 'menu.pdf',
        size: 2048,
      },
    ]);
  });

  it('a file with no name keeps name null', async () => {
    const { proc, inbox } = setup(Buffer.alloc(512));
    await run(proc, { mimetype: 'image/png' });
    expect(attachmentsOf(inbox)).toEqual([
      expect.objectContaining({ kind: 'image', name: null, size: 512 }),
    ]);
  });
});
