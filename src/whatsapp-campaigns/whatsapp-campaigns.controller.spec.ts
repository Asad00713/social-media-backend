import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { CampaignsLaunchGuard } from '../campaigns/campaigns-launch';
import { WhatsAppLaunchGuard } from '../channels/whatsapp-launch';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { UpdateWhatsAppCampaignDto } from './dto/campaign.dto';
import {
  AddFollowUpDto,
  SetFollowUpDto,
  SetMessageDto,
  toMessageRules,
} from './dto/message.dto';
import {
  ChangeListsDto,
  ConfirmOptInDto,
  CountListsDto,
  PeopleQueryDto,
} from './dto/people.dto';
import { WhatsAppCampaignsController } from './whatsapp-campaigns.controller';

const ID = '6f1c1c52-6d2f-4a57-9a53-0a4c9d9f5b11';

const problems = async (
  dto: new () => object,
  body: object,
): Promise<string[]> =>
  (
    await validate(plainToInstance(dto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    })
  ).map((e) => e.property);

describe('WhatsAppCampaignsController', () => {
  it('sits behind both tester gates, the role and the plan', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, WhatsAppCampaignsController),
    ).toEqual([
      JwtAuthGuard,
      CampaignsLaunchGuard,
      WhatsAppLaunchGuard,
      WorkspaceRoleGuard,
      PlanFeatureGuard,
    ]);
  });

  it('declares the fixed paths before :id', () => {
    const paths = Object.getOwnPropertyNames(
      WhatsAppCampaignsController.prototype,
    )
      .filter((n) => n !== 'constructor')
      .map(
        (n) =>
          Reflect.getMetadata(
            'path',
            (
              WhatsAppCampaignsController.prototype as unknown as Record<
                string,
                object
              >
            )[n],
          ) as string,
      );
    expect(paths.indexOf('files')).toBeLessThan(paths.indexOf(':id'));
    expect(paths.indexOf('earlier')).toBeLessThan(paths.indexOf(':id'));
  });
});

describe('the bodies', () => {
  it('update: null clears a time, never a name or the quiet hours', async () => {
    const ok = { sendMode: null, startAt: null, skipRecentDays: null };
    expect(await problems(UpdateWhatsAppCampaignDto, ok)).toEqual([]);
    expect(
      await problems(UpdateWhatsAppCampaignDto, {
        name: null,
        channelId: null,
        quietHours: null,
        sendMode: 'daily',
        skipRecentDays: 0,
      }),
    ).toEqual([
      'name',
      'channelId',
      'sendMode',
      'quietHours',
      'skipRecentDays',
    ]);
  });

  it('update: a start needs its zone and a real moment', async () => {
    const start = (startAt: string) =>
      problems(UpdateWhatsAppCampaignDto, { startAt });
    expect(await start('2027-01-05T10:00:00Z')).toEqual([]);
    expect(await start('2027-01-05T10:00:00.000+05:00')).toEqual([]);
    for (const bad of [
      '2027-01-05',
      '2027-01-05T10:00:00',
      '2027-02-31T10:00:00Z',
      '2027-01-05T10:00:00+99:00',
      '0001-01-05T10:00:00Z',
      '2027-W01-1',
    ]) {
      expect(await start(bad)).toEqual(['startAt']);
    }
    expect(
      await problems(UpdateWhatsAppCampaignDto, { quietHours: [] }),
    ).toEqual(['quietHours']);
  });

  it('message: refuses a list or nothing where an object belongs', async () => {
    const rules = (over: object) =>
      problems(SetMessageDto, {
        templateId: ID,
        rules: { blanks: [], ...over },
      });
    expect(await problems(SetMessageDto, { templateId: ID })).toEqual([
      'rules',
    ]);
    expect(
      await problems(SetMessageDto, { templateId: ID, rules: [] }),
    ).toEqual(['rules']);
    const location = { latitude: 1, longitude: 2, name: 'A', address: 'B' };
    for (const bad of [
      { blanks: [[]] },
      { blanks: [null] },
      { blanks: [{ component: 'BODY', key: '1' }] },
      { blanks: [{ component: 'BODY', key: '1', rule: [] }] },
      { header: [] },
      { header: { media: [] } },
      { header: { location: [] } },
      { header: { media: { link: 'x' }, location } },
      { ltoExpiresAt: '2027-01-05' },
    ]) {
      expect(await rules(bad)).toEqual(['rules']);
    }
    expect(await rules({ header: { location } })).toEqual([]);
  });

  it('drops the characters Postgres refuses', async () => {
    const dto = plainToInstance(SetMessageDto, {
      templateId: ID,
      rules: {
        blanks: [
          {
            component: 'BODY',
            key: '1',
            rule: { from: 'same', text: 'a\0\ud83d' },
          },
        ],
      },
    });
    expect(await validate(dto)).toEqual([]);
    expect(toMessageRules(dto.rules).blanks[0].rule).toEqual({
      from: 'same',
      text: 'a',
    });
    expect(
      plainToInstance(UpdateWhatsAppCampaignDto, { name: ' Eid\0 ' }).name,
    ).toBe('Eid');
  });

  it('message: checks each kind of rule and stores only its own fields', async () => {
    const body = (rule: object) => ({
      templateId: ID,
      rules: { blanks: [{ component: 'BODY', key: '1', rule }] },
    });
    for (const bad of [
      { from: 'same' },
      { from: 'contact', field: 'city', fallback: '' },
      { from: 'contact', field: 'email' },
      { from: 'date', date: '2027-02-31' },
      { from: 'elsewhere' },
    ]) {
      expect(await problems(SetMessageDto, body(bad))).toEqual(['rules']);
    }
    const good = body({ from: 'same', text: '20%', field: 'x' });
    expect(await problems(SetMessageDto, good)).toEqual([]);
    expect(
      toMessageRules(plainToInstance(SetMessageDto, good).rules).blanks[0].rule,
    ).toEqual({ from: 'same', text: '20%' });
    expect(
      await problems(SetMessageDto, {
        templateId: null,
        rules: { blanks: [] },
      }),
    ).toEqual([]);
  });

  it('lists: each kind needs its own value', async () => {
    const add = (list: object) =>
      problems(ChangeListsDto, { add: [{ mode: 'include', ...list }] });
    expect(await add({ kind: 'tag', tag: 'VIP' })).toEqual([]);
    expect(await add({ kind: 'contact', contactIds: [ID] })).toEqual([]);
    expect(await add({ kind: 'file', importId: ID })).toEqual([]);
    expect(
      await add({ kind: 'campaign', campaignId: ID, group: 'replied' }),
    ).toEqual([]);
    for (const bad of [
      { kind: 'tag', tag: '  ' },
      { kind: 'contact', contactIds: [] },
      { kind: 'contact', contactIds: ['1'] },
      { kind: 'file' },
      { kind: 'campaign', campaignId: ID },
      { kind: 'google' },
    ]) {
      expect(await add(bad)).toEqual(['add']);
    }
  });

  it('lists: refuses a list inside the list', async () => {
    expect(await problems(ChangeListsDto, { add: [[]] })).toEqual(['add']);
    expect(await problems(ChangeListsDto, { remove: [[]] })).toEqual([
      'remove',
    ]);
    expect(await problems(CountListsDto, { lists: [[]] })).toEqual(['lists']);
  });

  it('a follow-up always has a gap and a group', async () => {
    const message = { templateId: ID, rules: { blanks: [] } };
    expect(await problems(SetFollowUpDto, message)).toEqual([]);
    expect(
      await problems(SetFollowUpDto, {
        ...message,
        gapDays: null,
        goesTo: null,
      }),
    ).toEqual(['gapDays', 'goesTo']);
    expect(await problems(AddFollowUpDto, {})).toEqual([]);
    expect(await problems(AddFollowUpDto, { ...message, gapDays: 31 })).toEqual(
      ['gapDays'],
    );
    expect(
      await problems(AddFollowUpDto, { templateId: null, rules: null }),
    ).toEqual(['templateId', 'rules']);
  });

  it('opt-in: needs the tick and the token of the people shown', async () => {
    const token = 'a'.repeat(64);
    expect(await problems(ConfirmOptInDto, { token, confirmed: true })).toEqual(
      [],
    );
    expect(await problems(ConfirmOptInDto, { confirmed: false })).toEqual([
      'token',
      'confirmed',
    ]);
  });

  it('people: the first 50 who get it, unless asked otherwise', async () => {
    expect(plainToInstance(PeopleQueryDto, {})).toMatchObject({
      view: 'getting',
      offset: 0,
      limit: 50,
    });
    expect(await problems(PeopleQueryDto, { limit: '101' })).toEqual(['limit']);
  });
});
