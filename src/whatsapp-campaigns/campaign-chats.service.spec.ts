import { Logger } from '@nestjs/common';
import { CampaignChatsService } from './campaign-chats.service';

jest.mock('../whatsapp-templates/lib/template-send', () => ({
  renderTemplateMessage: () => ({ text: 'Hi', meta: {} }),
}));
jest.mock('./lib/value-rules', () => ({ resolveValues: () => ({}) }));

const person = {
  recipientId: 'r1',
  messageId: 'wamid.1',
  waId: '923001234567',
  phone: '+923001234567',
  name: 'Sana',
  email: null,
  sentAt: new Date('2026-12-25T10:00:00Z'),
};

/** Every step the write takes, in order. */
function world(chats: Map<string, string>, tie?: () => Promise<unknown>) {
  const steps: string[] = [];
  const db = {
    execute: jest.fn(() => {
      steps.push('tie');
      return tie ? tie() : Promise.resolve({ rows: [] });
    }),
    select: () => ({
      from: () => ({
        where: () => {
          steps.push('receipts');
          return Promise.resolve([]);
        },
      }),
    }),
  };
  const inbox = {
    record: jest.fn(() => {
      steps.push('record');
      return Promise.resolve(chats);
    }),
    announce: jest.fn((ws: string) => steps.push(`announce ${ws}`)),
    deliver: jest.fn(),
  };
  const service = new CampaignChatsService(
    db as never,
    inbox as never,
    {} as never,
  );
  const write = () =>
    service.write(
      {
        campaign: { id: 'k1', name: 'Offer', workspaceId: 'ws-1' },
        wa: { launchedByUserId: 'u1' },
      } as never,
      { id: 7, metadata: { phoneNumberId: '1' } } as never,
      { language: 'en' } as never,
      {} as never,
      [person],
    );
  return { steps, write };
}

describe('CampaignChatsService.write', () => {
  it('tells open Inboxes only once the chat carries its campaign and receipts', async () => {
    const { steps, write } = world(new Map([['wamid.1', 'thread-1']]));
    await write();
    expect(steps).toEqual(['record', 'tie', 'receipts', 'announce ws-1']);
  });

  it('stays quiet when no chat was written', async () => {
    const { steps, write } = world(new Map());
    await write();
    expect(steps).toEqual(['record']);
  });

  it('leaves a half-written chat to the sweep, and never throws', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { steps, write } = world(new Map([['wamid.1', 'thread-1']]), () =>
      Promise.reject(new Error('down')),
    );
    await expect(write()).resolves.toBeUndefined();
    expect(steps).toEqual(['record', 'tie']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
