// The WhatsApp template send contract: spec §5.10. Type-only module.
// Mirrors the FE send types (socialmedia-frontend src/features/whatsapp-templates); change both together.

import type { TimelineTemplate } from '../../inbox/conversations/dto/contract';
import type { PreviewModel, TemplateLanguage } from './template-api.types';
import type { TemplateSpec, TemplateType } from './template-spec.types';

/**
 * What a client sends with a template: concrete values, already resolved from
 * Fill-from (contact first name, phone, "Same as", the template file, a saved
 * place). The server never resolves mappings; it builds Meta's `components`
 * from the stored template and slots these values in.
 */
export interface TemplateSendValues {
  header?:
    | { text: string } // TEXT header with a variable (fallback; `variables` HEADER wins)
    | { media: { link: string; filename?: string } } // IMAGE / VIDEO / DOCUMENT
    | {
        location: {
          latitude: number;
          longitude: number;
          name: string;
          address: string;
        };
      };
  variables: {
    component: 'HEADER' | 'BODY' | 'BUTTON' | 'CARD_BODY' | 'CARD_BUTTON';
    key: string;
    buttonIndex?: number;
    cardIndex?: number;
    value: string;
  }[];
  copyCode?: string;
  cards?: { cardIndex: number; media: { link: string } }[];
  ltoExpiresAt?: string; // ISO; LTO templates only
}

/** `inbox_items.metadata.template`: the template as it was sent. */
export interface TemplateMessageMeta extends TimelineTemplate {
  language: string;
}

/** One row of the Inbox picker: one per (name, language); AUTHENTICATION excluded. */
export interface PickerItem extends TemplateLanguage {
  name: string;
  type: TemplateType;
  spec: TemplateSpec | null;
  preview: PreviewModel;
  needsInput: number; // count of 'ask' values the agent must fill (0 → Send right away)
  lastSentToContactAt: string | null;
  line: string; // the row's second line, server-rendered (spec F2)
}

/** `GET /inbox/workspaces/:ws/dms/:threadKey/whatsapp-templates` (spec 5.10). */
export interface PickerResponse {
  contact: {
    firstName: string;
    phone: string;
    lastTemplateLanguage: string | null;
  };
  groups: {
    usedWithContact: PickerItem[];
    ready: PickerItem[];
    waiting: PickerItem[];
    cantSend: PickerItem[];
  };
  libraryCounts: { drafts: number; rejected: number };
}
