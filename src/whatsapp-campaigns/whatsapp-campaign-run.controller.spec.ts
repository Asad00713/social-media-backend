import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { REQUIRE_CAPABILITY } from '../workspace-members/require-capability.decorator';
import {
  roleCan,
  type Capability,
} from '../workspace-members/role-capabilities';
import { LaunchDto, SendBackDto, TestMessageDto } from './dto/run.dto';
import { WhatsAppCampaignRunController } from './whatsapp-campaign-run.controller';
import { WhatsAppCampaignsController } from './whatsapp-campaigns.controller';

const routes = Object.getOwnPropertyNames(
  WhatsAppCampaignRunController.prototype,
).filter((n) => n !== 'constructor');

const capabilityOf = (route: string) =>
  Reflect.getMetadata(
    REQUIRE_CAPABILITY,
    (
      WhatsAppCampaignRunController.prototype as unknown as Record<
        string,
        object
      >
    )[route],
  ) as Capability;

describe('WhatsAppCampaignRunController', () => {
  it('has the guards of the other campaign routes', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, WhatsAppCampaignRunController),
    ).toEqual(
      Reflect.getMetadata(GUARDS_METADATA, WhatsAppCampaignsController),
    );
  });

  it('lets a Member hold messages back, never send them', () => {
    const allowed = routes.filter((r) => roleCan('MEMBER', capabilityOf(r)));
    expect(allowed.sort()).toEqual(
      [
        'chatOffers',
        'setChatOffers',
        'answerStop',
        'ready',
        'test',
        'pause',
        'ask',
        'remind',
        'takeBack',
        'report',
        'results',
        'times',
      ].sort(),
    );
    expect(
      routes.filter((r) => roleCan('GUEST', capabilityOf(r))).sort(),
    ).toEqual(['chatOffers', 'ready', 'report', 'results', 'times']);
  });

  it('checks the bodies', async () => {
    const bad = async (dto: new () => object, body: object) =>
      (await validate(plainToInstance(dto, body))).map((e) => e.property);
    expect(await bad(LaunchDto, {})).toEqual(['people', 'updatedAt']);
    const updatedAt = '2026-12-24T10:00:00.000Z';
    expect(
      await bad(LaunchDto, { people: 3, updatedAt, startNow: true }),
    ).toEqual([]);
    expect(await bad(SendBackDto, { note: '  ' })).toEqual(['note']);
    expect(await bad(TestMessageDto, { to: '0300 1234567' })).toEqual(['to']);
    expect(await bad(TestMessageDto, { to: '+92 300 1234567' })).toEqual([]);
  });
});
