import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import {
  buildPreview,
  type SavedPlaceRef,
} from '../spec/whatsapp-template-preview';
import type { UserRef } from '../types/template-api.types';
import type { TemplateEvent } from './template-history';
import {
  groupKeyOf,
  groupRows,
  toGroupSummary,
  toLanguageDetail,
  toTemplateLanguage,
  type PresentCtx,
} from './template-presenter';

const NOW = new Date('2026-12-15T20:00:00Z');
const SARA = 'u-sara';
const SARA_REF: UserRef = { id: SARA, name: 'Sara Ahmed', avatarUrl: null };
const places = new Map<string, SavedPlaceRef>();

const ctx = (canManage = true): PresentCtx => ({
  viewer: { canManage },
  users: new Map([[SARA, SARA_REF]]),
  places,
  timeZone: 'America/New_York',
  now: NOW,
});

const BODY = [{ type: 'BODY' as const, text: 'Your box is ready.' }];

/** A full row of the mirror: an APPROVED Meta template by default. */
function row(
  over: Partial<WhatsAppMessageTemplate> = {},
): WhatsAppMessageTemplate {
  return {
    id: 'r1',
    workspaceId: 'ws-1',
    channelId: 4,
    wabaId: 'waba-1',
    metaTemplateId: '546151681022936',
    name: 'weekend_box',
    language: 'en_US',
    category: 'MARKETING',
    status: 'APPROVED',
    rejectionReason: null,
    components: BODY,
    lastSyncedAt: null,
    title: 'Weekend box',
    templateType: 'DEFAULT',
    subCategory: null,
    parameterFormat: 'POSITIONAL',
    spec: null,
    requestedCategory: 'MARKETING',
    previousCategory: null,
    categoryChangedAt: null,
    pendingCategory: null,
    pendingCategoryAt: null,
    qualityScore: 'GREEN',
    qualityUpdatedAt: null,
    rejectionInfo: null,
    pausedUntil: null,
    pauseReason: null,
    disabledAt: null,
    ttlSeconds: null,
    libraryTemplateName: null,
    origin: null,
    createdByUserId: SARA,
    submittedByUserId: SARA,
    lastEditedByUserId: null,
    lastSentByUserId: null,
    submittedAt: new Date('2026-12-01T14:32:00Z'),
    firstApprovedAt: new Date('2026-12-01T14:40:00Z'),
    lastEditedAt: null,
    lastSentAt: null,
    metaUpdatedAt: null,
    lastSubmitError: null,
    draftVersion: 0,
    createdAt: new Date('2026-11-30T15:00:00Z'),
    updatedAt: new Date('2026-12-01T14:40:00Z'),
    ...over,
  };
}

const draft = (over: Partial<WhatsAppMessageTemplate> = {}) =>
  row({
    status: 'DRAFT',
    metaTemplateId: null,
    qualityScore: null,
    submittedAt: null,
    firstApprovedAt: null,
    ...over,
  });

const NO_EXTRA = { events: [] as TemplateEvent[], editTimes: [] as Date[] };

describe('toTemplateLanguage', () => {
  it('reads an approved row: the code as label, ISO dates, users resolved, sendable', () => {
    const out = toTemplateLanguage(
      row({
        lastEditedAt: new Date('2026-12-12T21:02:00Z'),
        lastEditedByUserId: SARA,
        lastSentAt: new Date('2026-12-14T10:00:00Z'),
        lastSentByUserId: 'gone',
      }),
      ctx(),
    );
    expect(out).toEqual({
      id: 'r1',
      language: 'en_US',
      languageLabel: 'en_US',
      status: 'APPROVED',
      uiStatus: 'active',
      quality: 'high',
      metaTemplateId: '546151681022936',
      category: 'MARKETING',
      requestedCategory: 'MARKETING',
      rejection: null,
      pausedUntil: null,
      pauseReason: null,
      disabledAt: null,
      submittedAt: '2026-12-01T14:32:00.000Z',
      lastEditedAt: '2026-12-12T21:02:00.000Z',
      lastEditedBy: SARA_REF,
      lastSentAt: '2026-12-14T10:00:00.000Z',
      lastSentBy: null,
      canEdit: { ok: true },
      canDelete: { ok: true },
      canSend: true,
    });
  });

  it('GUEST cannot edit or delete', () => {
    const out = toTemplateLanguage(row(), ctx(false));
    expect(out.canEdit).toEqual({ ok: false, reason: 'NO_ACCESS' });
    expect(out.canDelete).toEqual({ ok: false, reason: 'NO_ACCESS' });
    // Reading is not managing: a GUEST still sees it as sendable.
    expect(out.canSend).toBe(true);
  });

  it('pending cannot be edited; OTHER type cannot be edited; disabled cannot be deleted', () => {
    for (const status of ['PENDING', 'IN_APPEAL', 'SUBMITTING'] as const) {
      expect(toTemplateLanguage(row({ status }), ctx()).canEdit).toEqual({
        ok: false,
        reason: 'IN_REVIEW',
      });
    }
    expect(
      toTemplateLanguage(row({ templateType: 'OTHER' }), ctx()).canEdit,
    ).toEqual({ ok: false, reason: 'OTHER_TYPE' });
    expect(
      toTemplateLanguage(row({ status: 'PENDING_DELETION' }), ctx()).canEdit,
    ).toEqual({ ok: false, reason: 'DELETING' });
    const disabled = toTemplateLanguage(row({ status: 'DISABLED' }), ctx());
    expect(disabled.canDelete).toEqual({ ok: false, reason: 'DISABLED' });
    expect(disabled.canEdit).toEqual({ ok: true });
    expect(disabled.canSend).toBe(false);
  });

  it('a row with no stored type and no spec reads as OTHER and cannot be edited', () => {
    const out = toLanguageDetail(
      row({ templateType: null, spec: null }),
      ctx(),
      { events: [], editTimes: [] },
    );
    expect(out.type).toBe('OTHER');
    expect(out.canEdit).toEqual({ ok: false, reason: 'OTHER_TYPE' });
  });

  it('quality is null for in-review rows', () => {
    expect(
      toTemplateLanguage(row({ status: 'PENDING' }), ctx()).quality,
    ).toBeNull();
    expect(toTemplateLanguage(draft(), ctx()).quality).toBeNull();
    expect(
      toTemplateLanguage(row({ status: 'SUBMITTING' }), ctx()).quality,
    ).toBeNull();
  });

  it('quality maps Meta’s value; UNKNOWN, null and anything unrecognised read as pending', () => {
    const q = (qualityScore: unknown) =>
      toTemplateLanguage(
        row({
          qualityScore: qualityScore as WhatsAppMessageTemplate['qualityScore'],
        }),
        ctx(),
      ).quality;
    expect(q('GREEN')).toBe('high');
    expect(q('YELLOW')).toBe('medium');
    expect(q('RED')).toBe('low');
    expect(q('UNKNOWN')).toBe('pending');
    expect(q(null)).toBe('pending');
    expect(() => q('PURPLE')).not.toThrow();
    expect(q('PURPLE')).toBe('pending');
  });

  it('rejection only when REJECTED, from rejection_info and the reason label', () => {
    const rejected = toTemplateLanguage(
      row({
        status: 'REJECTED',
        rejectionReason: 'INVALID_FORMAT',
        rejectionInfo: {
          reason: 'A variable is at the end of the body.',
          recommendation: 'Add words after it.',
        },
      }),
      ctx(),
    );
    expect(rejected.rejection).toEqual({
      reason: 'A variable is at the end of the body.',
      label: 'Formatting or variables are invalid',
      recommendation: 'Add words after it.',
    });
    expect(
      toTemplateLanguage(
        row({ status: 'REJECTED', rejectionReason: null }),
        ctx(),
      ).rejection,
    ).toEqual({ reason: null, label: null, recommendation: null });
    expect(
      toTemplateLanguage(row({ rejectionReason: 'INVALID_FORMAT' }), ctx())
        .rejection,
    ).toBeNull();
  });

  it('an unknown requested category is null; a draft has no Meta id', () => {
    expect(
      toTemplateLanguage(row({ requestedCategory: 'PROMO' }), ctx())
        .requestedCategory,
    ).toBeNull();
    expect(toTemplateLanguage(draft(), ctx()).metaTemplateId).toBeNull();
  });

  it('only APPROVED is sendable: REINSTATED and UNARCHIVED read active but are not', () => {
    expect(toTemplateLanguage(row({ status: 'APPROVED' }), ctx()).canSend).toBe(
      true,
    );
    expect(
      toTemplateLanguage(
        row({
          // Meta's casing is not ours to trust: read case-insensitively.
          status: 'approved' as string as WhatsAppMessageTemplate['status'],
        }),
        ctx(),
      ).canSend,
    ).toBe(true);
    for (const status of ['REINSTATED', 'UNARCHIVED'] as const) {
      const out = toTemplateLanguage(row({ status }), ctx());
      expect(out.uiStatus).toBe('active');
      expect(out.canSend).toBe(false);
    }
  });

  it('a paused row sends its pause fields as ISO', () => {
    const out = toTemplateLanguage(
      row({
        status: 'PAUSED',
        pauseReason: 'FIRST_PAUSE',
        pausedUntil: new Date('2026-12-15T21:20:00Z'),
      }),
      ctx(),
    );
    expect(out).toMatchObject({
      uiStatus: 'paused',
      pauseReason: 'FIRST_PAUSE',
      pausedUntil: '2026-12-15T21:20:00.000Z',
      canSend: false,
    });
  });
});

describe('toLanguageDetail', () => {
  it('drops the origin’s inboxItemId and keeps the submit error’s code, message and time', () => {
    const out = toLanguageDetail(
      draft({
        origin: {
          kind: 'inbox_reply',
          threadKey: 'dm:4:123',
          inboxItemId: 'item-9',
          contactName: 'Amy Flores',
        },
        lastSubmitError: {
          code: 'META_REJECTED_REQUEST',
          message: 'Meta didn’t accept this template: too long',
          metaCode: 100,
          metaSubcode: 2388040,
          at: '2026-12-15T19:00:00.000Z',
        },
        draftVersion: 7,
      }),
      ctx(),
      NO_EXTRA,
    );
    expect(out.origin).toEqual({
      kind: 'inbox_reply',
      threadKey: 'dm:4:123',
      contactName: 'Amy Flores',
    });
    expect(out.origin).not.toHaveProperty('inboxItemId');
    expect(out.lastSubmitError).toEqual({
      code: 'META_REJECTED_REQUEST',
      message: 'Meta didn’t accept this template: too long',
      at: '2026-12-15T19:00:00.000Z',
    });
    expect(out.draftVersion).toBe(7);
    expect(out.editQuota).toBeNull();
    expect(out.insights).toBeNull();
  });

  it('edit quota only when APPROVED', () => {
    const edited = [new Date('2026-12-15T17:00:00Z')];
    expect(
      toLanguageDetail(row(), ctx(), { events: [], editTimes: edited })
        .editQuota,
    ).toEqual({
      dayLeft: 0,
      monthLeft: 9,
      nextEditAt: '2026-12-16T17:00:00.000Z',
    });
    expect(
      toLanguageDetail(row({ status: 'PAUSED' }), ctx(), {
        events: [],
        editTimes: edited,
      }).editQuota,
    ).toBeNull();
  });

  it('components verbatim, spec null for OTHER, type and format from the row', () => {
    const components = [
      {
        type: 'BODY' as const,
        text: 'Hi {{1}}',
        example: { body_text: [['Amy']] },
      },
    ];
    const out = toLanguageDetail(
      row({ templateType: 'OTHER', spec: null, components, ttlSeconds: 600 }),
      ctx(),
      NO_EXTRA,
    );
    expect(out.components).toBe(components);
    expect(out).toMatchObject({
      spec: null,
      type: 'OTHER',
      parameterFormat: 'POSITIONAL',
      ttlSeconds: 600,
    });
  });

  it('history is rendered in the workspace time zone', () => {
    const out = toLanguageDetail(row(), ctx(), {
      events: [
        {
          type: 'submitted',
          fromStatus: null,
          toStatus: null,
          data: {},
          actorUserId: SARA,
          createdAt: new Date('2026-12-01T14:32:00Z'),
        },
      ],
      editTimes: [],
    });
    expect(out.history).toEqual([
      {
        type: 'submitted',
        label: 'Submitted',
        at: '2026-12-01T14:32:00.000Z',
        actor: SARA_REF,
        detail: 'Dec 1, 9:32 AM · Sara Ahmed',
        glyph: 'in_review',
      },
    ]);
  });
});

describe('groupRows', () => {
  it('two empty-name drafts are two groups; a draft named like a live group joins it', () => {
    const live = row({ id: 'a' });
    const sameName = draft({
      id: 'b',
      language: 'ar',
      createdAt: new Date('2026-12-10T10:00:00Z'),
    });
    const blank1 = draft({ id: 'c', name: '' });
    const blank2 = draft({ id: 'd', name: '' });
    const groups = groupRows([live, blank1, sameName, blank2]);
    expect(groups.map((g) => g.map((r) => r.id))).toEqual([
      ['a', 'b'],
      ['c'],
      ['d'],
    ]);
    expect(groupKeyOf(blank1)).toBe('waba-1:~c');
    expect(groupKeyOf(live)).toBe('waba-1:weekend_box');
  });

  it('the same name in another WABA is another group', () => {
    const groups = groupRows([
      row({ id: 'a' }),
      row({ id: 'b', wabaId: 'waba-2' }),
    ]);
    expect(groups).toHaveLength(2);
  });

  it('drops DELETED and PENDING_DELETION rows', () => {
    const groups = groupRows([
      row({ id: 'a' }),
      row({ id: 'b', language: 'ar', status: 'DELETED' }),
      row({ id: 'c', name: 'gone', status: 'PENDING_DELETION' }),
    ]);
    expect(groups.map((g) => g.map((r) => r.id))).toEqual([['a']]);
  });

  it('primary is the earliest created language (tie: id)', () => {
    const later = row({ id: 'a', createdAt: new Date('2026-12-05T00:00:00Z') });
    const earlier = row({
      id: 'z',
      language: 'ar',
      createdAt: new Date('2026-12-01T00:00:00Z'),
    });
    const tie = row({
      id: 'm',
      language: 'ur',
      createdAt: new Date('2026-12-01T00:00:00Z'),
    });
    const [group] = groupRows([later, earlier, tie]);
    expect(group.map((r) => r.id)).toEqual(['m', 'z', 'a']);
    expect(toGroupSummary(group, ctx()).primaryId).toBe('m');
  });
});

describe('toGroupSummary', () => {
  it('builds the card from the primary row, languages from all', () => {
    const primary = row({ id: 'a' });
    const second = draft({
      id: 'b',
      language: 'ar',
      createdAt: new Date('2026-12-10T10:00:00Z'),
      lastEditedAt: new Date('2026-12-14T09:00:00Z'),
    });
    const out = toGroupSummary([second, primary], ctx());
    expect(out).toEqual({
      key: 'waba-1:weekend_box',
      primaryId: 'a',
      wabaId: 'waba-1',
      name: 'weekend_box',
      title: 'Weekend box',
      category: 'MARKETING',
      type: 'DEFAULT',
      uiStatus: 'active',
      quality: 'high',
      languages: [
        { id: 'a', language: 'en_US', uiStatus: 'active' },
        { id: 'b', language: 'ar', uiStatus: 'draft' },
      ],
      preview: buildPreview(null, BODY, places),
      // The draft's edit is the newest in the group.
      lastEditedAt: '2026-12-14T09:00:00.000Z',
      createdAt: '2026-11-30T15:00:00.000Z',
      insights7d: null,
      metaTemplateId: '546151681022936',
    });
  });

  it('the summary carries the primary row’s Meta id; a draft primary gives null', () => {
    expect(toGroupSummary([row()], ctx()).metaTemplateId).toBe(
      '546151681022936',
    );
    expect(toGroupSummary([draft()], ctx()).metaTemplateId).toBeNull();
  });

  it('lastEditedAt falls back to updatedAt for a row never edited', () => {
    expect(toGroupSummary([row()], ctx()).lastEditedAt).toBe(
      '2026-12-01T14:40:00.000Z',
    );
  });

  it('quality is null for an in-review primary', () => {
    expect(
      toGroupSummary([row({ status: 'PENDING' })], ctx()).quality,
    ).toBeNull();
  });

  it('a spec that cannot be drawn falls back to Meta’s components, never throws', () => {
    const broken = row({ spec: { type: 'DEFAULT' } as never });
    expect(() => toGroupSummary([broken], ctx())).not.toThrow();
    expect(toGroupSummary([broken], ctx()).preview).toEqual(
      buildPreview(null, BODY, places),
    );
  });
});
