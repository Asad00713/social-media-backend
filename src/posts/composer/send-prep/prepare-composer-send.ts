// Ported from socialmedia-frontend src/features/composer/api/composer.api.ts
// (`composerApi.publish` / `composerApi.schedule`) and
// src/features/composer/hooks/use-schedule-draft.ts at 919a8f5e; keep in sync.
//
// The composer prepares every publish and schedule body in one place before
// it POSTs it:
//
//   publish:  withResolvedVariations(withChannelMedia(body))
//   schedule: withResolvedVariations(withVariationSources(withChannelMedia(body)))
//
// `prepareComposerSend` is the schedule order for both. On a publish body it
// is the same result: `withVariationSources` reads only a TOP-LEVEL
// `recurrence`, which `PublishDraftDto` does not have (a publish's repeat, if
// any, sits in `schedule.recurrence`), so the step returns the body untouched.
//
// Not part of this step, and NOT ported yet: the composer builds the body it
// passes in through `withActiveFormatOnly`
// (`composer-v2/lib/format-payload.ts`), which drops an abandoned
// thread/poll, composes thread post 1 from the caption, and normalises
// YouTube/TikTok privacy. The input here is expected to be that body already.
//
// No browser-only state is read. A save (`PUT /drafts`) never goes through
// this: the braces and the shared media list ARE the draft.

import type { VariationSources } from '../../lib/rotating-variations';
import { withChannelMedia } from './channel-media';
import type { ComposerSendBody } from './send-prep.types';
import {
  withResolvedVariations,
  withVariationSources,
} from './variation-picks';

/**
 * The publish/schedule body exactly as the web composer would send it:
 * each channel's own media copies swapped in, a rotating repeat's captions
 * recorded WITH their groups, then every channel's `{a|b}` wording resolved.
 *
 * Pure. Returns the same object when no step has anything to do, so a body
 * with no copies, no groups and no rotating repeat goes out byte-for-byte.
 */
export function prepareComposerSend<T extends ComposerSendBody>(
  body: T,
): T & { variationSources?: VariationSources } {
  return withResolvedVariations(withVariationSources(withChannelMedia(body)));
}
