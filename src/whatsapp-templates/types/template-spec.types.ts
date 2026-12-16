// The template contract core: spec §4 of the WhatsApp templates developer spec.
// Mirrors socialmedia-frontend src/features/whatsapp-templates/types/template-spec.ts; change both together.
//
// Type-only module (no runtime code), so the Drizzle schema can import it without a cycle.

export type TemplateCategory = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
export type TemplateType =
  | 'DEFAULT'
  | 'CATALOG'
  | 'FLOW'
  | 'CALL_PERMISSION'
  | 'CAROUSEL'
  | 'OTP'
  | 'OTHER';
// Allowed pairs (anything else → 422 VALIDATION_FAILED path "type"):
// MARKETING: DEFAULT, CATALOG, FLOW, CALL_PERMISSION, CAROUSEL
// UTILITY: DEFAULT, FLOW, CALL_PERMISSION
// AUTHENTICATION: OTP
// OTHER: read-only (synced from Meta, not buildable)

export type ParameterFormat = 'POSITIONAL' | 'NAMED';

/** Where a sample file lives. Header samples go to Meta only at submit (§5.7). */
export type MediaRef =
  | {
      source: 'library';
      mediaItemId: string;
      url: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      width?: number;
      height?: number;
      durationSec?: number;
      pageCount?: number;
      folderName?: string | null;
    }
  | {
      source: 'upload';
      r2Key: string;
      url: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      width?: number;
      height?: number;
      durationSec?: number;
      pageCount?: number;
    }
  | { source: 'meta'; url: string }; // synced template whose sample we only know as Meta's URL

export type HeaderSpec =
  | { format: 'TEXT'; text: string }
  | {
      format: 'IMAGE' | 'VIDEO' | 'DOCUMENT';
      sample: MediaRef | null;
      whenSending: 'template_file' | 'ask';
    }
  | {
      format: 'LOCATION';
      whenSending: { kind: 'ask' } | { kind: 'place'; placeId: string };
    };

export type ButtonSpec =
  | { type: 'QUICK_REPLY'; text: string }
  | { type: 'URL'; text: string; url: string; urlType: 'STATIC' | 'DYNAMIC' } // DYNAMIC: url ends with {{1}}
  | { type: 'PHONE_NUMBER'; text: string; phoneNumber: string } // E.164, "+15550134"
  // not in spec §4: `whenSending` is the §6.4 "COPY_CODE sends" choice; absent = 'template_code'.
  | {
      type: 'COPY_CODE';
      example: string;
      whenSending?: 'template_code' | 'ask';
    } // label fixed by Meta
  | { type: 'VOICE_CALL'; text: string; activeForDays: number | null } // 1–14; null = Meta default (7)
  | {
      type: 'FLOW';
      text: string;
      flowId: string;
      flowName: string;
      icon: 'DEFAULT' | 'DOCUMENT' | 'PROMOTION' | 'REVIEW';
    }
  | { type: 'CATALOG'; text: 'View catalog' }
  | { type: 'MPM'; text: 'View items' }
  | { type: 'SHARE_CONTACT'; text: string }; // gated by live test L8

export type FillFrom =
  | { kind: 'contact.first_name' }
  | { kind: 'contact.phone' }
  | { kind: 'ask' }
  | { kind: 'same_as'; component: 'BODY' | 'HEADER'; key: string }; // URL suffix "Same as {{2}}"

/** One variable occurrence. Positional numbering is per component, as at Meta. */
export interface VariableSpec {
  component: 'HEADER' | 'BODY' | 'BUTTON' | 'CARD_BODY' | 'CARD_BUTTON';
  key: string; // '1', '2' … or 'first_name'
  buttonIndex?: number; // BUTTON / CARD_BUTTON: index within the button list
  cardIndex?: number; // CARD_*: 0-based
  sample: string; // for Meta's review; never sent
  fillFrom: FillFrom;
}

export interface CardSpec {
  header: {
    format: 'IMAGE' | 'VIDEO';
    sample: MediaRef | null;
    whenSending: 'template_file' | 'ask';
  };
  body: { text: string } | null;
  buttons: ButtonSpec[]; // QUICK_REPLY | URL | PHONE_NUMBER only; ≤ 2
}

export interface OtpSpec {
  deliveryType: 'ZERO_TAP' | 'ONE_TAP' | 'COPY_CODE';
  supportedApps: { packageName: string; signatureHash: string }[]; // required for ONE_TAP/ZERO_TAP, ≤ 5
  zeroTapTermsAccepted: boolean;
  addSecurityRecommendation: boolean;
  codeExpirationMinutes: number | null; // null = "Add an expiry time" unticked
  buttonText: string; // COPY_CODE: "Copy code"; ONE_TAP/ZERO_TAP: autofill text, "Autofill"
}

export interface TemplateSpec {
  version: 1;
  category: TemplateCategory;
  type: TemplateType;
  parameterFormat: ParameterFormat;
  header: HeaderSpec | null; // never for CATALOG (CATALOG format), CAROUSEL, OTP; TEXT only for MPM
  body: { text: string }; // OTP: ignored (Meta's fixed text)
  footer: { text: string } | null; // never for CAROUSEL, OTP
  buttons: ButtonSpec[];
  variables: VariableSpec[]; // derived from the texts; the editor keeps it in step
  carousel: { cards: CardSpec[] } | null; // CAROUSEL only
  catalog: { format: 'CATALOG' | 'MPM' } | null;
  callPermission: boolean; // CALL_PERMISSION only (component call_permission_request)
  otp: OtpSpec | null; // OTP only
  ttlSeconds: number | null; // UTILITY (optional), AUTHENTICATION (default 600); never MARKETING
  categoryHintDismissedFor: string | null; // hash of the body when "Keep Utility" was pressed (C6a)
}

/** Meta's own quality value, as stored in `whatsapp_message_templates.quality_score`.
 *  The API's `Quality` (template-api.types.ts) is the lowercase UI form of this. */
export type MetaQualityScore = 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';

/** Where a template came from when it was made from a chat (lane G). Stored in
 *  `whatsapp_message_templates.origin`; the read API sends it without `inboxItemId`. */
export type TemplateOrigin = {
  kind: 'inbox_reply';
  threadKey: string;
  inboxItemId: string | null;
  contactName: string;
};
