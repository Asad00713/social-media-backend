# Maestro post composing — preview card + create / schedule / publish

Status: **APPROVED — all four open questions answered 2026-12-02.** No code
written yet. Date: 2026-11-23, decisions appended 2026-12-02. Supersedes the
first (text-only) draft after the user's "preview card + channel tabs, user
decides Save/Schedule/Publish" direction.

## The vision (user's words, 2026-11-23)

Maestro should compose a post the way the Figma composer does: image chosen,
caption written, and then a **post-preview card rendered inside the Maestro
panel** — with **channel tabs** when several channels are targeted (one preview
per channel). The user decides on the card:

- **"Save"** → save as a draft **directly, no confirm** (reversible).
- **"Schedule"** → **confirm**, then schedule for the chosen time.
- **"Publish"** → **confirm**, then publish now.

Per-tool permission toggles (save / schedule / publish / message / comment on–off
in settings) are a **separate, later effort** — not this plan. This plan keeps
the existing confirm-gate behaviour (publish/schedule confirm; save doesn't).

## Why this is smaller than it looks

The preview UI already exists and is reusable (composition, not re-creation):

- `socialmedia-frontend-maestro/src/features/planner/components/post-dialog/post-preview.tsx`
  — `PostPreview` draws exactly the card the user described: a **channel-tab row**
  (platform icons, selectable) above a **single preview card** (avatar, handle,
  media, caption) for the selected channel. Figma `4513:2217`. It takes a
  `PlannerPost`, a `Map<number, Channel>`, a selected channel id, and an
  `onSelectChannel` callback.
- Per-platform preview cards also exist under
  `src/features/composer/components/previews/` (threads, pinterest, youtube,
  facebook-carousel, …) if we later want platform-accurate previews.

So the Maestro card = a wrapper around (or a close adaptation of) `PostPreview`
plus a Save / Schedule / Publish action row. No mini-composer from scratch.

## Backend (verified against code, 2026-11-23)

- `PostService.createPost(workspaceId, userId, dto, role?)`
  (`src/posts/services/post.service.ts:151`) does BOTH jobs: no `scheduledAt` →
  `draft`; with `scheduledAt` → `scheduled` (queue-limit `enforceQueueLimit`,
  past-date `assertNotInPast`, `schedulePublishJob`). Viewer role refused for
  scheduling. Channels validated against the workspace.
- `PostService.publishPost(...)` already wrapped by Maestro's `publish_post`.
- `CreatePostDto` (`src/posts/dto/post.dto.ts`): `content?`, `mediaItems?`
  (`MediaItemDto[]`), `targetChannelIds` (number-strings), `scheduledAt?` (ISO),
  `platformContent?`, `metadata?`.
- Channel ids: `list_channels` tool (`channel.tools.ts:183`) returns
  `{ id: String(ch.id), platform }`; the model resolves "Instagram" → id(s).
- Confirm gate: `confirm.ts` `isConfirmed` / `confirmCard`; every outward tool
  takes optional `confirmed`.
- Reference chips: `postReference(post)` in `post.tools.ts`.

### Tools (two, per the user's choice)

Both added to `createPostTools(...)` in `src/maestro/tools/post.tools.ts`.

1. **`create_post`** — makes a **draft**. Input: `content`, `channelIds[]`,
   `mediaUrls?[]`, `confirmed?` (unused for the no-confirm save path, but kept
   for symmetry / future permission gate). **No confirm gate** (draft is
   reversible — the user's "save directly"). Returns a result the FRONTEND turns
   into the **preview card** (see below), plus a `postReference` chip once saved.
2. **`schedule_post`** — creates a **scheduled** post. Input: `content`,
   `channelIds[]`, `scheduledAt` (future ISO), `mediaUrls?[]`, `confirmed?`.
   **Confirm gate ON** (outward). On confirm → `createPost` with `scheduledAt`.

`publish_post` already exists (confirm-gated) for the "Publish now" button's
underlying action.

Media v1: **image URLs only** (`mediaUrls` → `mediaItems` with `type:'image'`);
video / alt-text / dimensions deferred (user approved image-only v1).

### The preview-card contract (the key new piece)

The user wants the card to appear **before** the post is committed, so the model
proposes a post and the user commits it. Two shapes to decide between (open
question 1 below):

- **(A) Propose-then-commit:** `create_post` / `schedule_post` with `confirmed`
  unset returns a **`post_preview` result** (content + channelIds + media +
  intended action) that the frontend renders as the interactive card. The card's
  Save / Schedule / Publish buttons then call back — Save commits a draft (no
  confirm), Schedule/Publish go through the confirm card. This matches "user
  decides on the card".
- **(B) Commit-then-show:** the tool creates the draft immediately and returns a
  `postReference`; the card is just a rich render of the saved draft with
  action buttons to schedule/publish it.

**Recommend (A)** — it matches the user's flow (the card is where the user
decides save vs schedule vs publish; nothing is written until they click). It
needs a new result `kind:'post_preview'` the frontend recognises, and a small
amount of client state to turn the card's buttons into the right follow-up /
tool call. (B) is simpler but commits a draft the user may not want.

## Frontend

- **New component** `src/features/maestro/components/post-preview-card.tsx` —
  wraps/adapts `PostPreview` (channel tabs + per-channel preview) and adds a
  Save / Schedule / Publish action row (shadcn `Button`, Hugeicons, theme
  tokens). Schedule opens the EXISTING composer scheduler — verified exported
  2026-12-02: `SchedulePopover` in
  `src/features/composer/components/schedule-popover.tsx`, whose
  `onSchedule: (at: Date) => void` is exactly the callback this card needs (it
  also carries the presets and the 1-minute-granularity custom picker, and
  `ScheduleDialog` next to it if a modal reads better in the panel). Not a new
  date-time popover. Save = commit draft (no confirm);
  Schedule / Publish = go through Maestro's existing confirm card.
- **Wire it in `agent-message.tsx`** the way `MediaGrid` / `QuestionCard` are
  wired: when an assistant message carries a `post_preview` block, render the
  card; its buttons call `onPickFollowup(...)` or a new typed callback that
  issues the commit (mirroring how `MediaGrid`'s "Use in a post" sends a
  follow-up). Keep to "screen, not spec" — buttons drive Maestro, no direct
  post/library wiring beyond `createPost`.
- Types: extend the Maestro message content union with a `post_preview` block
  (`use-maestro-chat.ts` normaliser + `types/maestro.ts`), the same pattern the
  media grid / question card use.

## Safety / constraints (hard rules)

- **NO DB schema / NO migration** — `createPost` already writes everything.
- **No `db:push`.**
- Confirm gate stays a HARD gate for schedule/publish; save is deliberately
  gate-free (reversible), per the user.
- Pass caller **role** to `createPost` (server refuses viewer scheduling —
  defence in depth).
- Register + capability-gate the new tools in `assemble.ts` +
  `capability-gate.ts` like the other post tools (verify before building).
- **Prod-data discipline:** local backend + TEST drafts only. A scheduled test
  post gets a far-future time and is DELETED before it can fire. Never let a test
  actually publish.

## Testing

- Unit `post.tools.spec.ts` (mirror `publish_post` tests): create_post makes a
  draft; schedule_post confirm-gates and refuses a past time with a friendly
  message; viewer refused; bad channel id → `ok:false`, not a throw.
- Frontend vitest for `post-preview-card` (channel-tab switch, button-enabled
  states, Save vs Schedule vs Publish intent).
- Local live: ask Maestro to draft a post → preview card with channel tabs →
  Save (draft appears in Planner) / Schedule (confirm → scheduled, far-future,
  then delete) / Publish (confirm — only on a throwaway channel, or verify the
  confirm card and stop short of actually posting).

## Build order (once approved)

1. Backend: `create_post` + `schedule_post` tools + `post.tools.spec.ts`;
   register/gate; `npm run build` + spec green.
2. Define the `post_preview` result shape + the Maestro message block type.
3. Frontend `post-preview-card.tsx` (adapt `PostPreview` + action row) + wiring
   in `agent-message.tsx` + normaliser; vitest.
4. Local live smoke test end-to-end; delete test posts.
5. **Show the user the rendered preview card** and settle Q4 (generic vs
   per-platform previews) on what they can actually see.

## Decisions (answered by the user 2026-12-02)

1. **Propose-then-commit (A).** ✅ The card appears first and nothing is written
   until the user clicks. The card's **Save** commits the draft.

   ⚠ **And (A) must not cost the user the spoken path.** The user's words:
   *"agar wo Maestro ko kahy k itny bajy is din schedule kr do to wo kr dy"* —
   if the user TELLS Maestro a day and a time, Maestro schedules it; they are
   not forced to go back to the card and re-pick what they already said. So:
   - `schedule_post` called **with** a `scheduledAt` the user stated → the
     confirm card names that time, and on confirm it schedules. The preview card
     is shown, but its picker is pre-filled with the stated time, not a default.
   - `create_post` / `schedule_post` called with **no** time → preview card, and
     the user picks on it.
   This is the one place (A) could have quietly made the product worse, so it is
   written down rather than left to the build.

   **Owner decision 2026-12-09 (supersedes the confirm-card-always reading
   above):** the spoken path depends on the workspace's confirm-before-send
   setting.
   - Setting **OFF** + a stated day/time → `schedule_post` schedules **directly
     on the first call** — no preview, no click — and returns the scheduled
     result with the post reference (same shape as a confirmed schedule). Any
     still-open preview/confirm card for the same post is closed (superseded),
     so a later click cannot make a second post.
   - Setting **ON** + a stated time → the existing "Yes, schedule" confirm card,
     time pre-filled; nothing is written until Yes.
   - **No stated time** → preview card, as before.
   - `create_post` is unchanged: always propose-first.

   **One preview → at most one post.** Every commit path (card click, approved
   confirm card, typed "yes" → `confirmed:true`) claims the preview atomically
   (`maestroPostCommit`) before writing. A model `confirmed:true` with no open
   matching preview is refused. A newer preview supersedes older open ones
   only when it targets at least one of the same channels (a revision of the
   same post); a preview for other channels is a different post and stays
   clickable. Clicking a superseded card says "This draft was replaced by a
   newer version — use the latest card."

   **No duplicate direct schedules.** A direct schedule has no preview to
   claim, so it is refused when this chat already committed the same post at
   the same instant (written, or possibly written), or the Planner already
   has a scheduled post at that instant with the same content, channels and
   media. The reply cites the existing post when it is known.

   **An answered card never becomes a model turn.** A second answer to a
   confirm card (double click, second tab, lost race) gets a fixed reply —
   already answered / replaced by a newer version / post already created
   from this draft — and nothing runs.

2. **Reuse the existing scheduler.** ✅ `SchedulePopover`
   (`src/features/composer/components/schedule-popover.tsx`) — verified exported
   2026-12-02, `onSchedule: (at: Date) => void`. No new picker.

3. **The card's Publish uses the SAME confirm card as the tool.** ✅ One gate,
   one code path; the button is not a second, weaker door to a public post.

4. **Generic preview for v1 — DEFERRED, not decided.** The user: *"generic
   preview dekhy bager nhi bta skta me"* — they cannot judge it unseen. So the
   build order changes: render the generic `PostPreview` card first, SHOW it to
   the user, and only then decide whether per-platform previews
   (`composer/previews/*`) are needed for v1. Do not assume generic is accepted.

## Still open

- Nothing blocking the backend tools (1–3 are settled).
- **Q4 needs a look at the rendered card** before the preview layer is called
  done. Build step 3 ends with showing it, not with signing it off.

## Out of scope (separate efforts)

- **Per-tool permission toggles** (save/schedule/publish/message/comment on–off
  in settings) — the user's own "baad mein, alag effort".
- **C4 check-in** (stored, reschedulable future turn) — absent from both repos.
- **Row C multi-draft result card** (five drafts at once) — once single-post
  tools + the preview card land, the five-draft card is a follow-on.
- **Row E resume/Continue** — planned separately (see
  `docs/maestro/row-e-continue-plan.md`).
