// The error codes of the WhatsApp campaign routes, in the envelope every
// WhatsApp route uses: `{ statusCode, code, message, details? }`.
// No name, phone or email ever goes in a message: they are stored in the logs.

import { HttpException } from '@nestjs/common';

const CAMPAIGN_ERRORS = {
  CAMPAIGN_NOT_FOUND: {
    status: 404,
    message: 'This campaign no longer exists.',
  },
  CAMPAIGN_NOT_DRAFT: {
    status: 409,
    message: 'This campaign has left the draft stage, so it can’t be changed.',
  },
  NO_NUMBER: { status: 409, message: 'Connect a WhatsApp number first.' },
  CHOOSE_NUMBER: {
    status: 422,
    message: 'Choose the number this campaign sends from.',
  },
  NUMBER_NOT_FOUND: {
    status: 404,
    message: 'This number isn’t connected to this workspace.',
  },
  OTHER_ACCOUNT: {
    status: 409,
    message:
      'That number belongs to another WhatsApp account, which has its own templates. Choose the message again after switching.',
  },
  TEMPLATE_NOT_USABLE: {
    status: 409,
    message: 'This template can’t be used in a campaign.',
  },
  LIST_NOT_FOUND: { status: 404, message: 'That list no longer exists.' },
  CHOOSE_CONTACTS: { status: 422, message: 'Choose at least one contact.' },
  PEOPLE_CHANGED: {
    status: 409,
    message:
      'The people or the number changed. Check them, then confirm again.',
  },
} as const;

export type CampaignErrorCode = keyof typeof CAMPAIGN_ERRORS;

export function campaignError(
  code: CampaignErrorCode,
  details?: Record<string, unknown>,
): HttpException {
  const { status, message } = CAMPAIGN_ERRORS[code];
  return new HttpException(
    { statusCode: status, code, message, ...(details ? { details } : {}) },
    status,
  );
}
