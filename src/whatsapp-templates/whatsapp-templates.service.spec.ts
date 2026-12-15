// The reconcile and throttle tests moved with the code to
// lib/template-reconcile.spec.ts (per-WABA sync, Task 10). What stays here is
// the re-export the webhook path imports from this service, and the delete.
import { HttpException } from '@nestjs/common';
import type { WhatsAppService } from '../channels/services/whatsapp.service';
import type { TemplateDraftsService } from './template-drafts.service';
import type { TemplateReadService } from './template-read.service';
import type { WabaResolver } from './waba-resolver.service';
import { templateError } from './whatsapp-template-errors';
import {
  WhatsAppTemplatesService,
  resolveRejectionReason,
} from './whatsapp-templates.service';

describe('resolveRejectionReason', () => {
  it('leaves an absent reason untouched (does not write the column)', () => {
    expect(resolveRejectionReason(undefined)).toBeUndefined();
  });

  it('persists an explicit null as null, not as "no change"', () => {
    expect(resolveRejectionReason(null)).toBeNull();
  });

  it('normalizes the NONE sentinel to null', () => {
    expect(resolveRejectionReason('NONE')).toBeNull();
  });

  it('passes a real reason through unchanged', () => {
    expect(resolveRejectionReason('INCORRECT_CATEGORY')).toBe(
      'INCORRECT_CATEGORY',
    );
  });
});

// ------------------------------------------------------------ deleteTemplate

// The Graph client is a mock here; both fetches are counted so a real call
// would fail the spec.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const mockFetchCalls = { n: 0 };
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = (() => {
    mockFetchCalls.n++;
    return Promise.reject(new Error('fetch is stubbed in this spec'));
  }) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

describe('WhatsAppTemplatesService.deleteTemplate', () => {
  const WS = '11111111-1111-4111-8111-111111111111';
  const ID = '22222222-2222-4222-8222-222222222222';

  function build(row: Record<string, unknown> | null) {
    const order: string[] = [];
    const db = {
      delete: jest.fn(() => ({
        where: jest.fn(() => {
          order.push('local');
          return Promise.resolve();
        }),
      })),
    };
    const whatsapp = {
      deleteMessageTemplate: jest.fn(() => {
        order.push('meta');
        return Promise.resolve();
      }),
    };
    const wabas = {
      resolveActing: jest.fn().mockResolvedValue({
        channelId: 7,
        accessToken: 'acting-token',
        phoneNumberIds: ['p1'],
      }),
    };
    const reads = {
      findRowInWorkspace: jest.fn(() =>
        row
          ? Promise.resolve(row)
          : Promise.reject(templateError('TEMPLATE_NOT_FOUND')),
      ),
    };
    const drafts = {
      deleteDraft: jest.fn(() => {
        order.push('draft');
        return Promise.resolve();
      }),
    };
    const service = new WhatsAppTemplatesService(
      db as never,
      whatsapp as unknown as WhatsAppService,
      wabas as unknown as WabaResolver,
      reads as unknown as TemplateReadService,
      drafts as unknown as TemplateDraftsService,
    );
    return { service, db, whatsapp, wabas, drafts, order };
  }

  const metaRow = (status: string) => ({
    id: ID,
    workspaceId: WS,
    wabaId: 'waba-1',
    name: 'weekend_box',
    language: 'en_US',
    metaTemplateId: 'hsm-9',
    status,
  });

  async function errorOf(p: Promise<unknown>): Promise<HttpException> {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    return err as HttpException;
  }

  afterEach(() => {
    expect(mockFetchCalls.n).toBe(0);
    expect(mockUndiciCalls.n).toBe(0);
  });

  it('DELETE a draft deletes locally without calling Meta', async () => {
    const { service, whatsapp, wabas, drafts } = build({
      ...metaRow('DRAFT'),
      metaTemplateId: null,
    });
    await service.deleteTemplate(WS, ID, 'language');
    expect(drafts.deleteDraft).toHaveBeenCalledWith(WS, ID);
    expect(whatsapp.deleteMessageTemplate).not.toHaveBeenCalled();
    expect(wabas.resolveActing).not.toHaveBeenCalled();
  });

  it('DELETE a SUBMITTING row is 409 NOT_A_DRAFT', async () => {
    const { service, whatsapp, db, drafts } = build({
      ...metaRow('SUBMITTING'),
      metaTemplateId: null,
    });
    const err = await errorOf(service.deleteTemplate(WS, ID, 'language'));
    expect(err.getStatus()).toBe(409);
    expect((err.getResponse() as { code: string }).code).toBe('NOT_A_DRAFT');
    expect(whatsapp.deleteMessageTemplate).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(drafts.deleteDraft).not.toHaveBeenCalled();
  });

  it('DELETE an approved row deletes at Meta first, then locally', async () => {
    const { service, whatsapp, wabas, order } = build(metaRow('APPROVED'));
    await service.deleteTemplate(WS, ID, 'language');
    expect(wabas.resolveActing).toHaveBeenCalledWith(WS, 'waba-1');
    expect(whatsapp.deleteMessageTemplate).toHaveBeenCalledWith(
      'acting-token',
      'waba-1',
      'weekend_box',
      'hsm-9',
    );
    expect(order).toEqual(['meta', 'local']);
  });

  it('a Meta failure leaves the local row in place', async () => {
    const { service, whatsapp, db } = build(metaRow('APPROVED'));
    whatsapp.deleteMessageTemplate.mockImplementation(() =>
      Promise.reject(new Error('meta said no')),
    );
    await expect(service.deleteTemplate(WS, ID, 'language')).rejects.toThrow(
      'meta said no',
    );
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('a missing or foreign row is 404 TEMPLATE_NOT_FOUND', async () => {
    const { service, whatsapp } = build(null);
    const err = await errorOf(service.deleteTemplate(WS, ID, 'language'));
    expect(err.getStatus()).toBe(404);
    expect((err.getResponse() as { code: string }).code).toBe(
      'TEMPLATE_NOT_FOUND',
    );
    expect(whatsapp.deleteMessageTemplate).not.toHaveBeenCalled();
  });
});
