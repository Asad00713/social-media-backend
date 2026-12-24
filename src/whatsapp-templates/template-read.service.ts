import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { liveWorkspaces } from '../posts/soft-delete/soft-delete';
import { isUUID } from 'class-validator';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { users } from '../drizzle/schema/users.schema';
import { workspace } from '../drizzle/schema/workspace.schema';
import {
  whatsappMessageTemplates,
  type WhatsAppMessageTemplate,
} from '../drizzle/schema/whatsapp-templates.schema';
import {
  whatsappSavedPlaces,
  whatsappTemplateEvents,
  whatsappWabaStates,
  type WhatsAppWabaState,
} from '../drizzle/schema/whatsapp-template-records.schema';
import { displayNameOf } from '../channels/lib/people';
import { usableZone } from '../email/links/format-when';
import { isAnonymisedEmail } from '../users/display-name';
import type { TemplateEvent } from './lib/template-history';
import {
  byCreated,
  groupKeyOf,
  groupRows,
  toGroupSummary,
  toLanguageDetail,
  type PresentCtx,
  type Viewer,
} from './lib/template-presenter';
import { shouldSyncWaba } from './lib/template-reconcile';
import { toMetaLanguage } from './lib/template-language';
import { toUiStatus } from './lib/template-status';
import type { SavedPlaceRef } from './spec/whatsapp-template-preview';
import type { ListTemplatesQuery } from './dto/list-templates.query';
import type {
  AccountDto,
  ListCounts,
  ListStatusFilter,
  ListTemplatesResponse,
  TemplateGroupDetail,
  TemplateGroupSummary,
  TemplateLanguageDetail,
  UiStatus,
  UserRef,
} from './types/template-api.types';
import { templateError } from './whatsapp-template-errors';
import { TemplateSyncService } from './template-sync.service';
import { WabaResolver } from './waba-resolver.service';

const t = whatsappMessageTemplates;

/** NEW copy: a History actor or editor whose account was deleted. */
const DELETED_USER = 'Deleted user';

interface UserRow {
  id: string;
  name: string | null;
  email: string;
  avatarUrl: string | null;
}

interface LoadedAccount {
  dto: AccountDto;
  state: WhatsAppWabaState | undefined;
}

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function zeroCounts(): ListCounts {
  return {
    all: 0,
    active: 0,
    in_review: 0,
    rejected: 0,
    paused: 0,
    draft: 0,
    disabled: 0,
  };
}

/** The chip a group counts under; `submitting` is a draft on its way. */
function chipOf(ui: UiStatus): ListStatusFilter | null {
  if (ui === 'submitting') return 'draft';
  return ui === 'archived' ? null : ui;
}

/** The primary language's UI status (groupRows already dropped hidden rows). */
function primaryUi(group: WhatsAppMessageTemplate[]): UiStatus {
  const ui = toUiStatus(group[0].status);
  return ui === 'hidden' ? 'archived' : ui;
}

/** The body text a search reads: the spec's, else Meta's BODY component. */
function bodyTextOf(row: WhatsAppMessageTemplate): string {
  const fromSpec = (row.spec as { body?: { text?: unknown } } | null)?.body
    ?.text;
  if (typeof fromSpec === 'string') return fromSpec;
  const components = Array.isArray(row.components) ? row.components : [];
  const body = components.find((c) => c?.type === 'BODY');
  return typeof body?.text === 'string' ? body.text : '';
}

function matchesSearch(group: WhatsAppMessageTemplate[], q: string): boolean {
  const needle = q.toLowerCase();
  return group.some(
    (r) =>
      r.name.toLowerCase().includes(needle) ||
      (r.title ?? '').toLowerCase().includes(needle) ||
      bodyTextOf(r).toLowerCase().includes(needle),
  );
}

function byName(a: string, b: string): number {
  return a.localeCompare(b, 'en');
}

function sortSummaries(
  list: TemplateGroupSummary[],
  sort: ListTemplatesQuery['sort'],
): TemplateGroupSummary[] {
  const time = (v: string | null) => (v ? Date.parse(v) : 0);
  const tie = (a: TemplateGroupSummary, b: TemplateGroupSummary) =>
    byName(a.name, b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const compare =
    sort === 'name'
      ? tie
      : sort === 'newest'
        ? (a: TemplateGroupSummary, b: TemplateGroupSummary) =>
            time(b.createdAt) - time(a.createdAt) || tie(a, b)
        : (a: TemplateGroupSummary, b: TemplateGroupSummary) =>
            time(b.lastEditedAt) - time(a.lastEditedAt) || tie(a, b);
  return [...list].sort(compare);
}

/**
 * Edits that count toward Meta's edit quota, read from History (spec 2.1).
 * The same rule as `TemplateEventsService.editTimes`, over events already
 * loaded.
 */
function editTimesOf(events: TemplateEvent[]): Date[] {
  return events
    .filter((e) => e.type === 'edited' && e.data?.countsTowardQuota === true)
    .map((e) => e.createdAt);
}

/**
 * The Library's reads (spec 5.2, 5.3, 5.4): accounts, the grouped list and a
 * group's detail. Every read is scoped to the workspace; a row of another
 * workspace, a DELETED row or an id that is not a uuid is TEMPLATE_NOT_FOUND
 * (never 403, so ids don't leak). The list kicks the throttled backstop sync
 * and never waits for it.
 */
@Injectable()
export class TemplateReadService {
  private readonly logger = new Logger(TemplateReadService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly wabas: WabaResolver,
    private readonly sync: TemplateSyncService,
  ) {}

  // -------------------------------------------------------------- accounts

  /** One per WABA with an active number, ordered by name (nulls last), then id. */
  async listAccounts(workspaceId: string): Promise<{ accounts: AccountDto[] }> {
    const accounts = await this.loadAccounts(workspaceId);
    return { accounts: accounts.map((a) => a.dto) };
  }

  // ------------------------------------------------------------------ list

  async listGroups(
    workspaceId: string,
    q: ListTemplatesQuery,
    viewer: Viewer,
    now: Date = new Date(),
  ): Promise<ListTemplatesResponse> {
    const accounts = await this.loadAccounts(workspaceId);
    const account = q.wabaId
      ? accounts.find((a) => a.dto.wabaId === q.wabaId)
      : accounts[0];
    if (!account) {
      if (q.wabaId) throw templateError('WABA_NOT_FOUND');
      return {
        wabaId: null,
        groups: [],
        counts: zeroCounts(),
        sync: { lastSyncedAt: null, error: null, stale: false },
      };
    }
    const wabaId = account.dto.wabaId;

    // A sync already running, or one this read is about to start (the
    // throttle is open), makes the list stale. A kick the throttle will skip
    // does not: otherwise every read would claim a sync and the Library would
    // poll for nothing.
    const wasSyncing = this.sync.isSyncing(workspaceId, wabaId);
    const throttleOpen = shouldSyncWaba(
      account.state
        ? {
            lastSyncedAt: account.state.lastSyncedAt,
            lastSyncError: account.state.lastSyncError ?? null,
          }
        : null,
      now,
    );
    this.kickSync(workspaceId, wabaId);
    const stale =
      this.sync.isSyncing(workspaceId, wabaId) && (wasSyncing || throttleOpen);

    const rows = await this.db
      .select()
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), eq(t.wabaId, wabaId)));
    const groups = groupRows(rows);

    const categories = q.category ?? [];
    // Stored languages are in Meta's form; so is the filter (`en-US` → `en_US`).
    const languages = (q.language ?? []).map(toMetaLanguage);
    const search = q.q?.trim() ?? '';
    const base = groups.filter(
      (g) =>
        (categories.length === 0 ||
          (categories as string[]).includes(g[0].category)) &&
        (languages.length === 0 ||
          g.some((r) => languages.includes(r.language))) &&
        (search === '' || matchesSearch(g, search)),
    );

    // Counts ignore the status filter but honour the others (spec 5.3).
    const counts = zeroCounts();
    for (const g of base) {
      counts.all += 1;
      const chip = chipOf(primaryUi(g));
      if (chip) counts[chip] += 1;
    }

    const statuses = q.status ?? [];
    const shown =
      statuses.length === 0
        ? base
        : base.filter((g) => {
            const chip = chipOf(primaryUi(g));
            return chip !== null && statuses.includes(chip);
          });

    const ctx = await this.presentCtx(workspaceId, shown.flat(), viewer, now);
    const summaries = sortSummaries(
      shown.map((g) => toGroupSummary(g, ctx)),
      q.sort,
    );

    return {
      wabaId,
      groups: summaries,
      counts,
      sync: { ...account.dto.sync, stale },
    };
  }

  // ---------------------------------------------------------------- detail

  /** The whole group of the row's (`waba_id`, `name`), primary first (spec 5.4). */
  async getGroup(
    workspaceId: string,
    id: string,
    viewer: Viewer,
    now: Date = new Date(),
  ): Promise<TemplateGroupDetail> {
    const row = await this.findRowInWorkspace(workspaceId, id);
    const rows = await this.groupOf(row);
    const events = await this.eventsOf(
      workspaceId,
      rows.map((r) => r.id),
    );
    const ctx = await this.presentCtx(
      workspaceId,
      rows,
      viewer,
      now,
      [...events.values()].flat().map((e) => e.actorUserId),
    );
    const [state] = await this.db
      .select({ name: whatsappWabaStates.name })
      .from(whatsappWabaStates)
      .where(
        and(
          eq(whatsappWabaStates.workspaceId, workspaceId),
          eq(whatsappWabaStates.wabaId, row.wabaId),
        ),
      )
      .limit(1);

    const primary = rows[0];
    return {
      key: groupKeyOf(primary),
      wabaId: primary.wabaId,
      name: primary.name,
      title: primary.title ?? rows.find((r) => r.title)?.title ?? null,
      account: { wabaId: primary.wabaId, name: state?.name ?? null },
      languages: rows.map((r) => {
        const own = events.get(r.id) ?? [];
        return toLanguageDetail(r, ctx, {
          events: own,
          editTimes: editTimesOf(own),
        });
      }),
    };
  }

  /** One language with its History and edit allowance (for BE-2 / BE-3). */
  async getLanguageDetail(
    workspaceId: string,
    id: string,
    viewer: Viewer,
    now: Date = new Date(),
  ): Promise<TemplateLanguageDetail> {
    const row = await this.findRowInWorkspace(workspaceId, id);
    const events = (await this.eventsOf(workspaceId, [row.id])).get(row.id);
    const own = events ?? [];
    const ctx = await this.presentCtx(
      workspaceId,
      [row],
      viewer,
      now,
      own.map((e) => e.actorUserId),
    );
    return toLanguageDetail(row, ctx, {
      events: own,
      editTimes: editTimesOf(own),
    });
  }

  /**
   * The row by id within the workspace. Missing, of another workspace,
   * `DELETED`, or an id that is not a uuid: TEMPLATE_NOT_FOUND.
   */
  async findRowInWorkspace(
    workspaceId: string,
    id: string,
  ): Promise<WhatsAppMessageTemplate> {
    if (!isUUID(id)) throw templateError('TEMPLATE_NOT_FOUND');
    const [row] = await this.db
      .select()
      .from(t)
      .where(and(eq(t.id, id), eq(t.workspaceId, workspaceId)))
      .limit(1);
    if (!row || row.status.toUpperCase() === 'DELETED') {
      throw templateError('TEMPLATE_NOT_FOUND');
    }
    return row;
  }

  /**
   * What the presenter needs, loaded once: the users the rows (and
   * `extraUserIds`, e.g. History actors) name, the workspace's saved places
   * and its time zone. One query each; no users query when no one is named.
   */
  async presentCtx(
    workspaceId: string,
    rows: WhatsAppMessageTemplate[],
    viewer: Viewer,
    now: Date = new Date(),
    extraUserIds: Array<string | null | undefined> = [],
  ): Promise<PresentCtx> {
    const ids = [
      ...new Set(
        [
          ...rows.flatMap((r) => [r.lastEditedByUserId, r.lastSentByUserId]),
          ...extraUserIds,
        ].filter((v): v is string => typeof v === 'string' && v !== ''),
      ),
    ];
    const userQuery: Promise<UserRow[]> =
      ids.length === 0
        ? Promise.resolve([])
        : this.db
            .select({
              id: users.id,
              name: users.name,
              email: users.email,
              avatarUrl: users.avatarUrl,
            })
            .from(users)
            .where(inArray(users.id, ids));
    const [userRows, placeRows, wsRows] = await Promise.all([
      userQuery,
      this.db
        .select({
          id: whatsappSavedPlaces.id,
          name: whatsappSavedPlaces.name,
          address: whatsappSavedPlaces.address,
        })
        .from(whatsappSavedPlaces)
        .where(eq(whatsappSavedPlaces.workspaceId, workspaceId)),
      this.db
        .select({ timezone: workspace.timezone })
        .from(workspace)
        .where(and(eq(workspace.id, workspaceId), liveWorkspaces()))
        .limit(1),
    ]);

    const userMap = new Map<string, UserRef>(
      userRows.map((u) => [
        u.id,
        {
          id: u.id,
          name: isAnonymisedEmail(u.email) ? DELETED_USER : displayNameOf(u),
          avatarUrl: u.avatarUrl ?? null,
        },
      ]),
    );
    const places = new Map<string, SavedPlaceRef>(
      placeRows.map((p) => [p.id, { name: p.name, address: p.address }]),
    );
    return {
      viewer,
      users: userMap,
      places,
      timeZone: usableZone(wsRows[0]?.timezone ?? 'UTC'),
      now,
    };
  }

  // --------------------------------------------------------------- helpers

  private async loadAccounts(workspaceId: string): Promise<LoadedAccount[]> {
    const groups = await this.wabas.listWabas(workspaceId);
    if (groups.length === 0) return [];
    const states = await this.db
      .select()
      .from(whatsappWabaStates)
      .where(
        and(
          eq(whatsappWabaStates.workspaceId, workspaceId),
          inArray(
            whatsappWabaStates.wabaId,
            groups.map((g) => g.wabaId),
          ),
        ),
      );
    const byWaba = new Map(states.map((s) => [s.wabaId, s]));

    const accounts: LoadedAccount[] = groups.map((g) => {
      const state = byWaba.get(g.wabaId);
      return {
        state,
        dto: {
          wabaId: g.wabaId,
          name: state?.name ?? null,
          templateCount: state?.templateCount ?? null,
          templateLimit: state?.templateLimit ?? null,
          numbers: g.channels.map((c) => {
            const phone: unknown = c.metadata?.displayPhoneNumber;
            return {
              channelId: c.id,
              displayPhoneNumber:
                typeof phone === 'string' && phone ? phone : null,
              label: c.nickname ?? c.displayName,
            };
          }),
          sync: {
            lastSyncedAt: iso(state?.lastSyncedAt),
            error: state?.lastSyncError ?? null,
          },
        },
      };
    });

    return accounts.sort((a, b) => {
      const an = a.dto.name;
      const bn = b.dto.name;
      if (an !== null && bn === null) return -1;
      if (an === null && bn !== null) return 1;
      const byLabel = an !== null && bn !== null ? byName(an, bn) : 0;
      if (byLabel !== 0) return byLabel;
      return a.dto.wabaId < b.dto.wabaId
        ? -1
        : a.dto.wabaId > b.dto.wabaId
          ? 1
          : 0;
    });
  }

  /**
   * The row's group: rows of (workspace, WABA, name), primary first then by
   * creation. A draft with no name yet is a group of its own. Hidden siblings
   * (DELETED, PENDING_DELETION) are dropped as the list drops them; the
   * asked-for row always stays.
   */
  private async groupOf(
    row: WhatsAppMessageTemplate,
  ): Promise<WhatsAppMessageTemplate[]> {
    if (row.name === '') return [row];
    const rows = await this.db
      .select()
      .from(t)
      .where(
        and(
          eq(t.workspaceId, row.workspaceId),
          eq(t.wabaId, row.wabaId),
          eq(t.name, row.name),
        ),
      );
    const kept = rows.filter(
      (r) => r.id === row.id || toUiStatus(r.status) !== 'hidden',
    );
    if (!kept.some((r) => r.id === row.id)) kept.push(row);
    return kept.sort(byCreated);
  }

  /** History of the given rows, newest first, in one query; keyed by row id. */
  private async eventsOf(
    workspaceId: string,
    templateIds: string[],
  ): Promise<Map<string, TemplateEvent[]>> {
    const out = new Map<string, TemplateEvent[]>();
    if (templateIds.length === 0) return out;
    const rows = await this.db
      .select({
        templateId: whatsappTemplateEvents.templateId,
        type: whatsappTemplateEvents.type,
        fromStatus: whatsappTemplateEvents.fromStatus,
        toStatus: whatsappTemplateEvents.toStatus,
        data: whatsappTemplateEvents.data,
        actorUserId: whatsappTemplateEvents.actorUserId,
        createdAt: whatsappTemplateEvents.createdAt,
      })
      .from(whatsappTemplateEvents)
      .where(
        and(
          eq(whatsappTemplateEvents.workspaceId, workspaceId),
          inArray(whatsappTemplateEvents.templateId, templateIds),
        ),
      )
      .orderBy(desc(whatsappTemplateEvents.createdAt));
    for (const { templateId, ...event } of rows) {
      const list = out.get(templateId);
      if (list) list.push(event);
      else out.set(templateId, [event]);
    }
    return out;
  }

  /** Starts the throttled backstop sync without waiting for it (spec 5.3). */
  private kickSync(workspaceId: string, wabaId: string): void {
    void this.sync.syncWaba(workspaceId, wabaId).catch((err: unknown) => {
      this.logger.warn(
        `Background template sync failed for WABA ${wabaId} (workspace ${workspaceId}): ${err instanceof Error ? err.name : typeof err}`,
      );
    });
  }
}
