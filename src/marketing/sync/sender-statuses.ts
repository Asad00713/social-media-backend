/** Sender statuses that mean "do not market to this address". */
export const SENDER_OPTED_OUT_STATUSES: ReadonlySet<string> = new Set([
  'unsubscribed',
  'bounced',
  'spam_reported',
]);
