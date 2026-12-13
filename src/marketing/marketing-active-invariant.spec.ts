import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * INVARIANT (spec, binding): our code sends `subscriber_status: ACTIVE` ONLY
 * from the user's explicit re-opt-in endpoint. The sync never re-subscribes
 * anyone.
 *
 * marketing-sync.service.spec.ts pins the behaviour on the wire. This pins
 * the STRUCTURE over the real source tree, so a new caller added anywhere
 * later fails here rather than in production:
 *
 *   1. `ACTIVE` as a Sender status is written in exactly one place: the body
 *      of SenderClient.reactivate.
 *   2. `.reactivate(` is called from exactly one place: the processor's
 *      re-opt-in branch, behind `action.reactivate`.
 *   3. `action.reactivate` comes only from `row.resubscribeRequested`, which
 *      is read from `resubscribe_requested_at`.
 *   4. Only MarketingContactsRepository.optIn ever writes a non-null
 *      `resubscribe_requested_at`, and only MarketingEmailsService (behind
 *      PUT /users/me/marketing-emails) calls optIn.
 */
const SRC = join(__dirname, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (
      e.name.endsWith('.ts') &&
      !e.name.endsWith('.spec.ts') &&
      !p.includes(`${sep}testing${sep}`)
    ) {
      out.push(p);
    }
  }
  return out;
}

const files = walk(SRC).map((p) => ({
  rel: relative(SRC, p).split(sep).join('/'),
  // Comments out: they may discuss ACTIVE without sending it.
  code: readFileSync(p, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1'),
}));

function where(
  re: RegExp,
  scope: (rel: string) => boolean = () => true,
): string[] {
  return files.filter((f) => scope(f.rel) && re.test(f.code)).map((f) => f.rel);
}

/** The marketing module, where Sender is spoken to. (Ads has its own ACTIVE.) */
const inMarketing = (rel: string) => rel.startsWith('marketing/');
/** Column DEFINITIONS are not writes. */
const notSchema = (rel: string) => !rel.startsWith('drizzle/schema/');

function count(re: RegExp, rel: string): number {
  const file = files.find((f) => f.rel === rel);
  return file ? (file.code.match(new RegExp(re.source, 'g')) ?? []).length : 0;
}

/** The text of one method body, braces balanced. */
function methodBody(rel: string, name: string): string {
  const code = files.find((f) => f.rel === rel)?.code ?? '';
  const start = code.search(new RegExp(`\\n\\s*(?:async\\s+)?${name}\\s*\\(`));
  if (start < 0) return '';
  const open = code.indexOf('{', code.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    if (code[i] === '}') depth -= 1;
    if (depth === 0) return code.slice(open, i + 1);
  }
  return '';
}

describe('INVARIANT: ACTIVE only from the user re-opt-in path (source)', () => {
  it("the 'ACTIVE' Sender status is written only inside SenderClient.reactivate", () => {
    expect(where(/['"`]ACTIVE['"`]/, inMarketing)).toEqual([
      'marketing/sender/sender.client.ts',
    ]);
    expect(count(/['"`]ACTIVE['"`]/, 'marketing/sender/sender.client.ts')).toBe(
      2,
    ); // the param type + reactivate
    expect(
      methodBody('marketing/sender/sender.client.ts', 'reactivate'),
    ).toMatch(/'ACTIVE'/);
    expect(
      methodBody('marketing/sender/sender.client.ts', 'unsubscribe'),
    ).not.toMatch(/'ACTIVE'/);
    expect(
      methodBody('marketing/sender/sender.client.ts', 'upsertSubscriber'),
    ).not.toMatch(/subscriber_status/);
  });

  it('subscriber_status is set nowhere in src but the client', () => {
    expect(where(/subscriber_status/)).toEqual([
      'marketing/sender/sender.client.ts',
    ]);
  });

  it('.reactivate( has one caller, behind action.reactivate', () => {
    expect(where(/\.reactivate\(/)).toEqual([
      'marketing/sync/marketing-sync.service.ts',
    ]);
    expect(
      count(/\.reactivate\(/, 'marketing/sync/marketing-sync.service.ts'),
    ).toBe(1);
    expect(
      files.find((f) => f.rel === 'marketing/sync/marketing-sync.service.ts')!
        .code,
    ).toMatch(
      /if \(action\.reactivate\) \{\s*await this\.client\.reactivate\(/,
    );
  });

  it('action.reactivate is read from the durable re-opt-in flag and nothing else', () => {
    const payload = files.find(
      (f) => f.rel === 'marketing/sync/marketing-payload.ts',
    )!.code;
    expect(payload).toMatch(/const reactivate = row\.resubscribeRequested;/);
    expect(payload.match(/reactivate:/g) ?? []).toHaveLength(1); // the SyncAction type only
    const repo = files.find(
      (f) => f.rel === 'marketing/sync/marketing-contacts.repository.ts',
    )!.code;
    expect(repo).toMatch(
      /\(c\.resubscribe_requested_at IS NOT NULL\) AS resubscribe_requested/,
    );
  });

  it('only MarketingContactsRepository.optIn sets a non-null resubscribe_requested_at', () => {
    const repoRel = 'marketing/sync/marketing-contacts.repository.ts';
    // Any assignment of the column to something other than null.
    const nonNull = /resubscribeRequestedAt:\s*(?!null\b)[^,}\s]/;
    expect(where(nonNull, notSchema)).toEqual([repoRel]);
    expect(where(/resubscribe_requested_at\s*=\s*(?!NULL\b)/i)).toEqual([]);
    const optIn = methodBody(repoRel, 'optIn');
    expect(optIn).toMatch(nonNull);
    const repo = files.find((f) => f.rel === repoRel)!.code;
    expect((repo.match(new RegExp(nonNull.source, 'g')) ?? []).length).toBe(
      (optIn.match(new RegExp(nonNull.source, 'g')) ?? []).length,
    );
  });

  it('optIn is called only by MarketingEmailsService (PUT /users/me/marketing-emails)', () => {
    expect(where(/\.optIn\(/)).toEqual([
      'marketing/marketing-emails.service.ts',
    ]);
    expect(
      files.find((f) => f.rel === 'marketing/marketing-emails.controller.ts')!
        .code,
    ).toMatch(/@Put\('marketing-emails'\)[\s\S]*this\.marketingEmails\.set\(/);
  });
});
