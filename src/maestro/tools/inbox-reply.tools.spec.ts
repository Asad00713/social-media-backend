import { ConflictException, NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { gateTools, policyOf, type GateDeps } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { createInboxReplyTools } from './inbox-reply.tools';
import { CARD_RAISED_AT, policyFor } from './tool-policy';
import {
  COMMENT,
  CONV,
  LIB,
  MSG,
  comment,
  ctx,
  detail,
  fakes,
  row,
  type Fakes,
} from './testing/inbox-action-fakes';

function gateDeps(over: Partial<GateDeps> = {}): GateDeps {
  return {
    access: {
      assertCan: async (_ws: string, _u: string, cap: string) => {
        if (cap === 'contacts:manage') throw new NotFoundException();
        return 'MEMBER' as const;
      },
    } as GateDeps['access'],
    features: { check: async () => null },
    confirmBeforeSend: true,
    ...over,
  };
}

function tools(f: Fakes, over: Partial<GateDeps> = {}) {
  const gated = gateTools(createInboxReplyTools(f.deps), gateDeps(over));
  const by = (name: string): AgentToolDefinition =>
    gated.find((t) => t.name === name)!;
  return { by };
}

/** Raise the card, then run it the way the approval path does. */
async function approve(
  tool: AgentToolDefinition,
  args: Record<string, unknown>,
  c: ToolContext = ctx(),
) {
  const card = (await tool.handler(args, c)) as ConfirmCard;
  expect(isConfirmCard(card)).toBe(true);
  return {
    card,
    result: await tool.handler(card.pendingAction!.args, {
      ...c,
      approved: true,
    }),
  };
}

describe('inbox_reply policy', () => {
  it('is R2, inbox:reply, typed-yes, follows the confirm setting, plan-gated', () => {
    const t = createInboxReplyTools(fakes().deps).find(
      (x) => x.name === 'inbox_reply',
    )!;
    const p = policyFor(policyOf(t)!, {});
    expect(p).toMatchObject({
      access: 'inbox:reply',
      risk: 'R2',
      bridge: 'typed-yes',
      features: [{ plan: 'inbox:use' }],
    });
    expect(p.alwaysConfirm).toBeFalsy();
    expect(typeof p.confirm).toBe('function');
  });
});

describe('inbox_reply', () => {
  it('shows a server-built card and sends NOTHING until the server approves', async () => {
    const f = fakes();
    const card = (await tools(f)
      .by('inbox_reply')
      .handler(
        { conversationId: CONV, text: 'Yes, size M is in stock!' },
        ctx(),
      )) as ConfirmCard;

    expect(isConfirmCard(card)).toBe(true);
    expect(card.questions[0].question).toContain('WhatsApp');
    expect(card.questions[0].question).toContain('Omar Hassan');
    expect(card.questions[0].question).toContain('Yes, size M is in stock!');
    expect(card.approval).toBe('typed-yes');
    expect(f.called('sendDm')).toHaveLength(0);
  });

  it('a model-passed confirmed:true does not release the send', async () => {
    const f = fakes();
    const out = await tools(f)
      .by('inbox_reply')
      .handler({ conversationId: CONV, text: 'hi', confirmed: true }, ctx());
    expect(isConfirmCard(out)).toBe(true);
    expect(f.called('sendDm')).toHaveLength(0);
  });

  it('the approved run sends once, in ctx.workspaceId, with the card time as typingStartedAt', async () => {
    const f = fakes();
    const { card } = await approve(tools(f).by('inbox_reply'), {
      conversationId: CONV,
      text: 'hello',
    });
    const pinned = card.pendingAction!.args[CARD_RAISED_AT] as string;
    expect(typeof pinned).toBe('string');

    const sends = f.called('sendDm');
    expect(sends).toHaveLength(1);
    const [ws, user, threadKey, text, files, opts] = sends[0].args as [
      string,
      string,
      string,
      string,
      unknown,
      { typingStartedAt?: Date },
    ];
    expect([ws, user, threadKey, text, files]).toEqual([
      'ws-1',
      'u1',
      '7:pnid:15551234567',
      'hello',
      undefined,
    ]);
    expect(opts.typingStartedAt?.toISOString()).toBe(pinned);
  });

  it('drops a card time the model made up', async () => {
    const f = fakes();
    await tools(f, { confirmBeforeSend: false })
      .by('inbox_reply')
      .handler(
        {
          conversationId: CONV,
          text: 'hi',
          [CARD_RAISED_AT]: '2000-01-01T00:00:00.000Z',
        },
        ctx(),
      );
    const opts = f.called('sendDm')[0].args[5] as { typingStartedAt?: Date };
    // The turn start, not the model's value.
    expect(opts.typingStartedAt?.toISOString()).toBe(
      '2026-12-24T10:00:00.000Z',
    );
  });

  it('refuses a closed reply window with a clear message and NO card', async () => {
    const f = fakes(
      detail({
        row: row({
          replyWindow: {
            closesAt: new Date(Date.now() - 3600_000).toISOString(),
            state: 'open', // stale row state: the clock decides
          },
        }),
      }),
    );
    await expect(
      tools(f)
        .by('inbox_reply')
        .handler({ conversationId: CONV, text: 'hi' }, ctx()),
    ).rejects.toThrow(/reply window .*closed.*whatsapp_template_send/is);
    expect(f.called('sendDm')).toHaveLength(0);
  });

  it('re-checks the window at send time: an approval after it closed sends nothing', async () => {
    const d = detail();
    const f = fakes(d);
    const tool = tools(f).by('inbox_reply');
    const card = (await tool.handler(
      { conversationId: CONV, text: 'hi' },
      ctx(),
    )) as ConfirmCard;
    d.row.replyWindow = {
      closesAt: new Date(Date.now() - 1000).toISOString(),
      state: 'closed',
    };
    await expect(
      tool.handler(card.pendingAction!.args, { ...ctx(), approved: true }),
    ).rejects.toThrow(/closed/);
    expect(f.called('sendDm')).toHaveLength(0);
  });

  it("another workspace's conversation reads as not found", async () => {
    const f = fakes();
    await expect(
      tools(f)
        .by('inbox_reply')
        .handler(
          { conversationId: CONV, text: 'hi' },
          ctx({ workspaceId: 'ws-2' }),
        ),
    ).rejects.toThrow('No conversation with that id in this workspace.');
    expect(f.called('getDetail')[0].args[0]).toBe('ws-2');
  });

  it('refuses when the platform launch gate is closed', async () => {
    const f = fakes();
    f.refuseLaunch.whatsapp = 'WhatsApp is coming soon.';
    await expect(
      tools(f)
        .by('inbox_reply')
        .handler({ conversationId: CONV, text: 'hi' }, ctx()),
    ).rejects.toThrow('WhatsApp is coming soon.');
  });

  it('warns on the card about a low WhatsApp quality rating', async () => {
    const f = fakes();
    f.quality = 'low';
    const card = (await tools(f)
      .by('inbox_reply')
      .handler({ conversationId: CONV, text: 'hi' }, ctx())) as ConfirmCard;
    expect(card.questions[0].question).toMatch(/LOW quality rating/);
  });

  it('turns a teammate replying first into a plain refusal', async () => {
    const f = fakes();
    f.sendError = new ConflictException({
      code: 'REPLIED_FIRST',
      reply: { by: { name: 'Sara' }, text: 'x', at: 'now' },
    });
    await expect(
      tools(f, { confirmBeforeSend: false })
        .by('inbox_reply')
        .handler({ conversationId: CONV, text: 'hi' }, ctx()),
    ).rejects.toThrow(/Sara replied .*nothing was sent/);
  });

  it('sends a library file and a reply-to, both checked against the conversation', async () => {
    const f = fakes();
    await tools(f, { confirmBeforeSend: false })
      .by('inbox_reply')
      .handler(
        {
          conversationId: CONV,
          text: 'Here it is',
          media: [{ libraryItemId: LIB }],
          replyToMessageId: MSG,
        },
        ctx(),
      );
    const [, , , , files, opts] = f.called('sendDm')[0].args as [
      unknown,
      unknown,
      unknown,
      unknown,
      { kind: string; url: string }[],
      { replyToItemId?: string },
    ];
    expect(files).toEqual([
      expect.objectContaining({
        kind: 'image',
        url: 'https://cdn.example.com/shirt.jpg',
      }),
    ]);
    expect(opts.replyToItemId).toBe(MSG);
    expect(f.called('libraryFindOne')[0].args[0]).toBe('ws-1');
  });

  it('refuses a contact card on a platform that cannot take one', async () => {
    const f = fakes(detail({ row: row({ platform: 'instagram' }) }));
    await expect(
      tools(f)
        .by('inbox_reply')
        .handler(
          {
            conversationId: CONV,
            contact: { name: 'Shop', phones: ['+15550000000'] },
          },
          ctx(),
        ),
    ).rejects.toThrow(/cannot receive contact cards/);
  });

  it('points a comment thread at inbox_comment', async () => {
    const f = fakes(
      detail({ row: row({ kind: 'comment_thread', platform: 'instagram' }) }),
    );
    await expect(
      tools(f)
        .by('inbox_reply')
        .handler({ conversationId: CONV, text: 'hi' }, ctx()),
    ).rejects.toThrow(/inbox_comment/);
  });

  it('never names a Threads person on the card', async () => {
    const f = fakes(
      detail({
        row: row({
          kind: 'mention',
          platform: 'threads',
          title: 'Secret Name',
          replyWindow: { closesAt: null, state: 'none' },
        }),
        comments: [
          comment({
            author: {
              handle: 'secret',
              displayName: 'Secret Name',
              avatarUrl: null,
            },
            text: 'their words',
          }),
        ],
      }),
    );
    const card = (await tools(f)
      .by('inbox_reply')
      .handler(
        { conversationId: CONV, text: 'Thanks!' },
        ctx(),
      )) as ConfirmCard;
    const text = JSON.stringify(card);
    expect(text).not.toContain('Secret Name');
    expect(text).not.toContain('their words');
    expect(text).toContain('Threads conversation');
  });
});

describe('inbox_message', () => {
  const mine = detail({
    timeline: [
      {
        kind: 'message',
        id: MSG,
        from: 'me',
        author: { handle: 'me', displayName: 'Shop', avatarUrl: null },
        text: 'Old text',
        at: '2026-12-24T09:00:00.000Z',
        attachments: [],
        sentBy: null,
        canDelete: true,
        canEdit: true,
      },
    ],
  });

  it('react runs straight away (R1)', async () => {
    const f = fakes(mine);
    await tools(f)
      .by('inbox_message')
      .handler(
        { action: 'react', conversationId: CONV, messageId: MSG, emoji: '👍' },
        ctx(),
      );
    expect(f.called('reactToDm')[0].args).toEqual([
      'ws-1',
      'u1',
      '7:pnid:15551234567',
      MSG,
      '👍',
    ]);
  });

  it('delete always shows a web-only card, even with confirmation off', async () => {
    const f = fakes(mine);
    const card = (await tools(f, { confirmBeforeSend: false })
      .by('inbox_message')
      .handler(
        { action: 'delete', conversationId: CONV, messageId: MSG },
        ctx(),
      )) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    expect(card.alwaysConfirm).toBe(true);
    expect(card.approval).toBe('web-only');
    expect(f.called('deleteDm')).toHaveLength(0);
  });

  it('refuses to delete a message the user did not send', async () => {
    const f = fakes();
    await expect(
      tools(f)
        .by('inbox_message')
        .handler(
          { action: 'delete', conversationId: CONV, messageId: MSG },
          ctx(),
        ),
    ).rejects.toThrow(/Only a message you sent/);
  });
});

describe('inbox_comment', () => {
  const thread = () =>
    detail({
      row: row({
        kind: 'comment_thread',
        platform: 'instagram',
        replyWindow: { closesAt: null, state: 'none' },
      }),
      comments: [comment()],
      timeline: [],
    });

  it('like runs straight away; delete is always a web-only card', async () => {
    const f = fakes(thread());
    const t = tools(f, { confirmBeforeSend: false }).by('inbox_comment');
    await t.handler(
      { action: 'like', conversationId: CONV, commentId: COMMENT },
      ctx(),
    );
    expect(f.called('like')[0].args).toEqual(['ws-1', COMMENT, 'u1', true]);

    const card = (await t.handler(
      { action: 'delete', conversationId: CONV, commentId: COMMENT },
      ctx(),
    )) as ConfirmCard;
    expect(card.alwaysConfirm).toBe(true);
    expect(card.approval).toBe('web-only');
    expect(f.called('commentDelete')).toHaveLength(0);
  });

  it('refuses an action the platform does not allow, with its reason', async () => {
    const d = thread();
    d.comments![0].actions.privateReply = {
      allowed: false,
      reason: 'Only within 7 days',
    };
    const f = fakes(d);
    await expect(
      tools(f)
        .by('inbox_comment')
        .handler(
          {
            action: 'private_reply',
            conversationId: CONV,
            commentId: COMMENT,
            text: 'DM',
          },
          ctx(),
        ),
    ).rejects.toThrow('Only within 7 days');
  });

  it('an approved reply answers that comment with the collision guard', async () => {
    const f = fakes(thread());
    await approve(tools(f).by('inbox_comment'), {
      action: 'reply',
      conversationId: CONV,
      commentId: COMMENT,
      text: 'Size M!',
    });
    const [ws, user, itemId, text, opts] = f.called('reply')[0].args as [
      string,
      string,
      string,
      string,
      { typingStartedAt?: Date },
    ];
    expect([ws, user, itemId, text]).toEqual([
      'ws-1',
      'u1',
      COMMENT,
      'Size M!',
    ]);
    expect(opts.typingStartedAt).toBeInstanceOf(Date);
  });
});
