import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { CampaignsLaunchGuard } from '../campaigns/campaigns-launch';
import { WhatsAppLaunchGuard } from '../channels/whatsapp-launch';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { UpdateWhatsAppCampaignDto } from './dto/campaign.dto';
import { SetMessageDto, toMessageRules } from './dto/message.dto';
import { ChangeListsDto, PeopleQueryDto } from './dto/people.dto';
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
        sendMode: 'repeat',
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

  it('people: the first 50 who get it, unless asked otherwise', async () => {
    expect(plainToInstance(PeopleQueryDto, {})).toMatchObject({
      view: 'getting',
      offset: 0,
      limit: 50,
    });
    expect(await problems(PeopleQueryDto, { limit: '101' })).toEqual(['limit']);
  });
});
