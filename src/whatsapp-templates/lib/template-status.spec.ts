import {
  ALLOWED_TYPES,
  HIDDEN_STATUSES,
  LOCAL_STATUSES,
  REJECTION_REASON_LABEL,
  isSendableStatus,
  rejectionLabel,
  toQuality,
  toUiStatus,
} from './template-status';

describe('toUiStatus', () => {
  it.each([
    ['DRAFT', 'draft'],
    ['SUBMITTING', 'submitting'],
    ['PENDING', 'in_review'],
    ['IN_APPEAL', 'in_review'],
    ['APPROVED', 'active'],
    ['REINSTATED', 'active'],
    ['UNARCHIVED', 'active'],
    ['REJECTED', 'rejected'],
    ['PAUSED', 'paused'],
    ['FLAGGED', 'paused'],
    ['LIMIT_EXCEEDED', 'paused'],
    ['DISABLED', 'disabled'],
    ['LOCKED', 'disabled'],
    ['ARCHIVED', 'archived'],
    ['DELETED', 'hidden'],
    ['PENDING_DELETION', 'hidden'],
    ['SOMETHING_NEW', 'archived'],
  ])('%s → %s', (s, ui) => expect(toUiStatus(s)).toBe(ui));

  it('is case-insensitive, like the frontend', () => {
    expect(toUiStatus('approved')).toBe('active');
    expect(toUiStatus('Pending_Deletion')).toBe('hidden');
  });

  it('does not read inherited object keys as statuses', () => {
    expect(toUiStatus('constructor')).toBe('archived');
    expect(toUiStatus('__proto__')).toBe('archived');
  });

  it('hides exactly the HIDDEN_STATUSES', () => {
    for (const s of HIDDEN_STATUSES) expect(toUiStatus(s)).toBe('hidden');
  });

  it('knows both local statuses', () => {
    expect(LOCAL_STATUSES).toEqual(['DRAFT', 'SUBMITTING']);
  });
});

describe('toQuality', () => {
  it('is null while the template is not live', () => {
    expect(toQuality('GREEN', 'in_review')).toBeNull();
    expect(toQuality('GREEN', 'draft')).toBeNull();
    expect(toQuality('RED', 'submitting')).toBeNull();
  });

  it('maps Meta’s colours once live', () => {
    expect(toQuality('GREEN', 'active')).toBe('high');
    expect(toQuality('YELLOW', 'active')).toBe('medium');
    expect(toQuality('RED', 'paused')).toBe('low');
  });

  it('reads UNKNOWN, null and anything new as pending', () => {
    expect(toQuality('UNKNOWN', 'active')).toBe('pending');
    expect(toQuality(null, 'active')).toBe('pending');
    expect(toQuality('PURPLE', 'active')).toBe('pending');
  });
});

describe('isSendableStatus', () => {
  it('only APPROVED is sendable', () =>
    expect(['REINSTATED', 'APPROVED'].map(isSendableStatus)).toEqual([
      false,
      true,
    ]));
});

describe('rejectionLabel', () => {
  it('has no label without a reason', () => {
    expect(rejectionLabel(null)).toBeNull();
    expect(rejectionLabel('')).toBeNull();
    expect(rejectionLabel('NONE')).toBeNull();
  });

  it('labels every known reason', () => {
    for (const [reason, label] of Object.entries(REJECTION_REASON_LABEL))
      expect(rejectionLabel(reason)).toBe(label);
    expect(rejectionLabel('INVALID_FORMAT')).toBe(
      'Formatting or variables are invalid',
    );
  });

  it('says "Meta rejected it" for a reason it does not know', () => {
    expect(rejectionLabel('BRAND_NEW_REASON')).toBe('Meta rejected it');
    expect(rejectionLabel('constructor')).toBe('Meta rejected it');
  });
});

describe('ALLOWED_TYPES', () => {
  it('is the §4 pairs and never offers OTHER', () => {
    expect(ALLOWED_TYPES.MARKETING).toEqual([
      'DEFAULT',
      'CATALOG',
      'FLOW',
      'CALL_PERMISSION',
      'CAROUSEL',
    ]);
    expect(ALLOWED_TYPES.UTILITY).toEqual([
      'DEFAULT',
      'FLOW',
      'CALL_PERMISSION',
    ]);
    expect(ALLOWED_TYPES.AUTHENTICATION).toEqual(['OTP']);
    for (const types of Object.values(ALLOWED_TYPES))
      expect(types).not.toContain('OTHER');
  });
});
