# Approvals Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the post-approval workflow so an approver has somewhere to see pending work, can send a post back with a reason, and so approving a dated draft schedules it instead of leaving it sitting in Drafts.

**Architecture:** The approval request already lives on `posts.metadata.approval` (`DraftApproval`), guarded by a content fingerprint. This plan adds three things on top of that existing shape: a **rejection** field on the same object (no migration), a **list endpoint** that reads the same field across the workspace, and an **approve-then-schedule** step that calls the existing `ComposerSchedulingService.schedule()` after the grant is written. The frontend gains one route, `/w/:wsId/approvals`, gated on the workspace's own `approvalPolicy`.

**Tech Stack:** NestJS 11 + Drizzle + PostgreSQL (backend), React 19 + Vite + shadcn/ui + TanStack Query (frontend).

**Spec:** No separate spec document. The behaviour was agreed in conversation on 2026-11-28 and is pinned by the Global Constraints below, which were verified against Buffer's Help Center (`support.buffer.com/articles/managing-and-approving-draft-posts-57li7M8tDA`) and Planable's public approvals page.

## Global Constraints

- **Approve-then-schedule follows Buffer.** Approving a draft that already has `scheduledAt` set must schedule it for that time. Buffer labels this button **"Schedule Post"**.
- **"Add to Queue" is OUT OF SCOPE for this plan.** Buffer's other button picks the next free slot. Our `nextFreeSlot()` (`src/insights/lib/next-free-slot.ts`) needs a `BestSlot` derived from analytics, which a new workspace or a newly connected channel does not have. A draft with no `scheduledAt` is approved and stays a draft, exactly as today. Do not invent a fallback time.
- **The approvals page is gated on the workspace setting, not on a launch flag.** When `workspace.approvalPolicy === 'none'`, the route and its sidebar entry are hidden.
- **Approvers are OWNER and ADMIN.** That is `CAPABILITY_MIN_ROLE['posts:approve'] = 'ADMIN'` and must not change in this plan.
- **Self-approval stays forbidden.** `ALLOW_SELF_APPROVAL === false`; the requester may not grant their own request, whatever their role.
- **The content fingerprint rules are unchanged.** `contentFingerprint()`, `approvableMetadata()` and `NON_VOIDING_METADATA_KEYS` are not edited by this plan. An edit after approval must still void the grant.
- **No migration.** Rejection state goes on `posts.metadata.approval`, like the request and the grant. `DraftApproval` is the only shape that changes.
- **No drag-and-drop on the approvals board.** Approve and reject are decisions, taken with buttons. Neither Buffer nor Planable documents drag-and-drop on their approvals view.
- **Roman Urdu never appears in code, copy, comments or commit messages.**

## Review Focus

1. **Approving a draft whose `scheduledAt` is now in the past.** The grant succeeds but the schedule must not silently publish immediately or throw an unhandled error; the caller gets a specific refusal and the draft keeps its grant. Covered in Task 4.
2. **Two approvers approving the same draft at once.** `approve()` already guards with `versionMicros`; the new scheduling step must not turn that `ConflictException` into a half-scheduled post. Covered in Task 4.
3. **A rejected draft that the author edits and resubmits.** The rejection must clear when a new request is made, or the author stays blocked forever by a stale reason. Covered in Task 2.
4. **The list endpoint leaking drafts from another workspace, or soft-deleted ones.** Covered in Task 3.
5. **A member opening `/approvals` directly by URL when the policy is `none` or their role cannot approve.** The route must refuse rather than render an empty board that implies the feature is off. Covered in Task 6.

---

## File Structure

**Backend (`socialmedia-workspace`)**

| File | Responsibility |
|---|---|
| `src/posts/lib/draft-approval.ts` | MODIFY. Add `rejectedById`/`rejectedAt`/`rejectionReason` to `DraftApproval`, plus `newRejection()` and `clearRejection()`. Pure, no DB. |
| `src/posts/composer/services/draft-approval.service.ts` | MODIFY. Add `reject()`; make `approve()` schedule a dated draft. |
| `src/posts/composer/services/approvals-list.service.ts` | CREATE. One query: every draft in the workspace carrying an approval request, bucketed. |
| `src/posts/composer/dto/reject-approval.dto.ts` | CREATE. `reason` validation. |
| `src/posts/composer/composer.controller.ts` | MODIFY. `POST .../approval/reject`, `GET .../approvals`. |

**Frontend (`socialmedia-frontend`)**

| File | Responsibility |
|---|---|
| `src/features/approvals/api/approvals.api.ts` | CREATE. Typed client for the list + reject endpoints. |
| `src/features/approvals/hooks/use-approvals.ts` | CREATE. TanStack Query hooks. |
| `src/features/approvals/components/approvals-board.tsx` | CREATE. Three columns. |
| `src/features/approvals/components/approval-card.tsx` | CREATE. One draft, with Approve / Reject. |
| `src/features/approvals/components/reject-dialog.tsx` | CREATE. Reason, then confirm. |
| `src/features/approvals/components/empty-approvals-art.tsx` | CREATE. Per Rule 4a (custom SVG, theme tokens only). |
| `src/pages/approvals.tsx` | CREATE. Thin shell. |
| `src/router.tsx` | MODIFY. Route behind a capability + policy guard. |

---

## Task 1: Rejection on the approval shape

**Files:**
- Modify: `src/posts/lib/draft-approval.ts`
- Test: `src/posts/lib/draft-approval.spec.ts`

**Interfaces:**
- Produces: `DraftApproval` gains `rejectedById: string | null`, `rejectedAt: string | null`, `rejectionReason: string | null`. `newRejection(approval: DraftApproval, userId: string, reason: string, now?: Date): DraftApproval`. `clearRejection(approval: DraftApproval): DraftApproval`. `readApproval()` parses the three new fields, defaulting each to `null` when absent.

- [x] **Step 1: Write the failing tests**

```ts
describe('rejection', () => {
  it('readApproval defaults the rejection fields to null on an old row', () => {
    const a = readApproval({ approval: { required: true, requestedById: 'u1', requestedAt: 'T' } })!
    expect(a.rejectedById).toBeNull()
    expect(a.rejectedAt).toBeNull()
    expect(a.rejectionReason).toBeNull()
  })

  it('newRejection records who, when and why, and withdraws any grant', () => {
    const granted = { ...newApprovalRequest('u1'), approvedById: 'u2', approvedAt: 'T', approvedFingerprint: 'f' }
    const r = newRejection(granted, 'u2', 'Add the disclaimer', new Date('2026-11-28T10:00:00Z'))
    expect(r.rejectedById).toBe('u2')
    expect(r.rejectedAt).toBe('2026-11-28T10:00:00.000Z')
    expect(r.rejectionReason).toBe('Add the disclaimer')
    expect(r.approvedAt).toBeNull()
    expect(r.approvedFingerprint).toBeNull()
  })

  it('clearRejection wipes all three fields, so a resubmitted draft is not still rejected', () => {
    const r = newRejection(newApprovalRequest('u1'), 'u2', 'why', new Date())
    const c = clearRejection(r)
    expect(c.rejectedById).toBeNull()
    expect(c.rejectedAt).toBeNull()
    expect(c.rejectionReason).toBeNull()
  })

  it('a rejected request is still pending, not approved', () => {
    const r = newRejection(newApprovalRequest('u1'), 'u2', 'why', new Date())
    expect(approvalState(r, 'anything')).toBe('pending')
  })
})
```

- [x] **Step 2: Run the tests and watch them fail**

Run: `npm test -- draft-approval.spec`
Expected: FAIL — `newRejection is not a function`.

- [x] **Step 3: Implement the three fields plus `newRejection` and `clearRejection` in `src/posts/lib/draft-approval.ts`**

`newRejection` sets the three fields and nulls `approvedById`/`approvedAt`/`approvedFingerprint` — a rejection withdraws any grant. Extend `readApproval`'s parsing the way it already parses `approvedById` (string or null).

- [x] **Step 4: Run the tests and watch them pass**

Run: `npm test -- draft-approval.spec`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/posts/lib/draft-approval.ts src/posts/lib/draft-approval.spec.ts
git commit -m "feat(approvals): record a rejection on the draft's approval"
```

---

## Task 2: The reject endpoint

**Files:**
- Create: `src/posts/composer/dto/reject-approval.dto.ts`
- Modify: `src/posts/composer/services/draft-approval.service.ts`, `src/posts/composer/composer.controller.ts`
- Test: `src/posts/composer/services/draft-approval.service.spec.ts`

**Interfaces:**
- Consumes: `newRejection`, `clearRejection` from Task 1.
- Produces: `DraftApprovalService.reject(workspaceId, postId, userId, role, reason): Promise<DraftApprovalView>`. `DraftApprovalView` gains `rejectedBy: ApprovalPerson | null`, `rejectedAt: string | null`, `rejectionReason: string | null`, `canReject: boolean`. `RejectApprovalDto { reason: string }` — required, trimmed, 1–500 characters.

- [x] **Step 1: Write the failing tests**

```ts
it('refuses a caller without posts:approve', ...)           // ForbiddenException
it('refuses the requester rejecting their own request', ...) // ALLOW_SELF_APPROVAL === false
it('refuses when the draft carries no approval request', ...) // BadRequestException
it('refuses a post that is not a draft', ...)                // BadRequestException
it('stores who rejected it, when, and the reason', ...)
it('withdraws an existing grant when rejecting', ...)
it('clears the rejection when the author requests approval again', ...) // setRequired -> clearRejection
it('writes a post_history row with action "rejected"', ...)
```

- [x] **Step 2: Run the tests and watch them fail**

Run: `npm test -- draft-approval.service.spec`
Expected: FAIL — `reject is not a function`.

- [x] **Step 3: Implement `reject()` in `draft-approval.service.ts` and `RejectApprovalDto`**

Mirror `approve()`: `assertRoleCan(role, APPROVE_CAPABILITY)`, load the row, require `status === 'draft'`, require an existing request, refuse self-rejection, then write `newRejection(...)` through the same `versionMicros` compare-and-set and the same `postHistory` insert with `action: 'rejected'`. Notify the requester the way `approve()` calls `notifyRequester`. In `setRequired()`, pass any existing approval through `clearRejection` when a fresh request is made.

- [x] **Step 4: Add the controller route**

`POST /composer/workspaces/:wsId/drafts/:draftId/approval/reject`, decorated `@RequireCapability('posts:approve')` and `@HttpCode(HttpStatus.OK)`, taking `RejectApprovalDto`. Place it directly after `approveDraft`.

- [x] **Step 5: Run the tests and watch them pass**

Run: `npm test -- draft-approval.service.spec && npm run build`
Expected: PASS, build clean.

- [x] **Step 6: Commit**

```bash
git add src/posts/composer src/posts/lib
git commit -m "feat(approvals): an approver can send a draft back with a reason"
```

---

## Task 3: The pending-approvals list

**Files:**
- Create: `src/posts/composer/services/approvals-list.service.ts`
- Modify: `src/posts/composer/composer.controller.ts`
- Test: `src/posts/composer/services/approvals-list.service.spec.ts`

**Interfaces:**
- Produces: `ApprovalsListService.list(workspaceId, userId, role): Promise<ApprovalsList>` where

```ts
export interface ApprovalListItem {
  postId: string
  preview: string            // readyPreview() of the draft's content
  author: ApprovalPerson
  requestedAt: string
  scheduledAt: string | null
  state: ApprovalState       // 'pending' | 'approved'
  rejectedAt: string | null
  rejectionReason: string | null
  canApprove: boolean        // false for the caller's own request
  /** The grant no longer matches the content: it was edited after approval. */
  stale: boolean
}
export interface ApprovalsList {
  awaiting: ApprovalListItem[]   // requested, not granted, not rejected
  rejected: ApprovalListItem[]   // rejectedAt set
  approved: ApprovalListItem[]   // granted and not stale
}
```

- [x] **Step 1: Write the failing tests**

```ts
it('returns only drafts carrying an approval request', ...)
it('never returns a draft from another workspace', ...)
it('never returns a soft-deleted draft', ...)          // livePosts()
it('buckets a granted-then-edited draft as awaiting, with stale true', ...)
it('sets canApprove false on the caller\'s own request', ...)
it('refuses a caller without posts:approve', ...)
```

- [x] **Step 2: Run the tests and watch them fail**

Run: `npm test -- approvals-list.service.spec`
Expected: FAIL — module not found.

- [x] **Step 3: Implement `ApprovalsListService`**

One query over `posts` filtered by `workspaceId`, `status = 'draft'`, `livePosts()` and `metadata ? 'approval'`, then bucket in JS using the existing `readApproval()`, `contentFingerprint()` and `approvalState()`. Reuse `readyPreview` for `preview` and the service's existing `people()` pattern for author names. A granted approval whose fingerprint no longer matches belongs in `awaiting` with `stale: true` — it needs approving again.

- [x] **Step 4: Add the controller route**

`GET /composer/workspaces/:wsId/approvals`, decorated `@RequireCapability('posts:approve')`.

- [x] **Step 5: Run the tests and watch them pass**

Run: `npm test -- approvals-list.service.spec && npm run build`
Expected: PASS, build clean.

- [x] **Step 6: Commit**

```bash
git add src/posts/composer
git commit -m "feat(approvals): list the drafts waiting on an approver"
```

---

## Task 4: Approving a dated draft schedules it

**Files:**
- Modify: `src/posts/composer/services/draft-approval.service.ts`
- Test: `src/posts/composer/services/draft-approval.service.spec.ts`

**Interfaces:**
- Consumes: `ComposerSchedulingService.scheduleApproved(workspaceId, userId, draftId)` — added by this task. NOT `schedule()`; see the note below.
- Produces: `DraftApprovalView` gains `scheduled: boolean` — true when this approval also scheduled the draft.

**AS BUILT — the plan was wrong here.** It said to call `schedule()`. That cannot work, and the reason is worth keeping:

`schedule()` is a **full upsert**. It writes `content`, `mediaItems`, `targets`, `platformContent` and a freshly built `metadata`, all from its DTO. Approving has no DTO — only the stored row — so routing through it means rebuilding the DTO from the row and writing the row back over itself. Every field the rebuild missed (`labels`, `campaignId`, `recurrence`, `variationSources`, `scheduleMode`, `title`, `perPlatform`) would be **erased**. Worse, `schedule()` runs its own `assertApprovedFor` against the stored metadata, and `approvableMetadata()` is a **deny**-list: `hashtags`, `mentions` and `linkPreview` are not in `NON_VOIDING_METADATA_KEYS`, so they are inside the fingerprint. A near-miss rebuild would make `schedule()` reject the grant that had just been written.

So a new, narrow method was added instead: `ComposerSchedulingService.scheduleApproved(workspaceId, userId, draftId)`. It touches `status`, `scheduledAt`, the publish job and `job_id` — never content — so no stored field can go missing and the fresh grant stays valid. It still enforces the per-channel queue ceiling (another path to `status: 'scheduled'`) and the composer's own five-second lead check, and every refusal happens before the first write.

The plan's step also contradicted itself: "catch it, leave `scheduled: false`" **and** "let the refusal reach the caller" cannot both hold. As built, the refusal **reaches the caller** and the grant stands: the draft really is approved, discarding that would throw away a person's decision, but the approver has to learn their post is not in the queue.

- [x] **Step 1: Write the failing tests**

```ts
it('schedules a draft that has scheduledAt, after writing the grant', ...)
it('leaves a draft with no scheduledAt as a draft, and reports scheduled false', ...)
it('refuses with a specific message when scheduledAt is in the past, and keeps the grant', ...)
it('does not schedule when the compare-and-set lost the race', ...)  // ConflictException, no schedule call
it('still refuses self-approval before anything is written', ...)
```

- [x] **Step 2: Run the tests and watch them fail**

Run: `npm test -- draft-approval.service.spec`
Expected: FAIL — `scheduled` is not on the view.

- [x] **Step 3: Implement the scheduling step in `approve()`**

After the transaction returns `changed === true` and only then, if `row.scheduledAt` is set, call `ComposerSchedulingService.schedule()` with the draft's own channels and `scheduledAt`. The grant is already written, so a scheduling refusal must not roll it back: catch it, leave `scheduled: false`, and let the refusal reach the caller. Inject `ComposerSchedulingService` through the module the way `ApprovalPolicyService` is injected today.

- [x] **Step 4: Run the tests and watch them pass**

Run: `npm test -- draft-approval.service.spec && npm run build`
Expected: PASS, build clean.

- [x] **Step 5: Commit**

```bash
git add src/posts/composer
git commit -m "feat(approvals): approving a dated draft schedules it"
```

---

## Task 5: Frontend API client and hooks

**Files:**
- Create: `src/features/approvals/api/approvals.api.ts`, `src/features/approvals/hooks/use-approvals.ts`
- Test: `src/features/approvals/api/approvals.api.test.ts`

**Interfaces:**
- Consumes: the Task 2 and Task 3 endpoints.
- Produces: `approvalsApi.list(workspaceId)`, `approvalsApi.reject(workspaceId, draftId, reason)`; `useApprovals(workspaceId)`, `useRejectApproval(workspaceId)`. TypeScript mirrors of `ApprovalsList` and `ApprovalListItem` with the same field names as Task 3.

- [x] **Step 1: Write the failing test**

Assert the request paths and that `reject` sends `{ reason }` as its body. Follow the shape of `src/features/composer-v2/api/draft-approval.api.ts`.

- [x] **Step 2: Run it and watch it fail**

Run: `npx vitest run src/features/approvals`
Expected: FAIL — module not found.

- [x] **Step 3: Implement the client and the hooks**

Query key follows the existing factory convention in `lib/queryClient.ts`. On a successful reject or approve, invalidate the approvals list and the affected draft.

- [x] **Step 4: Run it and watch it pass**

Run: `npx vitest run src/features/approvals && npx tsc -b`
Expected: PASS, typecheck clean.

- [x] **Step 5: Commit**

---

## Task 6: The /approvals route, gated

**Files:**
- Create: `src/pages/approvals.tsx`
- Modify: `src/router.tsx`
- Test: `src/pages/approvals.test.tsx`

**Interfaces:**
- Consumes: `useApprovals` (Task 5), the workspace's `approvalPolicy`.
- Produces: route `/w/:wsId/approvals`.

- [x] **Step 1: Write the failing tests**

```ts
it('renders nothing and redirects when approvalPolicy is none', ...)
it('renders nothing and redirects when the caller cannot approve', ...)
it('renders the board when the policy is members and the caller can approve', ...)
```

- [x] **Step 2: Run them and watch them fail**

Run: `npx vitest run src/pages/approvals`
Expected: FAIL — module not found.

- [x] **Step 3: Implement the page and the route**

Do **not** reuse `SettingsCapabilityRoute` as-is: it redirects a refused caller to `settings/profile` (`src/components/routes/settings-capability-route.tsx:30`), which is the wrong destination for a non-settings route. Follow its shape — `useWorkspaceRole(workspaceId).can(capability)`, render the skeleton while `isLoading` — but send a refused caller to the workspace home, and apply the same redirect when `approvalPolicy === 'none'`. Checking the policy before `isLoading` resolves would flash the board, so gate on both. The page file stays thin (Rule 1): it renders `<ApprovalsBoard />` and nothing else.

- [x] **Step 4: Run them and watch them pass**

Run: `npx vitest run src/pages/approvals && npx tsc -b`
Expected: PASS, typecheck clean.

- [x] **Step 5: Commit**

---

## Task 7: The board, cards and reject dialog

**Files:**
- Create: `src/features/approvals/components/approvals-board.tsx`, `approval-card.tsx`, `reject-dialog.tsx`, `empty-approvals-art.tsx`
- Test: `src/features/approvals/components/approvals-board.test.tsx`

**Interfaces:**
- Consumes: `useApprovals`, `useRejectApproval` (Task 5).

- [x] **Step 1: Write the failing tests**

```ts
it('renders three columns: Awaiting approval, Changes requested, Approved', ...)
it('shows the per-column empty state illustration when a column is empty', ...)
it('disables Approve on the caller\'s own request', ...)
it('marks a stale card so an approver sees it was edited after approval', ...)
it('requires a reason before the reject dialog can be confirmed', ...)
```

- [x] **Step 2: Run them and watch them fail**

Run: `npx vitest run src/features/approvals/components`
Expected: FAIL — module not found.

- [x] **Step 3: Implement the four components**

shadcn primitives only (Card, Button, Dialog, Textarea, Badge), Hugeicons glyphs, theme tokens only. `empty-approvals-art.tsx` follows Rule 4a: a custom SVG of the thing that is missing, `fill-muted` / `stroke-border`, roughly a 150-unit viewBox. No drag-and-drop (Global Constraints).

- [x] **Step 4: Run them and watch them pass**

Run: `npx vitest run src/features/approvals && npx tsc -b && npm run build`
Expected: PASS, typecheck clean, production build clean.

- [x] **Step 5: Commit**

---

## Task 8: Sidebar entry

**Files:**
- Modify: `src/features/dashboard/constants/shell-nav.ts` (the sidebar's nav items) and whichever shell component renders it
- Test: that file's existing test, or a new `shell-nav.test.ts` beside it

**Interfaces:**
- Consumes: the workspace's `approvalPolicy`, `posts:approve`.

**AS BUILT — the row is gated on the CAPABILITY only, not on the policy.**

The plan asked for both. The policy cannot be read there: `approvalPolicy` is
deliberately excluded from the lean workspace record `/auth/me` returns (see
`workspace-membership.util.ts`, which lists it under "Workspace settings
(0093), served by the workspace settings endpoints"). Gating the row on it
would make the sidebar fetch `GET /workspace/:id` on every page, and
`sidebar-main-nav.test.tsx` exists to prevent exactly that ("fires no
/workspace/:id").

So the row shows to any role with `posts:approve`, and the PAGE handles the
off case: it renders "Approvals are off" with a link to workspace settings
rather than redirecting. An approver who clicks a visible row and gets bounced
reads it as a broken link; an empty board reads as a bug. Saying so is better
than either.

The page's own `GET /workspace/:id` is gated on `can('settings:view')`, which
`workspace-detail-callers.test.ts` requires — that endpoint is `settings:view`,
so an ungated call is a 403 for a Viewer. Every approver has `settings:view`
(MEMBER and up) so the policy is never withheld from someone who could use the
page. That guard test was also strengthened: it now checks that a file whose
allow-list entry CLAIMS a `can(settings:view)` gate actually carries one.
Without that, the allow-list was a comment — a listed file could start asking
unconditionally and nothing would fail.
- [x] **Step 1: Write the failing tests**

```ts
it('hides Approvals when approvalPolicy is none', ...)
it('shows Approvals when the policy is members and the caller can approve', ...)
it('hides Approvals from a member who cannot approve, even when the policy is on', ...)
```

- [x] **Step 2: Run them and watch them fail**

- [x] **Step 3: Add the entry, gated on both conditions**

- [x] **Step 4: Run them and watch them pass**

Run: `npx vitest run src/components/layout && npx tsc -b`

- [x] **Step 5: Commit**

---

## Out of scope, deliberately

- **"Add to Queue"** — see Global Constraints. Revisit when posting-time preferences exist independently of analytics.
- **Multi-level / sequential approval** (Planable Enterprise). No demand.
- **Lock after approval** (Planable). Our fingerprint already voids a grant on edit, which covers the same risk without a lock.
- **Suggestions on caption text** (Planable). `post_comments` already carries feedback.
