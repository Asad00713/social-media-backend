import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';

/**
 * Which networks' text may reach the model, and what each is called in the
 * prompt.
 *
 * Threads is deliberately absent: Threads data never reaches Anthropic
 * (owner rule, Threads app review). The inbox list is an ALLOW list, so a
 * network added to the Inbox later is refused here until someone adds it on
 * purpose — an unknown platform is treated exactly like Threads.
 */

/** Inbox networks whose conversations and replies may be sent to the model. */
export const INBOX_AUTOCOMPLETE_PLATFORMS: readonly SupportedPlatform[] = [
  'facebook',
  'instagram',
  'youtube',
  'bluesky',
  'mastodon',
  'twitter',
  'slack',
  'discord',
  'telegram',
  'whatsapp',
];

export function inboxPlatformAllowed(platform: string | null | undefined) {
  return (
    !!platform &&
    (INBOX_AUTOCOMPLETE_PLATFORMS as readonly string[]).includes(platform)
  );
}

const PLATFORM_NAMES: Record<string, string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  pinterest: 'Pinterest',
  twitter: 'X (Twitter)',
  linkedin: 'LinkedIn',
  threads: 'Threads',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  google_business: 'Google Business Profile',
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  reddit: 'Reddit',
};

/** The display name, or undefined for a value we do not know. */
export function platformName(platform?: string | null): string | undefined {
  return platform ? PLATFORM_NAMES[platform] : undefined;
}
