import { NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition } from '../maestro.types';
import { gateTools, policyOf, type GateDeps } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { createWhatsAppOutreachTools } from './whatsapp-outreach.tools';
import { policyFor } from './tool-policy';
import {
  CONV,
  TEMPLATE,
  ctx,
  fakes,
  type Fakes,
} from './testing/inbox-action-fakes';

function tools(f: Fakes, confirmBeforeSend: boolean) {
  const gate: GateDeps = {
    access: {
      assertCan: async () => 'MEMBER' as const,
    } as GateDeps['access'],
    features: { check: async () => null },
    confirmBeforeSend,
  };
  const gated = gateTools(createWhatsAppOutreachTools(f.deps), gate);
  return (name: string): AgentToolDefinition =>
    gated.find((t) => t.name === name)!;
}

describe('whatsapp outreach policies', () => {
  const all = createWhatsAppOutreachTools(fakes().deps);
  const p = (name: string, args: Record<string, unknown>) =>
    policyFor(policyOf(all.find((t) => t.name === name)!)!, args);

  it('template send is paid: R2, always a card, web only, WhatsApp-gated', () => {
    expect(p('whatsapp_template_send', { action: 'send' })).toMatchObject({
      access: 'inbox:reply',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
      features: [{ plan: 'inbox:use' }, { launch: 'whatsapp' }],
    });
    expect(p('whatsapp_template_send', { action: 'list' }).risk).toBe('R0');
  });

  it('starting a chat is R2, always a card, web only', () => {
    expect(p('whatsapp_new_chat', { action: 'start' })).toMatchObject({
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
    });
    expect(p('whatsapp_new_chat', { action: 'check' }).risk).toBe('R0');
  });
});

describe('whatsapp_template_send', () => {
  const args = {
    action: 'send',
    conversationId: CONV,
    templateId: TEMPLATE,
    variables: [{ component: 'BODY', key: '1', value: 'Omar' }],
  };

  it('shows a card even when the user turned confirmation off', async () => {
    const f = fakes();
    const card = (await tools(
      f,
      false,
    )('whatsapp_template_send').handler(args, ctx())) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    expect(card.questions[0].question).toMatch(/order_update.*Meta charges/s);
    expect(f.called('sendDmTemplate')).toHaveLength(0);
  });

  it("sends only on the approved run, to the conversation's thread", async () => {
    const f = fakes();
    const tool = tools(f, false)('whatsapp_template_send');
    const card = (await tool.handler(args, ctx())) as ConfirmCard;
    await tool.handler(card.pendingAction!.args, { ...ctx(), approved: true });
    const [ws, user, threadKey, input] = f.called('sendDmTemplate')[0].args;
    expect([ws, user, threadKey]).toEqual(['ws-1', 'u1', '7:pnid:15551234567']);
    expect(input).toEqual({
      templateId: TEMPLATE,
      values: { variables: [{ component: 'BODY', key: '1', value: 'Omar' }] },
    });
  });

  it('refuses a template that is not sendable to this chat', async () => {
    const f = fakes();
    await expect(
      tools(
        f,
        true,
      )('whatsapp_template_send').handler(
        { ...args, templateId: '99999999-9999-4999-8999-999999999999' },
        ctx(),
      ),
    ).rejects.toThrow(/No sendable template/);
  });
});

describe('whatsapp_new_chat', () => {
  const base = { action: 'start', channelId: 7, phone: '+15551234567' };

  it('refuses without consent stated by the user: no card, nothing recorded', async () => {
    const f = fakes();
    const tool = tools(f, true)('whatsapp_new_chat');
    await expect(tool.handler(base, ctx())).rejects.toThrow(
      /Consent was not stated/,
    );
    await expect(
      tool.handler({ ...base, consentStatedByUser: true }, ctx()),
    ).rejects.toThrow(/Consent was not stated/);
    await expect(
      tool.handler(
        { ...base, consentHowGiven: 'signed up on our website' },
        ctx(),
      ),
    ).rejects.toThrow(/Consent was not stated/);
    expect(f.called('recordConsent')).toHaveLength(0);
  });

  it('with stated consent: a card even with confirmation off, recorded only on approval', async () => {
    const f = fakes();
    const tool = tools(f, false)('whatsapp_new_chat');
    const stated = {
      ...base,
      consentStatedByUser: true,
      consentHowGiven: 'She signed up on our website form',
    };
    const card = (await tool.handler(stated, ctx())) as ConfirmCard;
    expect(card.questions[0].question).toContain(
      'She signed up on our website form',
    );
    expect(f.called('recordConsent')).toHaveLength(0);

    await tool.handler(card.pendingAction!.args, { ...ctx(), approved: true });
    expect(f.called('recordConsent')[0].args).toEqual([
      'ws-1',
      'u1',
      { channelId: 7, phone: '+15551234567' },
    ]);
  });

  it('check is read-only and never records consent', async () => {
    const f = fakes();
    const out = (await tools(
      f,
      true,
    )('whatsapp_new_chat').handler(
      { action: 'check', channelId: 7, phone: '+15551234567' },
      ctx(),
    )) as { needsConsent: boolean };
    expect(out.needsConsent).toBe(true);
    expect(f.called('recordConsent')).toHaveLength(0);
  });

  it('a foreign conversation for a template list reads as not found', async () => {
    const f = fakes();
    f.deps.detail.getDetail = async () => {
      throw new NotFoundException();
    };
    await expect(
      tools(
        f,
        true,
      )('whatsapp_template_send').handler(
        { action: 'list', conversationId: CONV },
        ctx(),
      ),
    ).rejects.toThrow('No conversation with that id in this workspace.');
  });
});
