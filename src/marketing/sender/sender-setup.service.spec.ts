/* eslint-disable @typescript-eslint/require-await -- test doubles are loosely typed */
import {
  MARKETING_FIELDS,
  MARKETING_GROUP_TITLE,
} from '../sync/marketing-payload';
import { SenderSetupService } from './sender-setup.service';
import type { SenderClient } from './sender.client';

function fakeClient(
  existingFields: { title: string; name: string }[],
  groups: { id: string; title: string }[],
) {
  const client = {
    listFields: jest.fn(async (page: number) => ({
      items:
        page === 1
          ? existingFields.map((f) => ({ id: 'x', type: 'text', ...f }))
          : [],
      lastPage: 1,
    })),
    createField: jest.fn(async (title: string, type: string) => ({
      id: 'new',
      title,
      name: `{{${title}}}`,
      type,
    })),
    listGroups: jest.fn(async () => ({ items: groups, lastPage: 1 })),
    createGroup: jest.fn(async (title: string) => ({ id: 'grp-new', title })),
  };
  return client;
}

describe('SenderSetupService', () => {
  it('creates only the missing fields and the group, matched by title', async () => {
    const client = fakeClient(
      [
        { title: 'Email', name: '{{email}}' },
        { title: 'PLAN', name: '{{plan}}' },
      ],
      [{ id: 'g-test', title: 'Test group (support@schedura.ai)' }],
    );
    const svc = new SenderSetupService(client as unknown as SenderClient);
    const setup = await svc.ensure();

    const created = client.createField.mock.calls.map((c) => c[0]);
    expect(created).not.toContain('plan');
    expect(created).toHaveLength(MARKETING_FIELDS.length - 1);
    expect(client.createField).toHaveBeenCalledWith(
      'workspace_count',
      'number',
    );
    expect(client.createField).toHaveBeenCalledWith('signup_date', 'datetime');
    expect(client.createGroup).toHaveBeenCalledWith(MARKETING_GROUP_TITLE);
    expect(setup.groupId).toBe('grp-new');
    expect(setup.fieldNames.plan).toBe('{{plan}}');
    expect(setup.fieldNames.last_login_date).toBe('{{last_login_date}}');
  });

  it('reuses an existing group and caches the result', async () => {
    const client = fakeClient(
      MARKETING_FIELDS.map((f) => ({ title: f.title, name: `{{${f.title}}}` })),
      [{ id: 'g1', title: 'schedura users' }],
    );
    const svc = new SenderSetupService(client as unknown as SenderClient);
    const [a, b] = await Promise.all([svc.ensure(), svc.ensure()]);
    await svc.ensure();
    expect(a).toBe(b);
    expect(a.groupId).toBe('g1');
    expect(client.createField).not.toHaveBeenCalled();
    expect(client.createGroup).not.toHaveBeenCalled();
    expect(client.listFields).toHaveBeenCalledTimes(1);
  });

  it('a failed bootstrap is not cached', async () => {
    const client = fakeClient([], []);
    client.listGroups.mockRejectedValueOnce(new Error('down'));
    const svc = new SenderSetupService(client as unknown as SenderClient);
    await expect(svc.ensure()).rejects.toThrow('down');
    await expect(svc.ensure()).resolves.toMatchObject({ groupId: 'grp-new' });
  });
});
