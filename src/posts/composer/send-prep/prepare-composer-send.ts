// Ported from socialmedia-frontend src/features/composer/api/composer.api.ts
// (`composerApi.publish` / `composerApi.schedule`),
// src/features/composer/hooks/use-schedule-draft.ts,
// src/features/composer-v2/components/composer-v2-host.tsx and
// src/features/composer-v2/lib/close-guard.ts at 919a8f5e; keep in sync.
//
// The composer prepares every publish and schedule body in two places. The
// body is BUILT through `withActiveFormatOnly` (composer-v2-host.tsx
// `onPublishNow`; close-guard.ts `draftScheduleBody`), then `composerApi`
// prepares it before it POSTs:
//
//   publish:  withResolvedVariations(withChannelMedia(withActiveFormatOnly(body)))
//   schedule: withResolvedVariations(withVariationSources(withChannelMedia(
//               withActiveFormatOnly(body))))
//
// `prepareComposerSend` is the schedule order for both. On a publish body it
// is the same result: `withVariationSources` reads only a TOP-LEVEL
// `recurrence`, which `PublishDraftDto` does not have (a publish's repeat, if
// any, sits in `schedule.recurrence`), so the step returns the body untouched.
//
// No browser-only state is read. A save (`PUT /drafts`) goes through
// `withActiveFormatOnly` alone, never through this: the braces and the shared
// media list ARE the draft.

import type { VariationSources } from '../../lib/rotating-variations';
import { withChannelMedia } from './channel-media';
import { withActiveFormatOnly } from './format-payload';
import type { ComposerSendBody } from './send-prep.types';
import {
  withResolvedVariations,
  withVariationSources,
} from './variation-picks';

/**
 * The publish/schedule body exactly as the web composer would send it:
 * only each channel's active format kept (threads composed), each channel's
 * own media copies swapped in, a rotating repeat's captions
 * recorded WITH their groups, then every channel's `{a|b}` wording resolved.
 *
 * Pure. Returns the same object when no step has anything to do, so a body
 * with nothing to strip, no copies, no groups and no rotating repeat goes out
 * byte-for-byte.
 */
export function prepareComposerSend<T extends ComposerSendBody>(
  body: T,
): T & { variationSources?: VariationSources } {
  return withResolvedVariations(
    withVariationSources(withChannelMedia(withActiveFormatOnly(body))),
  );
}
