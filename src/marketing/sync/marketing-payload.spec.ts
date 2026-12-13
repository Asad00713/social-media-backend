import {
  MAX_FAILED_ATTEMPTS,
  isBackedOff,
  buildPayload,
  decideSync,
  hashPayload,
  optOutHash,
  paymentStatusOf,
  splitName,
  type ContactSyncRow,
} from './marketing-payload';

/** An eligible, subscribed user with no contact yet: the backfill case. */
function row(over: Partial<ContactSyncRow> = {}): ContactSyncRow {
  return {
    userId: '11111111-1111-4111-8111-111111111111',
    userExists: true,
    email: 'ada@example.com',
    name: 'Ada Lovelace King',
    isEmailVerified: true,
    isActive: true,
    countryCode: 'pk',
    isDeleted: false,
    suppressed: false,
    signupDate: '2026-03-04',
    lastLoginDate: '2026-12-12',
    optedOut: false,
    planCode: 'PRO',
    subscriptionStatus: 'active',
    workspaceCount: 2,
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

/** The same user once synced with the current payload. */
function synced(over: Partial<ContactSyncRow> = {}): ContactSyncRow {
  const base = row(over);
  return {
    ...base,
    contactExists: true,
    contactEmail: base.email,
    contactStatus: 'synced',
    contactHash: hashPayload(buildPayload(base)),
    contactSubscriberId: 'S1',
    ...over,
  };
}

describe('splitName', () => {
  it('first word is the firstname, the rest the lastname', () => {
    expect(splitName('Ada Lovelace King')).toEqual({
      firstname: 'Ada',
      lastname: 'Lovelace King',
    });
  });
  it('collapses whitespace and handles one word', () => {
    expect(splitName('  Ada   ')).toEqual({ firstname: 'Ada', lastname: '' });
  });
  it('is empty for a null or blank name', () => {
    expect(splitName(null)).toEqual({ firstname: '', lastname: '' });
    expect(splitName('   ')).toEqual({ firstname: '', lastname: '' });
  });
});

describe('paymentStatusOf', () => {
  it.each([
    [null, null, 'none'],
    ['FREE', 'active', 'none'],
    ['PRO', 'active', 'active'],
    ['BASIC', 'past_due', 'past_due'],
    ['BASIC', 'unpaid', 'past_due'],
    ['PRO', 'canceled', 'canceled'],
    ['FREE', 'canceled', 'canceled'],
    ['MAX', 'cancelled', 'canceled'],
    ['MAX', 'expired', 'canceled'],
    ['PRO', 'trialing', 'none'],
    ['PRO', 'paused', 'none'],
  ])('%s/%s -> %s', (plan, status, expected) => {
    expect(paymentStatusOf(plan, status)).toBe(expected);
  });
});

describe('buildPayload', () => {
  it('maps a paying user', () => {
    const p = buildPayload(row());
    expect(p).toEqual({
      email: 'ada@example.com',
      firstname: 'Ada',
      lastname: 'Lovelace King',
      fields: {
        schedura_user_id: '11111111-1111-4111-8111-111111111111',
        plan: 'pro',
        is_paid: 'yes',
        payment_status: 'active',
        email_verified: 'yes',
        account_status: 'active',
        country_code: 'PK',
        workspace_count: 2,
        has_workspace: 'yes',
        signup_date: '2026-03-04',
        last_login_date: '2026-12-12',
      },
    });
  });

  it('a past_due subscription is entitled to FREE, so plan free and not paid', () => {
    // entitledPlanCode: only an `active` subscription carries its plan.
    const p = buildPayload(
      row({ planCode: 'BASIC', subscriptionStatus: 'past_due' }),
    );
    expect(p.fields.plan).toBe('free');
    expect(p.fields.is_paid).toBe('no');
    expect(p.fields.payment_status).toBe('past_due');
  });

  it('no subscription at all: free, not paid, none', () => {
    const p = buildPayload(row({ planCode: null, subscriptionStatus: null }));
    expect(p.fields.plan).toBe('free');
    expect(p.fields.is_paid).toBe('no');
    expect(p.fields.payment_status).toBe('none');
  });

  it('no workspace, unverified, suspended, no country, never logged in', () => {
    const p = buildPayload(
      row({
        workspaceCount: 0,
        isEmailVerified: false,
        isActive: false,
        countryCode: null,
        lastLoginDate: null,
        name: null,
      }),
    );
    expect(p.firstname).toBe('');
    expect(p.lastname).toBe('');
    expect(p.fields.workspace_count).toBe(0);
    expect(p.fields.has_workspace).toBe('no');
    expect(p.fields.email_verified).toBe('no');
    expect(p.fields.account_status).toBe('suspended');
    expect(p.fields.country_code).toBe('');
    // An empty string clears a Sender datetime field (verified 2026-12-13).
    expect(p.fields.last_login_date).toBe('');
  });

  it('a non-ISO-2 country is sent empty', () => {
    expect(buildPayload(row({ countryCode: 'PAK' })).fields.country_code).toBe(
      '',
    );
  });
});

describe('hashPayload', () => {
  it('is stable and 64 hex chars', () => {
    const a = hashPayload(buildPayload(row()));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPayload(buildPayload(row()))).toBe(a);
  });

  it('two logins on the same day give the same hash (date granularity)', () => {
    // The query hands the date only, so a second login that day changes nothing.
    expect(
      hashPayload(buildPayload(row({ lastLoginDate: '2026-12-12' }))),
    ).toBe(hashPayload(buildPayload(row({ lastLoginDate: '2026-12-12' }))));
    expect(
      hashPayload(buildPayload(row({ lastLoginDate: '2026-12-13' }))),
    ).not.toBe(hashPayload(buildPayload(row({ lastLoginDate: '2026-12-12' }))));
  });

  it('the opted-out hash differs from every payload hash', () => {
    expect(optOutHash('ada@example.com')).not.toBe(
      hashPayload(buildPayload(row())),
    );
  });
});

describe('decideSync', () => {
  it('a new eligible user is upserted, never reactivated', () => {
    const a = decideSync(row());
    expect(a.kind).toBe('upsert');
    if (a.kind !== 'upsert') return;
    expect(a.reactivate).toBe(false);
    expect(a.replaceEmail).toBeNull();
    expect(a.hash).toBe(hashPayload(buildPayload(row())));
  });

  it('unchanged hash -> nothing to do', () => {
    expect(decideSync(synced())).toEqual({ kind: 'none' });
  });

  it('a changed field -> upsert', () => {
    const r = { ...synced(), workspaceCount: 3 };
    expect(decideSync(r).kind).toBe('upsert');
  });

  it('an opted-out user without a contact is never created', () => {
    expect(decideSync(row({ optedOut: true }))).toEqual({ kind: 'none' });
  });

  it('an opted-out user whose contact was removed is never re-created', () => {
    expect(
      decideSync(
        row({
          optedOut: true,
          contactExists: true,
          contactEmail: 'ada@example.com',
          contactStatus: 'removed',
        }),
      ),
    ).toEqual({ kind: 'none' });
  });

  it('an opted-out user with a contact is unsubscribed once', () => {
    const r = { ...synced(), optedOut: true };
    const a = decideSync(r);
    expect(a).toEqual({
      kind: 'unsubscribe',
      email: 'ada@example.com',
      subscriberId: 'S1',
      hash: optOutHash('ada@example.com'),
    });
    // Once that hash is stored, nothing more is sent, whatever else changes.
    const after = {
      ...r,
      contactHash: optOutHash('ada@example.com'),
      workspaceCount: 9,
    };
    expect(decideSync(after)).toEqual({ kind: 'none' });
  });

  it('a deleted (anonymised) user is removed by the STORED email', () => {
    const r = {
      ...synced(),
      email: 'deleted+11111111-1111-4111-8111-111111111111@deleted.invalid',
      isDeleted: true,
    };
    // A deleted account is FORGOTTEN: the contact row goes with the subscriber.
    expect(decideSync(r)).toEqual({
      kind: 'remove',
      email: 'ada@example.com',
      subscriberId: 'S1',
      forget: true,
      currentEmail: null,
    });
  });

  it('an anonymised email alone (deleted_at not set) is still ineligible', () => {
    const r = {
      ...synced(),
      email: 'deleted+x@deleted.invalid',
    };
    expect(decideSync(r)).toMatchObject({
      kind: 'remove',
      email: 'ada@example.com',
      forget: true,
    });
  });

  it('a hard-deleted user (contact only) is removed by the stored email', () => {
    const r: ContactSyncRow = {
      ...synced(),
      userExists: false,
      email: null,
      name: null,
    };
    expect(decideSync(r)).toMatchObject({
      kind: 'remove',
      email: 'ada@example.com',
      forget: true,
    });
  });

  it('a suppressed email is removed', () => {
    // A live account is not forgotten: the row stays, marked removed.
    expect(decideSync({ ...synced(), suppressed: true })).toEqual({
      kind: 'remove',
      email: 'ada@example.com',
      subscriberId: 'S1',
      forget: false,
      currentEmail: 'ada@example.com',
    });
  });

  it('an ineligible user already removed -> nothing', () => {
    expect(
      decideSync({ ...synced(), isDeleted: true, contactStatus: 'removed' }),
    ).toEqual({ kind: 'none' });
  });

  it('an ineligible user never synced -> nothing', () => {
    expect(decideSync(row({ suppressed: true }))).toEqual({ kind: 'none' });
  });

  it('an email change replaces the old subscriber', () => {
    const r = { ...synced(), email: 'ada.new@example.com' };
    const a = decideSync(r);
    expect(a.kind).toBe('upsert');
    if (a.kind !== 'upsert') return;
    expect(a.replaceEmail).toBe('ada@example.com');
    expect(a.payload.email).toBe('ada.new@example.com');
    expect(a.reactivate).toBe(false);
  });

  it('an email change of an opted-out user deletes the old one and creates nothing', () => {
    const r = {
      ...synced(),
      optedOut: true,
      contactHash: optOutHash('ada@example.com'),
      email: 'ada.new@example.com',
    };
    // The row keeps the NEW address, so the old one survives nowhere.
    expect(decideSync(r)).toEqual({
      kind: 'remove',
      email: 'ada@example.com',
      subscriberId: 'S1',
      forget: false,
      currentEmail: 'ada.new@example.com',
    });
  });

  it('a pending re-opt-in reactivates, and only then', () => {
    const a = decideSync({ ...synced(), resubscribeRequested: true });
    expect(a.kind).toBe('upsert');
    if (a.kind !== 'upsert') return;
    expect(a.reactivate).toBe(true);
  });

  it('a failed contact is never capped: the action stays due at any attempt count', () => {
    // On failure the hash is NOT advanced (only a success writes it), so the
    // work is still visible as a difference however often it failed.
    const failed = {
      ...synced(),
      contactStatus: 'failed' as const,
      contactHash: 'old-payload-hash',
    };
    for (const attempts of [1, MAX_FAILED_ATTEMPTS, MAX_FAILED_ATTEMPTS + 50]) {
      expect(decideSync({ ...failed, contactAttempts: attempts }).kind).toBe(
        'upsert',
      );
      expect(
        decideSync({ ...failed, optedOut: true, contactAttempts: attempts })
          .kind,
      ).toBe('unsubscribe');
      expect(
        decideSync({ ...failed, isDeleted: true, contactAttempts: attempts })
          .kind,
      ).toBe('remove');
      const re = decideSync({
        ...failed,
        resubscribeRequested: true,
        contactAttempts: attempts,
      });
      expect(re.kind === 'upsert' && re.reactivate).toBe(true);
    }
  });

  it('the unsubscribe and upsert actions carry the stored Sender id', () => {
    expect(decideSync({ ...synced(), optedOut: true })).toMatchObject({
      kind: 'unsubscribe',
      subscriberId: 'S1',
    });
    expect(
      decideSync({ ...synced(), resubscribeRequested: true }),
    ).toMatchObject({ kind: 'upsert', subscriberId: 'S1' });
  });

  it('a pending contact is pushed even with a matching hash', () => {
    expect(decideSync({ ...synced(), contactStatus: 'pending' }).kind).toBe(
      'upsert',
    );
  });

  it('a removed contact of a now-eligible, subscribed user is re-created', () => {
    expect(decideSync({ ...synced(), contactStatus: 'removed' }).kind).toBe(
      'upsert',
    );
  });
});

describe('isBackedOff (push cron cadence)', () => {
  const failed = (attempts: number, recentlyAttempted: boolean) =>
    ({
      ...row(),
      contactExists: true,
      contactStatus: 'failed' as const,
      contactAttempts: attempts,
      recentlyAttempted,
    }) satisfies ContactSyncRow;

  it('below the threshold a failed contact is retried every run', () => {
    expect(isBackedOff(failed(MAX_FAILED_ATTEMPTS - 1, true))).toBe(false);
  });

  it('past the threshold it waits for the slow cadence, then retries', () => {
    expect(isBackedOff(failed(MAX_FAILED_ATTEMPTS, true))).toBe(true);
    expect(isBackedOff(failed(MAX_FAILED_ATTEMPTS + 40, true))).toBe(true);
    expect(isBackedOff(failed(MAX_FAILED_ATTEMPTS + 40, false))).toBe(false);
  });

  it('only failed contacts back off', () => {
    expect(isBackedOff({ ...failed(99, true), contactStatus: 'synced' })).toBe(
      false,
    );
  });
});
