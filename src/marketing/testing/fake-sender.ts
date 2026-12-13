/* eslint-disable @typescript-eslint/require-await -- test doubles are loosely typed */
import { SenderClient, type SenderHttp } from '../sender/sender.client';
import { SenderSetupService } from '../sender/sender-setup.service';
import {
  MARKETING_FIELDS,
  type ContactSyncRow,
  type MarketingFieldTitle,
} from '../sync/marketing-payload';
import type { MarketingContactsRepository } from '../sync/marketing-contacts.repository';

function urlOf(u: string | URL | Request): string {
  return typeof u === 'string' ? u : u instanceof URL ? u.href : u.url;
}

function bodyOf(b: BodyInit | null | undefined): string {
  return typeof b === 'string' ? b : '';
}

export interface WireCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/**
 * A real SenderClient over a fake fetch: every request is recorded at the
 * wire level (method, path, parsed body), so specs assert what would really
 * be sent to Sender. Nothing reaches the network.
 */
export function fakeSender(
  opts: {
    token?: string | null;
    /** Override a response by "METHOD /path-prefix". */
    respond?: (
      call: WireCall,
    ) => { status: number; body?: unknown } | undefined;
  } = {},
) {
  const calls: WireCall[] = [];
  const http: SenderHttp = {
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(urlOf(url));
      const call: WireCall = {
        method: String(init?.method ?? 'GET'),
        path: decodeURIComponent(u.pathname.replace(/^\/v2/, '')) + u.search,
        body: init?.body
          ? (JSON.parse(bodyOf(init.body)) as Record<string, unknown>)
          : null,
      };
      calls.push(call);
      const custom = opts.respond?.(call);
      if (custom) {
        return new Response(JSON.stringify(custom.body ?? {}), {
          status: custom.status,
        });
      }
      if (call.method === 'POST' && call.path === '/subscribers') {
        return new Response(JSON.stringify({ data: { id: 'sub-1' } }), {
          status: 201,
        });
      }
      if (call.method === 'DELETE') {
        return new Response(JSON.stringify({ success: true }), { status: 202 });
      }
      if (call.method === 'GET' && /^\/subscribers\/[^?]+$/.test(call.path)) {
        return new Response(
          JSON.stringify({
            data: { id: 'S-old', status: { email: 'active' } },
          }),
          { status: 200 },
        );
      }
      if (call.method === 'GET' && call.path.startsWith('/subscribers')) {
        return new Response(
          JSON.stringify({ data: [], meta: { last_page: 1 } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }) as typeof fetch,
    sleep: async () => undefined,
  };
  const client = new SenderClient(
    { token: opts.token === undefined ? 'test-token' : opts.token },
    http,
  );
  const fieldNames = Object.fromEntries(
    MARKETING_FIELDS.map((f) => [f.title, `{{${f.title}}}`]),
  ) as Record<MarketingFieldTitle, string>;
  const setup = new SenderSetupService(client);
  jest
    .spyOn(setup, 'ensure')
    .mockResolvedValue({ fieldNames, groupId: 'grp-schedura' });
  return { client, calls, setup };
}

/** The ACTIVE re-subscribe, wherever it appears in a recorded body. */
export function activeCalls(calls: WireCall[]): WireCall[] {
  return calls.filter((c) =>
    JSON.stringify(c.body ?? {}).includes('"subscriber_status":"ACTIVE"'),
  );
}

/** An in-memory stand-in for the repository, holding rows by user. */
export function fakeRepo(rows: ContactSyncRow[]) {
  const byId = new Map(rows.map((r) => [r.userId, r]));
  const repo = {
    loadRows: jest.fn(async (userId?: string) =>
      userId
        ? byId.has(userId)
          ? [byId.get(userId)!]
          : []
        : [...byId.values()],
    ),
    markSynced: jest.fn(async () => undefined),
    markRemoved: jest.fn(async () => undefined),
    deleteContact: jest.fn(async () => undefined),
    optOutFromSender: jest.fn(async () => true),
    resetFailedAttempts: jest.fn(async () => 0),
    markFailed: jest.fn(async () => undefined),
    startRun: jest.fn(async () => 1),
    finishRun: jest.fn(async () => undefined),
    markOptedOutBySender: jest.fn(
      async () => [] as { userId: string; email: string }[],
    ),
  };
  return repo as unknown as typeof repo & MarketingContactsRepository;
}

/** An eligible, subscribed user with no contact yet: the backfill case. */
export function syncRow(over: Partial<ContactSyncRow> = {}): ContactSyncRow {
  return {
    userId: '11111111-1111-4111-8111-111111111111',
    userExists: true,
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    isEmailVerified: true,
    isActive: true,
    countryCode: 'PK',
    isDeleted: false,
    suppressed: false,
    signupDate: '2026-03-04',
    lastLoginDate: '2026-12-12',
    optedOut: false,
    planCode: 'PRO',
    subscriptionStatus: 'active',
    workspaceCount: 1,
    contactExists: false,
    contactEmail: null,
    contactStatus: null,
    contactHash: null,
    contactAttempts: 0,
    contactSubscriberId: null,
    recentlyAttempted: false,
    resubscribeRequested: false,
    ...over,
  };
}
