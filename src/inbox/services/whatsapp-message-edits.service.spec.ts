import { WhatsAppMessageEditsService } from './whatsapp-message-edits.service';
import { splitWhatsAppChanges } from '../../channels/services/whatsapp-coexistence-webhook.util';

// Pure mocks: no database, no network. Both fetches are stubbed so a stray
// call fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const REAL_FETCH = global.fetch;
let fetchSpy: jest.Mock;
beforeEach(() => {
  mockUndiciCalls.n = 0;
  fetchSpy = jest.fn().mockRejectedValue(new Error('fetch is stubbed'));
  global.fetch = fetchSpy as never;
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mockUndiciCalls.n).toBe(0);
  global.fetch = REAL_FETCH;
});

const PNID = '106540352242922';
const channel = { id: 7, workspaceId: 'ws' };

const delivery = (field: string, listKey: string, msgs: unknown[]) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA',
      changes: [
        {
          field,
          value: {
            metadata: { phone_number_id: PNID },
            [listKey]: msgs,
          },
        },
      ],
    },
  ],
});

const changeOf = (field: string, listKey: string, msgs: unknown[]) =>
  splitWhatsAppChanges(delivery(field, listKey, msgs))[0];

function make(found: unknown = channel) {
  const inbox = {
    findChannelByPlatformAccount: jest.fn().mockResolvedValue(found),
    editDmByPlatformItemId: jest.fn().mockResolvedValue(true),
    softDeleteDmByPlatformItemId: jest.fn().mockResolvedValue(true),
    upsertDm: jest.fn(),
  };
  return { inbox, svc: new WhatsAppMessageEditsService(inbox as any) };
}

const edit = (text?: string) => ({
  from: '16505551234',
  id: 'wamid.EDIT',
  timestamp: '1700255121',
  type: 'edit',
  edit: {
    original_message_id: 'wamid.ORIG',
    message: text === undefined ? { type: 'image' } : { text: { body: text } },
  },
});
const revoke = {
  from: '16505551234',
  id: 'wamid.REV',
  timestamp: '1700255122',
  type: 'revoke',
  revoke: { original_message_id: 'wamid.ORIG' },
};

describe('WhatsAppMessageEditsService.apply', () => {
  it('a messages-field edit changes the stored text', async () => {
    const d = make();
    await d.svc.apply(changeOf('messages', 'messages', [edit('new')]));
    expect(d.inbox.findChannelByPlatformAccount).toHaveBeenCalledWith(
      'whatsapp',
      PNID,
    );
    expect(d.inbox.editDmByPlatformItemId).toHaveBeenCalledWith({
      workspaceId: 'ws',
      channelId: 7,
      platformItemId: 'wamid.ORIG',
      text: 'new',
      editedAt: new Date(1700255121 * 1000),
    });
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('an echo-field edit changes the stored text too', async () => {
    const d = make();
    await d.svc.apply(
      changeOf('smb_message_echoes', 'message_echoes', [edit('fixed')]),
    );
    expect(d.inbox.editDmByPlatformItemId).toHaveBeenCalledWith(
      expect.objectContaining({ platformItemId: 'wamid.ORIG', text: 'fixed' }),
    );
  });

  it('an edit with no text is skipped', async () => {
    const d = make();
    await d.svc.apply(changeOf('messages', 'messages', [edit()]));
    expect(d.inbox.editDmByPlatformItemId).not.toHaveBeenCalled();
  });

  it('a revoke soft-deletes the original message and creates nothing', async () => {
    const d = make();
    await d.svc.apply(
      changeOf('smb_message_echoes', 'message_echoes', [revoke]),
    );
    expect(d.inbox.softDeleteDmByPlatformItemId).toHaveBeenCalledWith({
      workspaceId: 'ws',
      channelId: 7,
      platformItemId: 'wamid.ORIG',
    });
    expect(d.inbox.editDmByPlatformItemId).not.toHaveBeenCalled();
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('a customer revoke on the messages field soft-deletes as well', async () => {
    const d = make();
    await d.svc.apply(changeOf('messages', 'messages', [revoke]));
    expect(d.inbox.softDeleteDmByPlatformItemId).toHaveBeenCalledTimes(1);
  });

  it('an unknown phone_number_id does nothing', async () => {
    const d = make(undefined);
    await d.svc.apply(changeOf('messages', 'messages', [edit('new'), revoke]));
    expect(d.inbox.editDmByPlatformItemId).not.toHaveBeenCalled();
    expect(d.inbox.softDeleteDmByPlatformItemId).not.toHaveBeenCalled();
  });

  it('a change with plain messages only looks nothing up', async () => {
    const d = make();
    await d.svc.apply(
      changeOf('messages', 'messages', [
        { from: '1', id: 'wamid.X', type: 'text', text: { body: 'hi' } },
      ]),
    );
    expect(d.inbox.findChannelByPlatformAccount).not.toHaveBeenCalled();
    expect(d.inbox.editDmByPlatformItemId).not.toHaveBeenCalled();
  });
});
