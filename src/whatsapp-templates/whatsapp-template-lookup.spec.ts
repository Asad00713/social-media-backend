import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { findMetaTemplateByName } from './whatsapp-template-lookup';

function fakeDb(row: unknown) {
  const findFirst = jest.fn(() => Promise.resolve(row));
  const db = {
    query: { whatsappMessageTemplates: { findFirst } },
  } as unknown as DbType;
  return { db, findFirst };
}

const render = (where: SQL) => new PgDialect().sqlToQuery(where);

describe('findMetaTemplateByName', () => {
  it('filters by workspace, WABA, name, language and a real Meta id, never by channel', async () => {
    const { db, findFirst } = fakeDb({ id: 't1' });
    const found = await findMetaTemplateByName(
      { workspaceId: 'ws-1', wabaId: 'waba-1', name: 'tpl', language: 'en_US' },
      db,
    );
    expect(found).toEqual({ id: 't1' });
    const q = render(
      (findFirst.mock.calls[0] as unknown as [{ where: SQL }])[0].where,
    );
    expect(q.params).toEqual(['ws-1', 'waba-1', 'tpl', 'en_US']);
    expect(q.sql).toMatch(/"waba_id" = \$2/);
    expect(q.sql).toMatch(/"meta_template_id" is not null/);
    expect(q.sql).not.toMatch(/"channel_id"/);
  });

  it('stores and compares the language in en_US form, so en-US from the inbox still matches', async () => {
    const { db, findFirst } = fakeDb(undefined);
    await findMetaTemplateByName(
      { workspaceId: 'ws-1', wabaId: 'waba-1', name: 'tpl', language: 'pt-BR' },
      db,
    );
    const q = render(
      (findFirst.mock.calls[0] as unknown as [{ where: SQL }])[0].where,
    );
    expect(q.params).toContain('pt_BR');
    expect(q.params).not.toContain('pt-BR');
  });
});
