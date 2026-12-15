import {
  templateNotificationCopy,
  type TemplateNotificationCopyInput,
} from './template-notification-copy';

const BASE: TemplateNotificationCopyInput = {
  event: 'APPROVED',
  name: 'weekend_box',
  language: 'en_US',
  origin: null,
  otherActiveLanguage: null,
  rejectionText: null,
  rejectionReason: null,
  pauseReason: null,
  newCategory: null,
};

describe('templateNotificationCopy', () => {
  it.each<[string, Partial<TemplateNotificationCopyInput>, string, string]>([
    [
      'approved, made in a chat',
      { event: 'APPROVED', origin: { contactName: 'Amy Flores' } },
      'weekend_box is approved',
      'Made in Amy Flores’s chat',
    ],
    [
      'approved, another language already active',
      { event: 'APPROVED', otherActiveLanguage: 'en_US', language: 'ar' },
      'weekend_box · ar is approved',
      'en_US was already active',
    ],
    [
      'approved, plain',
      { event: 'APPROVED' },
      'weekend_box is approved',
      'Ready to send from Inbox',
    ],
    [
      'rejected with Meta’s sentence',
      {
        event: 'REJECTED',
        rejectionText: 'A variable is at the end of the body',
        rejectionReason: 'INVALID_FORMAT',
      },
      'weekend_box was rejected',
      'A variable is at the end of the body',
    ],
    [
      'rejected with only a reason code',
      { event: 'REJECTED', rejectionReason: 'INVALID_FORMAT' },
      'weekend_box was rejected',
      'Formatting or variables are invalid',
    ],
    [
      'rejected with an unknown reason code',
      { event: 'REJECTED', rejectionReason: 'BRAND_NEW_REASON' },
      'weekend_box was rejected',
      'Meta rejected it',
    ],
    [
      'rejected with no reason at all',
      { event: 'REJECTED', rejectionReason: 'NONE' },
      'weekend_box was rejected',
      'Meta didn’t say why',
    ],
    [
      'paused, first',
      { event: 'PAUSED', pauseReason: 'FIRST_PAUSE' },
      'weekend_box is paused for 3 hours',
      'Quality is low: people blocked or reported it',
    ],
    [
      'paused, second',
      { event: 'PAUSED', pauseReason: 'SECOND_PAUSE' },
      'weekend_box is paused for 6 hours',
      'Quality is low: people blocked or reported it',
    ],
    [
      'paused to pace delivery',
      { event: 'PAUSED', pauseReason: 'RATE_LIMITING_PAUSE' },
      'weekend_box is paused',
      'Meta paused it to pace delivery.',
    ],
    [
      'paused with an unknown length',
      { event: 'PAUSED', pauseReason: null },
      'weekend_box is paused',
      'Quality is low: people blocked or reported it',
    ],
    [
      'disabled',
      { event: 'DISABLED' },
      'weekend_box is disabled',
      'Quality stayed low. Edit it and resubmit.',
    ],
    [
      'recategorised to marketing',
      { event: 'RECATEGORISED', newCategory: 'MARKETING' },
      'Meta moved weekend_box to Marketing',
      'Marketing messages are priced differently and have their own limits.',
    ],
    [
      'recategorised to marketing, lower case from Meta',
      { event: 'RECATEGORISED', newCategory: 'marketing' },
      'Meta moved weekend_box to Marketing',
      'Marketing messages are priced differently and have their own limits.',
    ],
    [
      'recategorised to utility',
      { event: 'RECATEGORISED', newCategory: 'UTILITY' },
      'Meta moved weekend_box to Utility',
      'Utility messages are priced differently.',
    ],
  ])('%s', (_label, over, title, message) => {
    expect(templateNotificationCopy({ ...BASE, ...over })).toMatchObject({
      title,
      message,
    });
  });

  it('a chat origin wins over another active language', () => {
    const copy = templateNotificationCopy({
      ...BASE,
      origin: { contactName: 'Amy Flores' },
      otherActiveLanguage: 'en_US',
      language: 'ar',
    });
    expect(copy.title).toBe('weekend_box is approved');
    expect(copy.message).toBe('Made in Amy Flores’s chat');
  });

  it('rejected, paused and disabled are high priority; the rest medium', () => {
    const priority = (e: TemplateNotificationCopyInput['event']) =>
      templateNotificationCopy({ ...BASE, event: e }).priority;
    expect(priority('REJECTED')).toBe('high');
    expect(priority('PAUSED')).toBe('high');
    expect(priority('DISABLED')).toBe('high');
    expect(
      templateNotificationCopy({
        ...BASE,
        event: 'PAUSED',
        pauseReason: 'RATE_LIMITING_PAUSE',
      }).priority,
    ).toBe('high');
    expect(priority('APPROVED')).toBe('medium');
    expect(priority('RECATEGORISED')).toBe('medium');
  });
});
