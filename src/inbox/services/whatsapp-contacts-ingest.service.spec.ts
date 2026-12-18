import type { ParsedContact } from '../../channels/services/whatsapp-coexistence-webhook.util';
import { WhatsAppContactsIngestService } from './whatsapp-contacts-ingest.service';

// InboxService and the repository are mocks: no database, no network.
// Nothing here can reach HTTP, so no fetch stub is needed.

const channel = { id: 7, workspaceId: 'ws' };
const PNID = '106';
const BSUID = 'US.13491208655302741918';

const stateSync = (
  items: Array<Record<string, unknown>>,
  phoneNumberId: string = PNID,
) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA',
      changes: [
        {
          field: 'smb_app_state_sync',
          value: {
            messaging_product: 'whatsapp',
            metadata: {
              display_phone_number: '15550783881',
              phone_number_id: phoneNumberId,
            },
            state_sync: items,
          },
        },
      ],
    },
  ],
});

const contactItem = (
  action: 'add' | 'remove',
  contact: Record<string, unknown>,
  timestamp = '1738346006',
) => ({ type: 'contact', action, contact, metadata: { timestamp } });

const PABLO = {
  full_name: 'Pablo Morales',
  first_name: 'Pablo',
  phone_number: '16505551234',
  user_id: BSUID,
};

function makeDeps() {
  const inbox = {
    findChannelByPlatformAccount: jest.fn().mockResolvedValue(channel),
    renameDmParticipant: jest.fn().mockResolvedValue(1),
  };
  // By default every parsed contact is applied, as a fresh one would be.
  const contacts = {
    upsertMany: jest
      .fn()
      .mockImplementation(async (_id: number, list: ParsedContact[]) => list),
  };
  const service = new WhatsAppContactsIngestService(
    inbox as never,
    contacts as never,
  );
  return { inbox, contacts, service };
}

describe('WhatsAppContactsIngestService.ingest', () => {
  it('saves an added contact and renames its phone and BSUID conversations', async () => {
    const d = makeDeps();
    await d.service.ingest(stateSync([contactItem('add', PABLO)]));

    expect(d.inbox.findChannelByPlatformAccount).toHaveBeenCalledWith(
      'whatsapp',
      PNID,
    );
    expect(d.contacts.upsertMany).toHaveBeenCalledWith(7, [
      expect.objectContaining({
        action: 'add',
        contactKey: '16505551234',
        fullName: 'Pablo Morales',
      }),
    ]);
    expect(d.inbox.renameDmParticipant).toHaveBeenCalledTimes(1);
    expect(d.inbox.renameDmParticipant).toHaveBeenCalledWith({
      workspaceId: 'ws',
      channelId: 7,
      conversationIds: [`${PNID}:16505551234`, `${PNID}:${BSUID}`],
      name: 'Pablo Morales',
    });
  });

  it('renames only the conversation that exists for a phone-less contact', async () => {
    const d = makeDeps();
    await d.service.ingest(
      stateSync([contactItem('add', { user_id: 'US.5', full_name: 'Ana' })]),
    );
    expect(d.inbox.renameDmParticipant).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationIds: [`${PNID}:US.5`],
        name: 'Ana',
      }),
    );
  });

  it('a number Meta names that we do not own saves and renames nothing', async () => {
    const d = makeDeps();
    d.inbox.findChannelByPlatformAccount.mockResolvedValue(undefined);
    await d.service.ingest(stateSync([contactItem('add', PABLO)], '999'));
    expect(d.contacts.upsertMany).not.toHaveBeenCalled();
    expect(d.inbox.renameDmParticipant).not.toHaveBeenCalled();
  });

  it('an event the store did not apply (an older one) renames nothing', async () => {
    const d = makeDeps();
    d.contacts.upsertMany.mockResolvedValue([]);
    await d.service.ingest(stateSync([contactItem('add', PABLO)]));
    expect(d.contacts.upsertMany).toHaveBeenCalledTimes(1);
    expect(d.inbox.renameDmParticipant).not.toHaveBeenCalled();
  });

  it('a remove is saved but renames nothing', async () => {
    const d = makeDeps();
    await d.service.ingest(
      stateSync([contactItem('remove', { phone_number: '16505551234' })]),
    );
    expect(d.contacts.upsertMany).toHaveBeenCalledWith(7, [
      expect.objectContaining({ action: 'remove', fullName: null }),
    ]);
    expect(d.inbox.renameDmParticipant).not.toHaveBeenCalled();
  });

  it('an add with no name is saved but renames nothing', async () => {
    const d = makeDeps();
    await d.service.ingest(
      stateSync([contactItem('add', { phone_number: '16505551234' })]),
    );
    expect(d.contacts.upsertMany).toHaveBeenCalledTimes(1);
    expect(d.inbox.renameDmParticipant).not.toHaveBeenCalled();
  });

  it('renames only the contacts the store applied', async () => {
    const d = makeDeps();
    d.contacts.upsertMany.mockImplementation(
      async (_id: number, list: ParsedContact[]) =>
        list.filter((c) => c.contactKey === '16505551234'),
    );
    await d.service.ingest(
      stateSync([
        contactItem('add', PABLO),
        contactItem('add', { phone_number: '4915112345678', full_name: 'Old' }),
      ]),
    );
    expect(d.inbox.renameDmParticipant).toHaveBeenCalledTimes(1);
    expect(d.inbox.renameDmParticipant).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Pablo Morales' }),
    );
  });

  it('a delivery with no contacts touches nothing', async () => {
    const d = makeDeps();
    await d.service.ingest(stateSync([]));
    await d.service.ingest({ object: 'page', entry: [] });
    expect(d.contacts.upsertMany).not.toHaveBeenCalled();
    expect(d.inbox.renameDmParticipant).not.toHaveBeenCalled();
  });
});
