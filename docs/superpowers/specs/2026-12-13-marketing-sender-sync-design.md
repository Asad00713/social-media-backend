# Marketing contact sync to Sender.net: spec + contract (2026-12-13)

## Goal
Keep every eligible Schedura user mirrored in Sender.net (our marketing ESP), with segment fields, fully automatically. No CSV, no manual work. The owner composes and sends campaigns and automations inside Sender's own UI. Resend keeps sending all transactional email; this effort does not touch it.

## Owner decisions (binding)
- Provider: **Sender.net free plan** (2,500 subscribers, 15,000 emails/month, branding badge accepted).
- The ~1,400 existing users start **subscribed** (soft opt-in: they are our own customers, and every Sender email carries an unsubscribe link). New signups also start subscribed, with a one-line notice on the signup form.
- Every user can switch marketing email off (and back on) in the app's notification settings.
- `support@schedura.ai` and transactional mail are untouched.

## Facts verified against the live Sender API on 2026-12-13 (throwaway subscriber, cleaned up)
- Auth: `Authorization: Bearer <SENDER_API_TOKEN>`, base `https://api.sender.net/v2`. The token is in the backend `.env` as `SENDER_API_TOKEN`; Railway will have the same variable.
- **Rate limit: 60 requests/minute** (`X-RateLimit-Limit: 60`). A 429 response carries `Retry-After` (seconds).
- `POST /subscribers {email, firstname, lastname, groups:[id], fields:{"{{field_name}}": value}, trigger_automation:false}` is an **upsert**:
  - a new email returns 201;
  - an existing email returns 200 and updates firstname and fields;
  - `groups` is **additive** (it never removes a group).
- `PATCH /subscribers/{email|id}` updates firstname, fields, groups and `subscriber_status` (ACTIVE | UNSUBSCRIBED | BOUNCED | SPAM_REPORTED).
- **Unsubscribe is sticky:** after `subscriber_status: UNSUBSCRIBED`, a later POST or PATCH without `subscriber_status` keeps `status.email = "unsubscribed"`. Only an explicit `subscriber_status: ACTIVE` re-subscribes.
- `GET /subscribers/{email}` returns `data.status.email` (`active` | `unsubscribed` | `bounced` | …), `columns[]` (title, value) and `subscriber_tags[]` (groups).
- `GET /subscribers?page=N` is paginated: `meta.{current_page,last_page,per_page,total}`, default per_page 10. The page-size parameter is untested; find it by trying `limit`/`per_page` against the account.
- `DELETE /subscribers` with body `{subscribers:[email,…]}` returns 202.
- `POST /fields {title, type: text|number|datetime}` returns `data.id` and `data.name` (`"{{title}}"`). The field KEY used in subscriber payloads is that `name` (`{{spike_plan}}` worked). `DELETE /fields/{id}`.
- `POST /groups {title}` returns `data.id`. `POST /subscribers/groups/{groupId} {subscribers:[emails]}` bulk-adds; `DELETE` on the same path bulk-removes.
- **Webhooks are paid-plan only.** Reverse sync (unsubscribes) must poll.
- The account already holds a group "Test group (support@schedura.ai)" with the owner's own subscriber. Leave it alone.

## Design (diff-based sync, "reverse ETL" style, as Hightouch/Census do it)
We do not wire events into a dozen modules. A periodic job computes every user's desired Sender payload in **one SQL query**, compares a hash against what was last pushed, and pushes only the difference. This catches every change, including admin edits and direct DB fixes. It needs no hooks in other modules and heals itself. At most 5 minutes behind.

### Data (migration `0106_marketing_sender_sync.sql`, hand-written, idempotent, following 0105's journal pattern)
- `users.marketing_opt_out_at timestamptz NULL`: NULL means subscribed.
- `users.marketing_opt_out_source varchar(16) NULL`: one of `user` | `sender` | `admin`.
- `marketing_contacts`:
  - `user_id uuid PRIMARY KEY`, **no FK**. Rows must outlive a hard delete so the subscriber can still be removed from Sender.
  - `email varchar(255) NOT NULL`: the email as pushed to Sender. Account deletion anonymises `users.email` to `deleted+…@deleted.invalid`, so this stored copy is what deletes the right subscriber.
  - `sender_subscriber_id varchar(64)`
  - `payload_hash char(64)`
  - `status varchar(16) NOT NULL DEFAULT 'pending'`: `pending` | `synced` | `failed` | `removed`
  - `last_synced_at timestamptz`, `last_error text`, `attempts int NOT NULL DEFAULT 0`, `created_at`, `updated_at`
- `marketing_sync_runs`:
  - `id`, `kind varchar(16)` (`push` | `reverse`), `started_at`, `finished_at`
  - `status varchar(16)` (`running` | `ok` | `partial` | `failed`)
  - `pushed int`, `failed int`, `error text`

### Eligibility (who exists in Sender)
- Eligible = not deleted (`deleted_at IS NULL`, email not `@deleted.invalid`) AND email not in our `email_suppressions` (hard bounce / complaint).
- Eligible and subscribed: upsert with fields.
- Eligible and opted out (`marketing_opt_out_at` set) with an existing contact: PATCH `subscriber_status: UNSUBSCRIBED` once. **Never create** a new Sender subscriber for an opted-out user.
- No longer eligible (deleted or suppressed) with a contact not yet `removed`: DELETE from Sender using `marketing_contacts.email`, then mark `removed`.
- Email changed (`users.email` ≠ `contacts.email`, user still eligible): delete the old subscriber, then create the new one. The new one inherits opted-out status from our DB.
- **INVARIANT: our code sends `subscriber_status: ACTIVE` ONLY from the user's explicit re-opt-in endpoint.** The sync never re-subscribes anyone. Pin it with a test, and mutation-test that test.

### Payload (Sender field title, type, value)
- `firstname` = first word of `users.name`; `lastname` = the rest. Empty when null.
- Fields, all created idempotently at boot or first run by title. Cache the title → `name` map.
  - `schedura_user_id` text
  - `plan` text: free/basic/pro/max, from the user's subscription
  - `is_paid` text yes/no
  - `payment_status` text: active/past_due/canceled/none
  - `email_verified` text yes/no
  - `account_status` text: active/suspended
  - `country_code` text, ISO-2 or empty
  - `workspace_count` number: owned, non-deleted workspaces
  - `has_workspace` text yes/no
  - `signup_date` datetime
  - `last_login_date` datetime, **date granularity only** so a user who logs in many times a day causes at most one push per day. Verify the datetime format Sender accepts against the API.
- Every subscriber is added to the group **"Schedura users"** on create. The group is ensured by title and its id cached.
- `trigger_automation: false` on every call (v1). A backfill must never fire Sender automations to 1,400 people.

### Jobs
- BullMQ queue `MARKETING_SYNC`, registered in `queue/queue.module.ts` like the others.
  - Limiter: **max 50 per 60s**, leaving headroom under 60/min for reverse sync.
  - Retries with backoff. On 429, wait `Retry-After`.
  - jobId = `marketing:user:<userId>`, so the same user is never queued twice.
- Push cron, every 5 minutes: build payloads, diff hashes, enqueue changed or new users plus removals, write a `marketing_sync_runs` row.
  - Must take the same distributed-lock / worker-role guard the repo's other crons use. Find the existing pattern; never run on every replica.
  - The first run is the ~1,400-user backfill: about 28 minutes at 50/min, and that is fine.
- Reverse cron, hourly: page through `GET /subscribers`.
  - For `status.email` in (`unsubscribed`, `bounced`, `spam_reported`) whose user has `marketing_opt_out_at IS NULL`: set it to now(), source `sender`.
  - Write a run row.
- **Disabled mode:** when `SENDER_API_TOKEN` is unset, crons and processor no-op, status reports `enabled:false`, and the user toggle still writes the DB. Add the variable to `.env.example`.
  - *Amended after review:* the sync also needs an explicit `MARKETING_SYNC_ENABLED=true`. Either one missing means disabled mode. The local `.env` files hold the production token, and a local `start:dev` must never push the stale local database into the production audience. Only production sets the flag.
- Errors: log and Sentry-capture with the user id only, never the email body or token. Record `last_error` on the contact.

## API contract (frontend agents build against exactly this)

### App (`socialmedia-frontend`): authenticated user
- `GET /users/me/marketing-emails`
  - Returns `{ subscribed: boolean, updatedAt: string | null, source: 'user' | 'sender' | 'admin' | null }`.
  - `updatedAt` and `source` reflect `marketing_opt_out_at` / `_source`; both are null while the user is subscribed and has never opted out.
- `PUT /users/me/marketing-emails` with body `{ subscribed: boolean }`
  - Returns the same shape.
  - Off: sets `marketing_opt_out_at = now()`, source `user`, and enqueues an immediate Sender PATCH UNSUBSCRIBED.
  - On: clears both columns and enqueues an immediate PATCH `subscriber_status: ACTIVE`. This is the ONLY ACTIVE path; it creates the subscriber if none exists.
  - Throttled per user, like other self-service endpoints.

### Admin (`schedura-admin`): SUPER_ADMIN, same guards as the other `/admin/*` routes
- `GET /admin/marketing-sync/status` returns:
  ```ts
  {
    enabled: boolean
    lastPush: { at: string; status: 'running' | 'ok' | 'partial' | 'failed'; pushed: number; failed: number; error: string | null } | null
    lastReverse: { at: string; status: 'running' | 'ok' | 'partial' | 'failed'; pushed: number; failed: number; error: string | null } | null
    counts: { eligible: number; synced: number; pending: number; failed: number; optedOut: number; removed: number }
  }
  ```
- `POST /admin/marketing-sync/run` (202) returns `{ queued: number }`. It runs the push diff now. Audit-log it like other admin mutations.

## Out of scope (v1)
- Composing or sending campaigns from our admin panel. That happens in Sender's UI.
- Derived Sender groups, e.g. "no workspace yet". Segments on fields cover filtering.
- Open/click data back into our DB.
- Webhooks (paid plan).

## Facts established during the build (live API, 2026-12-13)
All against throwaway `sender-spike-*@schedura.ai` subscribers and `spike_*` fields and groups, each deleted afterwards (re-checked: GET returns 404).

- **Datetime format.** A `datetime` field accepts `YYYY-MM-DD` and stores it as `YYYY-MM-DD 00:00:00`. It also accepts `YYYY-MM-DD HH:MM:SS`, ISO-8601 (`2026-07-08T23:30:00Z`) and `MM/DD/YYYY`.
  - An ISO value with an offset is stored with the offset **dropped**, not converted: `2026-07-08T23:30:00+05:00` became `2026-07-08 23:30:00`.
  - An invalid value is silently ignored and the previous value kept. `2026-02-30` kept the old value with no warning. A unix timestamp kept the old value and returned `warnings: {"fields.<name>": "value is not a valid date in the accepted formats"}` on a 200.
  - An empty string (or `null`) clears the field.
  - **We send `YYYY-MM-DD`**, cut to the UTC day in SQL (`to_char` on the stored timestamp), and `''` for "never logged in".
- **Page size.** `GET /subscribers?limit=N` sets `meta.per_page` (`per_page`, `perPage` and `page_size` are ignored and leave 10). The largest page is 1000: `limit=5000` returned `per_page: 1000`. `GET /fields?limit=100` and `GET /groups?limit=100` work the same way. The reverse sync uses `limit=1000`, so 1,400 users take 2 requests.
- **Email change.** `PATCH /subscribers/{email}` and `PATCH /subscribers/{id}` with `{email: new}` both return 200 and **leave the email unchanged** (the new address is a 404). So an email change is delete + create.
- **404s.**
  - `GET` and `PATCH /subscribers/{email}` for an unknown address return 404 `{"message":"subscriber not found","success":false}`. The processor treats a 404 on UNSUBSCRIBED as done and never creates the subscriber.
  - `DELETE /subscribers` for an unknown address still returns 202.
- **Number field.** `workspace_count` sent as a JSON number is stored and read back as `"3"`.
- **Created in the account.** The 11 fields and the group "Schedura users" now exist, made by the real `SenderSetupService` bootstrap. A second run created nothing, so the bootstrap is idempotent.
- **End to end.** The processor ran against one synthetic `sender-spike-*` row, with no DB and no real user. Each step behaved as expected:
  - created with every field and the group;
  - an unchanged state made no call;
  - an empty `last_login_date` cleared the field;
  - UNSUBSCRIBED made the subscriber `unsubscribed`;
  - a later sync upsert left them `unsubscribed` (sticky);
  - the re-opt-in made them `active`;
  - an email change deleted the old subscriber and created the new one;
  - a deleted user was removed by the stored email.

## Implementation decisions (not settled above)
- **Durable re-opt-in flag** `marketing_contacts.resubscribe_requested_at`. This column is added beyond the spec's list. Only `PUT {subscribed:true}` writes it. The processor sends ACTIVE while it is set, then clears it.
  - A job's data can be lost or deduplicated, and the reverse sync would then read Sender's stale `unsubscribed` and opt the user back out. The column prevents both.
  - The reverse sync skips a contact that has the flag set. It also skips a contact synced after the run started.
  - `PUT {subscribed:false}` clears the flag.
- **Opted-out user whose email changes.** The old subscriber is deleted and the new address is **not** created. The contact becomes `removed`, holding the NEW email. "Never create for an opted-out user" wins over "the new one inherits opted-out status". Re-opting in later creates the new address.
- **Email change, Sender-side unsubscribe.** Before deleting the old subscriber, the processor GETs its status, by id when it has one. If the status is unsubscribed, bounced or spam_reported:
  - the opt-out is recorded (source `sender`; it sets only, never overwrites);
  - the old subscriber is deleted;
  - the new address is not created, and the contact becomes `removed`.

  The check is skipped when the user's own re-opt-in is pending, because that explicit choice wins.
- **Removal.**
  - **Deleted account** (`deleted_at` set, an anonymised email, or the user row gone): once Sender confirms the delete (202, or 404 meaning already gone), the `marketing_contacts` row is **deleted**. The address then survives nowhere next to the user id, per account-deletion.service.ts. With no row left, the FULL OUTER JOIN returns nothing for a hard-deleted user, and returns an ineligible user with no contact for an anonymised one, which decides `none`. Nothing is re-created.
  - **Live account** (suppressed, or the old address of an opted-out user): the row stays `removed` and holds the current email.
- **Sender ids.** The subscriber id from each create response is stored in `sender_subscriber_id`, and replaced on an email change. PATCH (UNSUBSCRIBED / ACTIVE) and the status GET use that id whenever we have it, so no email sits in a URL. The email is only a fallback. Verified live: POST returns `data.id`, and GET and PATCH by id work for both statuses.
- **Sentry breadcrumbs.** `src/instrument.ts` gained `beforeBreadcrumb`. Every breadcrumb URL and message goes through the existing scrubbing, and any `api.sender.net` URL, in breadcrumbs, spans and events alike, is cut to its origin.
- **Hashes.**
  - An opted-out contact is hashed to `sha256({unsubscribed, email})`, which ignores every field. UNSUBSCRIBED is therefore sent once, and field changes after an opt-out push nothing.
  - The reverse sync writes that hash for every user it flips, so a bounced subscriber is never PATCHed to `unsubscribed`.
- **`plan` and `is_paid`** use `entitledPlanCode`, the same rule as the limits: the subscription's plan while `active`, FREE otherwise. `past_due` therefore reads `plan=free, is_paid=no, payment_status=past_due`.
- **`payment_status` mapping.**
  - No subscription row: `none`.
  - `active`: `active`, except a FREE plan, which is `none`.
  - `past_due`, `unpaid`, `incomplete`: `past_due`.
  - `canceled`, `cancelled`, `expired`, `incomplete_expired`: `canceled`. This includes a FREE row left canceled, kept as a win-back segment.
  - Anything else (`trialing`, `paused`): `none`.
- **`country_code`** is upper-cased and sent only if it is two letters, otherwise `''`. `firstname` and `lastname` are split on whitespace.
- **Email normalisation.** The email pushed is `lower(trim(users.email))`, and the suppression lookup uses the same form.
- **jobId** is `marketing-user-<userId>`, not `marketing:user:<userId>`. BullMQ 5 allows a `:` in a custom id only when the id splits into exactly 3 parts, and its source marks that check to refuse every `:` in the next major.
- **Job options.**
  - Jobs use `removeOnComplete` / `removeOnFail: true`. A kept job with the same id would block the next sync of that user for the retention window; `last_error` keeps the failure.
  - 3 attempts, exponential backoff from 30 s.
- **Priority.** Cron jobs carry priority 10 and the user's toggle carries none. BullMQ runs jobs without a priority first, so a toggle never waits behind the backfill. The toggle also removes a waiting job of the same user before adding its own.
- **429 handling.** The client sleeps `Retry-After` (default 60 s when absent, capped at 120 s) and retries up to 3 times. The worker runs at concurrency 1, so a wait holds the whole queue, which suits an account-wide limit.
- **Error handling and retries** (amended after review).
  - A 4xx other than 404/429 is an `UnrecoverableError`. A 5xx or a network error is retried by BullMQ.
  - **A failure never advances `payload_hash`.** Only a confirmed success writes it, so an unsent change (above all an UNSUBSCRIBED) stays visible as a difference to every later run.
  - `attempts` counts consecutive failures and `last_attempt_at` records the last try. This new column is used instead of `updated_at`, which the toggle also moves.
  - **Nothing is ever dropped.** The push cron retries a failed contact on every run until it has failed 5 times in a row. After that it retries **at most once an hour** (`isBackedOff`: `last_attempt_at` within 1 h), indefinitely, for every action: upsert, unsubscribe, remove and reactivate.
  - A job from the user's own toggle is never backed off, because the processor always tries.
  - `POST /admin/marketing-sync/run` first resets `attempts` on every failed contact, so an operator can recover at once after an outage. The audit metadata records `{queued, resetFailed}`.
  - Every timeout is 15 s.
- **Sentry volume.** A contact's failure goes to Sentry only twice: on its first failure, and on the failure that crosses the 5-attempt threshold. A token outage during the backfill is therefore about 2 events per user, not one per retry. Logs still get every failure. Redaction is unchanged.
- **The processor reads current state.** The job carries only `userId`. `MarketingSyncService.syncUser` re-reads the user's current opt-out and contact state from the database when it runs (`src/marketing/sync/marketing-sync.service.ts:50`, `this.repo.loadRows(userId)`). A toggle made while that user's job is in flight is therefore healed by the next push run.
- **Redaction.** Errors carry the operation and the HTTP status. Sender's message is redacted (emails become `[email]`, the token becomes `[token]`) before `last_error`, the logs and Sentry, which also gets `setUser({id})` only.
- **Run rows.**
  - For push, `pushed` is the number of jobs enqueued and `failed` the number that could not be enqueued.
  - For reverse, `pushed` is the number of users opted out.
  - In disabled mode, neither cron writes a run row.
- **Counts.** `counts.pending` is `pending` contacts plus eligible, subscribed users with no contact yet, so it shows backfill progress. `counts.eligible` and `optedOut` count users; `synced`, `failed` and `removed` count contacts.
- **Idempotent toggle.** `PUT` with the current state changes nothing and enqueues nothing. A first opt-out keeps its timestamp and source.
- **Throttle.** `PUT /users/me/marketing-emails` allows 10 a minute per user (ThrottlerGuard with a per-user tracker). `GET` is not throttled, like `GET /users/me/preferences`.
- **Audit.** The new action `marketing_sync.run` is written with the new target type `system` (target id `marketing-sync`, metadata `{queued, resetFailed}`). Both columns are varchar, so no migration was needed.
- **Crons.**
  - The push runs every 5 minutes (`*/5 * * * *`, named `marketingSyncPush`) and the reverse hourly at minute 23 (`marketingSyncReverse`).
  - Both are covered by the existing CronLockBootstrap (Redis single-run lock) and CronRoleGate. QueueRoleGate pauses the worker on `ROLE=web`.
- **Unverified emails stay eligible.** The owner wants a "not verified yet" segment (`email_verified=no`).
- **Field bootstrap** runs lazily on the first upsert, not at boot, and is cached for 1 h per process. A field that already exists with another type is reused, with a warning.
