// Ported from socialmedia-frontend src/features/composer/lib/tiktok-privacy-level.ts
// at 919a8f5e; keep in sync.
//
// Not the publisher's `tiktokPrivacyLevel` (`posts/publishers/tiktok.publisher.ts`),
// on purpose: that one still reads an old `friends` as MUTUAL_FOLLOW_FRIENDS,
// so drafts stored before keep publishing as they always did. The composer
// reads `friends` as UNCHOSEN — it was stored for both Friends and Followers —
// and never sends it, so the Checks ask again. A send body must do the same.
// The enum itself is reused from the publisher.

import {
  TIKTOK_PRIVACY_LEVELS,
  type TikTokPrivacyLevel,
} from '../../publishers/tiktok.publisher';

/** The old slugs that still name exactly one audience (`friends` does not). */
const FROM_LEGACY: Readonly<Record<string, TikTokPrivacyLevel>> = {
  public: 'PUBLIC_TO_EVERYONE',
  private: 'SELF_ONLY',
};

/** Whether a value is one of TikTok's own privacy levels. */
export function isTikTokPrivacy(value: unknown): value is TikTokPrivacyLevel {
  return (
    typeof value === 'string' &&
    (TIKTOK_PRIVACY_LEVELS as readonly string[]).includes(value)
  );
}

/**
 * A draft's TikTok privacy as TikTok's enum, or `undefined` when none is
 * chosen (or an old `friends` cannot say which one was).
 */
export function tiktokPrivacyOf(
  stored: unknown,
): TikTokPrivacyLevel | undefined {
  if (isTikTokPrivacy(stored)) return stored;
  if (typeof stored !== 'string') return undefined;
  // Own keys only: the FE's bare lookup would return Object.prototype's
  // `toString` for a stored "toString". The only deliberate difference.
  return Object.prototype.hasOwnProperty.call(FROM_LEGACY, stored)
    ? FROM_LEGACY[stored]
    : undefined;
}
