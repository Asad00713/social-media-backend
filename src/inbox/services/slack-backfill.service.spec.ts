import { SlackBackfillService } from './slack-backfill.service';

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

function setup(buffer: Buffer, file: object) {
  dbResults.length = 0;
  dbResults.push([{ id: 7, workspaceId: 'ws' }]);
  const inbox = { upsertDm: jest.fn(() => Promise.resolve({ id: 'row' })) };
  const channelService = { getAccessToken: () => Promise.resolve('tok') };
  const slack = {
    getChannelHistory: () =>
      Promise.resolve([
        {
          type: 'message',
          user: 'U1',
          ts: '1766300000.000100',
          text: '',
          files: [{ id: 'F1', url_private: 'https://files.slack/F1', ...file }],
        },
      ]),
    getUserInfo: () => Promise.resolve(null),
    resolveSlackMentions: (_t: string, text: string) => Promise.resolve(text),
    downloadFile: () =>
      Promise.resolve({ buffer, contentType: 'application/octet-stream' }),
  };
  const r2 = {
    uploadBuffer: () => Promise.resolve({ publicUrl: 'https://r2.example/f' }),
  };
  const svc = new SlackBackfillService(
    inbox as never,
    channelService as never,
    slack as never,
    r2 as never,
  );
  return { svc, inbox };
}

const attachmentsOf = (inbox: { upsertDm: jest.Mock }) =>
  (inbox.upsertDm.mock.calls[0] as [{ attachments?: unknown[] }])[0]
    .attachments;

describe('SlackBackfillService attachments', () => {
  it('a backfilled file keeps its name and the size we stored', async () => {
    const { svc, inbox } = setup(Buffer.alloc(2048), {
      name: 'menu.pdf',
      mimetype: 'application/pdf',
      size: 999_999,
    });
    await svc.backfillConversation('ws', 7, 'D1');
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

  it('a backfilled file with no name keeps name null', async () => {
    const { svc, inbox } = setup(Buffer.alloc(512), { mimetype: 'image/png' });
    await svc.backfillConversation('ws', 7, 'D1');
    expect(attachmentsOf(inbox)).toEqual([
      expect.objectContaining({ kind: 'image', name: null, size: 512 }),
    ]);
  });
});
