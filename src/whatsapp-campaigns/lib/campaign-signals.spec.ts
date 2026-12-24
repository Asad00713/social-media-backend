import {
  campaignSignalKeys,
  hasCampaignSignals,
  limitOfTier,
  readCampaignSignals,
} from './campaign-signals';

const hook = (field: string, value: object, id = '55') => ({
  object: 'whatsapp_business_account',
  entry: [{ id, changes: [{ field, value }] }],
});

describe('campaign signals', () => {
  it('reads only its own fields', () => {
    expect(hasCampaignSignals(hook('messages', {}))).toBe(true);
    expect(hasCampaignSignals(hook('message_template_status_update', {}))).toBe(
      false,
    );
    expect(hasCampaignSignals({ object: 'page' })).toBe(false);
    expect(hasCampaignSignals(null)).toBe(false);
  });

  it('reads a receipt with our tag, and a pressed button as a reply', () => {
    const { receipts, replies } = readCampaignSignals(
      hook('messages', {
        metadata: { phone_number_id: '9' },
        statuses: [
          {
            id: 'm1',
            status: 'read',
            timestamp: '1700000000',
            recipient_id: '92300',
            biz_opaque_callback_data: 'tag',
          },
        ],
        messages: [
          {
            id: 'm2',
            from: '92300',
            timestamp: '1700000000',
            type: 'button',
            button: { text: 'Stop promotions', payload: 'x' },
            context: { id: 'm1' },
          },
        ],
      }),
    );
    expect(receipts).toMatchObject([{ messageId: 'm1', tag: 'tag' }]);
    expect(replies).toMatchObject([
      { from: '92300', answersId: 'm1', text: 'Stop promotions' },
    ]);
  });

  it('reads offers turned off, and drops what it can’t match', () => {
    const one = (over: object) => ({
      wa_id: '92300',
      category: 'marketing_messages',
      value: 'stop',
      timestamp: 1700000000,
      ...over,
    });
    expect(
      readCampaignSignals(
        hook('user_preferences', {
          user_preferences: [
            one({}),
            one({ wa_id: undefined }),
            one({ value: 'later' }),
            one({ category: 'other' }),
          ],
        }),
      ).preferences,
    ).toEqual([
      {
        wabaId: '55',
        waId: '92300',
        wants: 'stop',
        at: new Date(1700000000_000),
      },
    ]);
  });

  it('reads a daily limit in every form Meta writes it', () => {
    expect(limitOfTier('TIER_2K')).toEqual({
      perDay: 2000,
      isUnlimited: false,
    });
    expect(limitOfTier('TIER_250')).toEqual({
      perDay: 250,
      isUnlimited: false,
    });
    expect(limitOfTier('TIER_UNLIMITED')?.isUnlimited).toBe(true);
    expect(limitOfTier(-1)?.isUnlimited).toBe(true);
    expect(limitOfTier(1000)?.perDay).toBe(1000);
    expect(limitOfTier('TIER_NOT_SET')).toBeNull();
    expect(limitOfTier(undefined)).toBeNull();
    expect(
      readCampaignSignals(
        hook('phone_number_quality_update', {
          max_daily_conversations_per_business: 'TIER_10K',
          current_limit: 'TIER_250',
        }),
      ).limits,
    ).toEqual([{ wabaId: '55', perDay: 10000, isUnlimited: false }]);
  });

  it('keys a replay, but never two receipts of one message or a limit', () => {
    const receipt = (status: string) =>
      hook('messages', {
        metadata: { phone_number_id: '9' },
        statuses: [
          {
            id: 'wamid.A',
            status,
            timestamp: '1766570000',
            recipient_id: '92300',
          },
        ],
      });
    expect(campaignSignalKeys(receipt('read'))).toEqual(['wamid.A:read']);
    expect(campaignSignalKeys(receipt('delivered'))).toEqual([
      'wamid.A:delivered',
    ]);
    expect(
      campaignSignalKeys(
        hook('phone_number_quality_update', { current_limit: 'TIER_2K' }),
      ),
    ).toEqual([]);
  });
});
