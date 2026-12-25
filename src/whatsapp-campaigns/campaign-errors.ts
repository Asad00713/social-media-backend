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
  CAMPAIGN_CHANGED: {
    status: 409,
    message: 'This campaign was changed since you opened it. Check it again.',
  },
  AWAITING_APPROVAL: {
    status: 409,
    message: 'This campaign is waiting for approval. Take it back to edit it.',
  },
  NOT_AWAITING_APPROVAL: {
    status: 409,
    message: 'This campaign isn’t waiting for approval.',
  },
  APPROVER_NOT_FOUND: {
    status: 422,
    message: 'Choose an Owner or Admin of this workspace.',
  },
  REMINDED_RECENTLY: {
    status: 429,
    message: 'A reminder was sent a moment ago.',
  },
  CHOOSE_TIME: { status: 422, message: 'Choose when this campaign goes out.' },
  START_PASSED: {
    status: 409,
    message: 'The start time has passed. Choose a new one.',
  },
  NOT_READY: { status: 409, message: 'This campaign isn’t ready to send.' },
  NOT_SCHEDULED: { status: 409, message: 'This campaign isn’t scheduled.' },
  NOT_RUNNING: { status: 409, message: 'This campaign isn’t sending.' },
  NOT_PAUSED: { status: 409, message: 'This campaign isn’t paused.' },
  SENDS_REPEATEDLY: {
    status: 409,
    message: 'A repeating campaign goes at its own times.',
  },
  SERIES_OR_REPEAT: {
    status: 409,
    message:
      'A campaign with a follow-up can’t repeat. Remove the follow-up, or turn the repeat off.',
  },
  MESSAGE_NOT_FOUND: {
    status: 404,
    message: 'That message is no longer in this campaign.',
  },
  FIRST_MESSAGE_STAYS: {
    status: 409,
    message: 'The first message can’t be removed. Choose another one instead.',
  },
  REPEAT_END: {
    status: 422,
    message: 'Choose an end within a year from today.',
  },
  TOO_MANY_MESSAGES: {
    status: 409,
    message: 'A campaign has at most 5 messages.',
  },
  TIME_NOT_FOUND: {
    status: 404,
    message: 'That time is no longer in this campaign.',
  },
  TIME_PASSED: {
    status: 409,
    message: 'That time has already passed or gone out.',
  },
  NOTHING_TO_RETRY: {
    status: 409,
    message: 'There is nobody to try again right now.',
  },
  CHAT_NOT_FOUND: { status: 404, message: 'This chat no longer exists.' },
  STOPPED_IN_WHATSAPP: {
    status: 409,
    message:
      'This person turned offers off in WhatsApp. Only they can turn them on again.',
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
