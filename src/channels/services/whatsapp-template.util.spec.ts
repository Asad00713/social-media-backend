import {
  hasIngestableField,
  hasMessagesField,
  mapMetaTemplateRow,
  parseWhatsAppTemplateWebhook,
} from './whatsapp-template.util';
import { parseWhatsAppMessages } from './whatsapp-webhook.util';

const statusPayload = (event: string, reason: string | null = 'NONE') => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      time: 1751247548,
      changes: [
        {
          field: 'message_template_status_update',
          value: {
            event,
            message_template_id: 1689556908129832,
            message_template_name: 'order_confirmation',
            message_template_language: 'en-US',
            reason,
            message_template_category: 'UTILITY',
          },
        },
      ],
    },
  ],
});

// The status list of the batch parser (the shape the older tests were written for).
const parseWhatsAppTemplateEvents = (payload: unknown) =>
  parseWhatsAppTemplateWebhook(payload).status;

describe('parseWhatsAppTemplateWebhook · status', () => {
  it('parses an APPROVED event', () => {
    const [ev] = parseWhatsAppTemplateEvents(statusPayload('APPROVED'));
    expect(ev).toEqual({
      wabaId: '102290129340398',
      metaTemplateId: '1689556908129832',
      name: 'order_confirmation',
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      reason: 'NONE',
    });
  });

  it.each([
    'APPROVED',
    'PENDING',
    'REJECTED',
    'PAUSED',
    'DISABLED',
    'FLAGGED',
    'ARCHIVED',
    'UNARCHIVED',
    'DELETED',
    'IN_APPEAL',
    'LIMIT_EXCEEDED',
    'LOCKED',
    'REINSTATED',
    'PENDING_DELETION',
  ])('parses the %s event', (event) => {
    const [ev] = parseWhatsAppTemplateEvents(statusPayload(event));
    expect(ev.status).toBe(event);
  });

  it('carries the rejection reason through', () => {
    const [ev] = parseWhatsAppTemplateEvents(
      statusPayload('REJECTED', 'INCORRECT_CATEGORY'),
    );
    expect(ev.reason).toBe('INCORRECT_CATEGORY');
  });

  it('tolerates a null reason', () => {
    const [ev] = parseWhatsAppTemplateEvents(
      statusPayload('PENDING_DELETION', null),
    );
    expect(ev.reason).toBeNull();
  });

  it('ignores message events', () => {
    const messagePayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA_ID',
          changes: [
            { field: 'messages', value: { messages: [{ id: 'wamid.X' }] } },
          ],
        },
      ],
    };
    expect(parseWhatsAppTemplateEvents(messagePayload)).toEqual([]);
  });

  it.each([
    [null],
    [undefined],
    [{}],
    [{ object: 'page' }],
    [{ object: 'whatsapp_business_account' }],
    [{ object: 'whatsapp_business_account', entry: [{}] }],
    [{ object: 'whatsapp_business_account', entry: [{ changes: [{}] }] }],
  ])('returns [] for malformed payload %#', (payload) => {
    expect(parseWhatsAppTemplateEvents(payload)).toEqual([]);
  });

  it('leaves parseWhatsAppMessages untouched for message payloads', () => {
    // Regression guard: the two parsers must not interfere. Inbox ingest and
    // the Maestro bridge both depend on parseWhatsAppMessages.
    const messagePayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA_ID',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1010' },
                messages: [
                  {
                    from: '15551234567',
                    id: 'wamid.HBgL',
                    timestamp: '1719400000',
                    type: 'text',
                    text: { body: 'Hi' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    expect(parseWhatsAppMessages(messagePayload)).toHaveLength(1);
    expect(parseWhatsAppTemplateEvents(messagePayload)).toEqual([]);
  });
});

const WABA = '102290129340398';

/** One delivery with the given (field, value) changes, all on one WABA. */
const delivery = (...changes: Array<[string, Record<string, unknown>]>) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: WABA,
      time: 1751247548,
      changes: changes.map(([field, value]) => ({ field, value })),
    },
  ],
});

const KEYS = {
  message_template_id: 1689556908129832,
  message_template_name: 'order_confirmation',
  message_template_language: 'en_US',
};

describe('parseWhatsAppTemplateWebhook', () => {
  it('reads pause, disable and rejection info', () => {
    const paused = parseWhatsAppTemplateWebhook(
      delivery([
        'message_template_status_update',
        {
          ...KEYS,
          event: 'PAUSED',
          reason: null,
          other_info: { title: 'SECOND_PAUSE', description: 'Low quality' },
        },
      ]),
    ).status[0];
    expect(paused.otherInfoTitle).toBe('SECOND_PAUSE');
    expect(paused.disableDate).toBeUndefined();
    expect(paused.rejectionInfo).toBeUndefined();

    const disabled = parseWhatsAppTemplateWebhook(
      delivery([
        'message_template_status_update',
        {
          ...KEYS,
          event: 'DISABLED',
          disable_info: { disable_date: 1765800000 },
          other_info: { title: 'DISABLED' },
        },
      ]),
    ).status[0];
    expect(disabled.disableDate).toBe(1765800000);
    expect(disabled.otherInfoTitle).toBe('DISABLED');

    const rejected = parseWhatsAppTemplateWebhook(
      delivery([
        'message_template_status_update',
        {
          ...KEYS,
          event: 'REJECTED',
          reason: 'INVALID_FORMAT',
          rejection_info: {
            reason: 'A variable is at the end of the body',
            recommendation: 'Add text after the last variable',
          },
        },
      ]),
    ).status[0];
    expect(rejected.reason).toBe('INVALID_FORMAT');
    expect(rejected.rejectionInfo).toEqual({
      reason: 'A variable is at the end of the body',
      recommendation: 'Add text after the last variable',
    });

    const noRecommendation = parseWhatsAppTemplateWebhook(
      delivery([
        'message_template_status_update',
        { ...KEYS, event: 'REJECTED', rejection_info: { reason: 'Too short' } },
      ]),
    ).status[0];
    expect(noRecommendation.rejectionInfo).toEqual({
      reason: 'Too short',
      recommendation: null,
    });
  });

  it('normalises en-US', () =>
    expect(
      parseWhatsAppTemplateWebhook(
        delivery([
          'message_template_status_update',
          { ...KEYS, message_template_language: 'en-US', event: 'APPROVED' },
        ]),
      ).status[0].language,
    ).toBe('en_US'));

  it('normalises the language and casing of every kind', () => {
    const batch = parseWhatsAppTemplateWebhook(
      delivery(
        [
          'message_template_status_update',
          {
            ...KEYS,
            message_template_language: 'pt-BR',
            event: 'approved',
            message_template_category: 'utility',
          },
        ],
        [
          'message_template_quality_update',
          {
            ...KEYS,
            message_template_language: 'pt-BR',
            previous_quality_score: 'green',
            new_quality_score: 'yellow',
          },
        ],
      ),
    );
    expect(batch.status[0]).toMatchObject({
      language: 'pt_BR',
      status: 'APPROVED',
      category: 'UTILITY',
    });
    expect(batch.quality[0]).toMatchObject({
      language: 'pt_BR',
      previous: 'GREEN',
      next: 'YELLOW',
    });
  });

  it('one payload with status + quality + category changes yields all three', () => {
    const batch = parseWhatsAppTemplateWebhook(
      delivery(
        ['message_template_status_update', { ...KEYS, event: 'APPROVED' }],
        [
          'message_template_quality_update',
          {
            ...KEYS,
            previous_quality_score: 'GREEN',
            new_quality_score: 'RED',
          },
        ],
        [
          'template_category_update',
          {
            ...KEYS,
            previous_category: 'UTILITY',
            new_category: 'MARKETING',
          },
        ],
      ),
    );
    expect(batch.status).toHaveLength(1);
    expect(batch.quality).toEqual([
      {
        wabaId: WABA,
        metaTemplateId: '1689556908129832',
        name: 'order_confirmation',
        language: 'en_US',
        previous: 'GREEN',
        next: 'RED',
      },
    ]);
    expect(batch.category).toHaveLength(1);
    expect(batch.components).toEqual([]);
  });

  it('impending vs completed category updates', () => {
    const batch = parseWhatsAppTemplateWebhook(
      delivery(
        [
          'template_category_update',
          {
            ...KEYS,
            new_category: 'UTILITY',
            correct_category: 'marketing',
            category_update_timestamp: 1765886400,
          },
        ],
        [
          'template_category_update',
          {
            ...KEYS,
            previous_category: 'utility',
            new_category: 'marketing',
          },
        ],
      ),
    );
    expect(batch.category).toEqual([
      {
        kind: 'impending',
        wabaId: WABA,
        metaTemplateId: '1689556908129832',
        name: 'order_confirmation',
        language: 'en_US',
        correctCategory: 'MARKETING',
        at: new Date(1765886400 * 1000),
      },
      {
        kind: 'completed',
        wabaId: WABA,
        metaTemplateId: '1689556908129832',
        name: 'order_confirmation',
        language: 'en_US',
        previousCategory: 'UTILITY',
        newCategory: 'MARKETING',
      },
    ]);
  });

  it('skips an impending update without its date and a completed one without both categories', () => {
    const batch = parseWhatsAppTemplateWebhook(
      delivery(
        [
          'template_category_update',
          { ...KEYS, correct_category: 'MARKETING' },
        ],
        ['template_category_update', { ...KEYS, new_category: 'MARKETING' }],
      ),
    );
    expect(batch.category).toEqual([]);
  });

  it('a template id arriving as a number is a string', () => {
    const batch = parseWhatsAppTemplateWebhook(
      delivery(
        [
          'message_template_status_update',
          { ...KEYS, message_template_id: 123, event: 'PENDING' },
        ],
        [
          'message_template_quality_update',
          { ...KEYS, message_template_id: 123, new_quality_score: 'GREEN' },
        ],
        [
          'message_template_components_update',
          { ...KEYS, message_template_id: 123, message_template_element: 'Hi' },
        ],
      ),
    );
    expect(batch.status[0].metaTemplateId).toBe('123');
    expect(batch.quality[0].metaTemplateId).toBe('123');
    expect(batch.components[0].metaTemplateId).toBe('123');
  });

  it('reads a components update with both button key styles', () => {
    const [e] = parseWhatsAppTemplateWebhook(
      delivery([
        'message_template_components_update',
        {
          ...KEYS,
          message_template_element: 'Hi {{1}}, your order shipped.',
          message_template_title: 'Order update',
          message_template_buttons: [
            {
              message_template_button_type: 'url',
              message_template_button_text: 'Track',
              message_template_button_url: 'https://daybreak.co/t',
            },
            {
              type: 'PHONE_NUMBER',
              text: 'Call us',
              phone_number: '+15550134',
            },
            { type: 'QUICK_REPLY', text: 'Stop' },
          ],
        },
      ]),
    ).components;
    expect(e).toEqual({
      wabaId: WABA,
      metaTemplateId: '1689556908129832',
      name: 'order_confirmation',
      language: 'en_US',
      body: 'Hi {{1}}, your order shipped.',
      header: 'Order update',
      footer: null,
      buttons: [
        { type: 'URL', text: 'Track', url: 'https://daybreak.co/t' },
        { type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: '+15550134' },
        { type: 'QUICK_REPLY', text: 'Stop' },
      ],
    });
  });

  it('buttons are null when the components update does not carry them', () => {
    const [e] = parseWhatsAppTemplateWebhook(
      delivery([
        'message_template_components_update',
        { ...KEYS, message_template_element: 'Hi' },
      ]),
    ).components;
    expect(e.buttons).toBeNull();
  });

  it('skips a change without a template id', () => {
    const batch = parseWhatsAppTemplateWebhook(
      delivery(
        ['message_template_status_update', { event: 'APPROVED' }],
        ['message_template_quality_update', { new_quality_score: 'RED' }],
      ),
    );
    expect(batch.status).toEqual([]);
    expect(batch.quality).toEqual([]);
  });
});

describe('hasMessagesField', () => {
  it('is true for a messages change (inbound or statuses), false for template-only', () => {
    expect(
      hasMessagesField(delivery(['messages', { statuses: [{ id: 'w' }] }])),
    ).toBe(true);
    expect(
      hasMessagesField(
        delivery(
          ['message_template_status_update', { ...KEYS, event: 'APPROVED' }],
          ['messages', { messages: [{ id: 'w' }] }],
        ),
      ),
    ).toBe(true);
    expect(
      hasMessagesField(
        delivery([
          'message_template_status_update',
          { ...KEYS, event: 'APPROVED' },
        ]),
      ),
    ).toBe(false);
    // The inbox ingest never needed the entry id: neither does this check.
    expect(
      hasMessagesField({
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ field: 'messages', value: {} }] }],
      }),
    ).toBe(true);
    expect(hasMessagesField(null)).toBe(false);
    expect(hasMessagesField({ object: 'page', entry: [] })).toBe(false);
  });
});

describe('hasIngestableField', () => {
  it.each([
    'messages',
    'smb_message_echoes',
    'history',
    'smb_app_state_sync',
    'account_update',
  ])('is true for a %s change', (field) => {
    expect(hasIngestableField(delivery([field, {}]))).toBe(true);
  });

  it('is false for template-only and unknown fields, and for junk', () => {
    expect(
      hasIngestableField(
        delivery(['message_template_status_update', { ...KEYS, event: 'X' }]),
      ),
    ).toBe(false);
    expect(hasIngestableField(delivery(['calls', {}]))).toBe(false);
    expect(hasIngestableField(null)).toBe(false);
    expect(hasIngestableField({ object: 'page', entry: [] })).toBe(false);
  });

  it('is true when one ingestable change sits next to a template one', () => {
    expect(
      hasIngestableField(
        delivery(
          ['message_template_status_update', { ...KEYS, event: 'APPROVED' }],
          ['history', {}],
        ),
      ),
    ).toBe(true);
  });
});

describe('mapMetaTemplateRow', () => {
  it('maps a Phase 1 list row; the fields it lacks are null', () => {
    const row = {
      id: '1689556908129832',
      name: 'order_confirmation',
      language: 'en_US',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Your order {{1}} shipped.' }],
    };
    expect(mapMetaTemplateRow(row)).toEqual({
      metaTemplateId: '1689556908129832',
      name: 'order_confirmation',
      language: 'en_US',
      category: 'UTILITY',
      status: 'APPROVED',
      subCategory: null,
      parameterFormat: null,
      components: [{ type: 'BODY', text: 'Your order {{1}} shipped.' }],
      qualityScore: null,
      qualityAt: null,
      rejectedReason: null,
      ttlSeconds: null,
      previousCategory: null,
    });
  });

  it('maps every field of the full list request', () => {
    const row = {
      id: 1689556908129832,
      name: 'weekend_box',
      language: 'en-US',
      category: 'marketing',
      status: 'rejected',
      sub_category: 'CUSTOM',
      parameter_format: 'named',
      components: [],
      quality_score: { score: 'yellow', date: 1765800000 },
      rejected_reason: 'INVALID_FORMAT',
      message_send_ttl_seconds: 600,
      previous_category: 'utility',
    };
    expect(mapMetaTemplateRow(row)).toEqual({
      metaTemplateId: '1689556908129832',
      name: 'weekend_box',
      language: 'en_US',
      category: 'MARKETING',
      status: 'REJECTED',
      subCategory: 'CUSTOM',
      parameterFormat: 'NAMED',
      components: [],
      qualityScore: 'YELLOW',
      qualityAt: new Date(1765800000 * 1000),
      rejectedReason: 'INVALID_FORMAT',
      ttlSeconds: 600,
      previousCategory: 'UTILITY',
    });
  });

  it('reads an unknown parameter format as null', () => {
    expect(
      mapMetaTemplateRow({ id: '1', parameter_format: 'MIXED' })
        .parameterFormat,
    ).toBeNull();
  });

  it('defaults components to [] when Meta omits them', () => {
    const row = {
      id: '1',
      name: 'n',
      language: 'en',
      category: 'MARKETING',
      status: 'PENDING',
    };
    expect(mapMetaTemplateRow(row).components).toEqual([]);
  });
});
