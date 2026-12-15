import type { NotificationPriority } from '../../drizzle/schema/notifications.schema';
import { rejectionLabel } from './template-status';

export type TemplateNotifyEvent =
  | 'APPROVED'
  | 'REJECTED'
  | 'PAUSED'
  | 'DISABLED'
  | 'RECATEGORISED';

export interface TemplateNotificationCopyInput {
  event: TemplateNotifyEvent;
  name: string;
  /** The language code; the frontend renders its own label from metadata. */
  language: string;
  origin: { contactName: string } | null;
  /** Another language of this template that was already active. */
  otherActiveLanguage: string | null;
  /** `rejection_info.reason`: Meta's own sentence. */
  rejectionText: string | null;
  /** The reason code (`rejected_reason`), used when there is no sentence. */
  rejectionReason: string | null;
  pauseReason: string | null;
  newCategory: string | null;
}

export interface TemplateNotificationCopy {
  title: string;
  message: string;
  priority: NotificationPriority;
}

const NO_REASON = 'Meta didn’t say why';
const PAUSE_HOURS: Record<string, number> = {
  FIRST_PAUSE: 3,
  SECOND_PAUSE: 6,
};

/** `MARKETING` -> `Marketing`. */
function titleCase(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/**
 * The stored title and message of a template notification (spec 5.15). The
 * frontend renders its own copy from the metadata; this text serves email and
 * other clients. Rejected, paused and disabled are `high`, the rest `medium`.
 */
export function templateNotificationCopy(
  i: TemplateNotificationCopyInput,
): TemplateNotificationCopy {
  switch (i.event) {
    case 'APPROVED':
      if (i.origin) {
        return {
          title: `${i.name} is approved`,
          message: `Made in ${i.origin.contactName}’s chat`,
          priority: 'medium',
        };
      }
      if (i.otherActiveLanguage) {
        return {
          title: `${i.name} · ${i.language} is approved`,
          message: `${i.otherActiveLanguage} was already active`,
          priority: 'medium',
        };
      }
      return {
        title: `${i.name} is approved`,
        message: 'Ready to send from Inbox',
        priority: 'medium',
      };
    case 'REJECTED':
      return {
        title: `${i.name} was rejected`,
        message:
          i.rejectionText?.trim() ||
          rejectionLabel(i.rejectionReason) ||
          NO_REASON,
        priority: 'high',
      };
    case 'PAUSED': {
      if (i.pauseReason === 'RATE_LIMITING_PAUSE') {
        return {
          title: `${i.name} is paused`,
          message: 'Meta paused it to pace delivery.',
          priority: 'high',
        };
      }
      const hours = i.pauseReason ? PAUSE_HOURS[i.pauseReason] : undefined;
      return {
        // No known pause length: say so without inventing one.
        title: hours
          ? `${i.name} is paused for ${hours} hours`
          : `${i.name} is paused`,
        message: 'Quality is low: people blocked or reported it',
        priority: 'high',
      };
    }
    case 'DISABLED':
      return {
        title: `${i.name} is disabled`,
        message: 'Quality stayed low. Edit it and resubmit.',
        priority: 'high',
      };
    case 'RECATEGORISED': {
      const category = i.newCategory ? titleCase(i.newCategory) : null;
      return {
        title: category
          ? `Meta moved ${i.name} to ${category}`
          : `Meta moved ${i.name} to a new category`,
        message:
          i.newCategory?.toUpperCase() === 'MARKETING'
            ? 'Marketing messages are priced differently and have their own limits.'
            : `${category ?? 'Its new category'} messages are priced differently.`,
        priority: 'medium',
      };
    }
  }
}
