import type { ConfigService } from '@nestjs/config';
import {
  BRIDGE_WEB_APPROVAL_TEXT,
  MaestroBridgeProcessor,
} from './maestro-bridge.processor';
import { MaestroLaunch } from '../../maestro-launch';
import type { PendingChoice } from '../services/bridge-link.service';
import type { HeadlessTurnResult } from '../../services/maestro.service';

/**
 * Confirm cards on the chat bridges are answered through the SERVER: a pick on
 * a typed-yes card goes back as `runHeadlessTurn({ approval })`, never as chat
 * text the model is hoped to act on (the capability gate ignores a model's
 * `confirmed:true`, so a text answer would loop forever). A web-only card
 * offers nothing to tap. ask_user questions keep the text path.
 */

const PNID = 'pnid-maestro';
const YES = 'Yes, send it';
const NO = 'No, cancel';

const APPROVAL_PENDING: PendingChoice = {
  kind: 'approval',
  items: [YES, NO],
  labels: [YES, NO],
  messageId: 'msg-card',
  conversationId: 'conv-card',
  yesLabel: YES,
  approval: 'typed-yes',
};

function makeLink(pending?: PendingChoice) {
  return {
    id: 'link-1',
    userId: 'user-1',
    channel: 'telegram',
    externalId: '42',
    defaultWorkspaceId: 'ws-1',
    metadata: pending ? { pending } : {},
  };
}

function build(opts: { pending?: PendingChoice; result?: HeadlessTurnResult }) {
  const env: Record<string, string | undefined> = {
    MAESTRO_ENABLED: 'true',
    MAESTRO_WHATSAPP_PHONE_NUMBER_ID: PNID,
    MAESTRO_WHATSAPP_TOKEN: 'wa-token',
    MAESTRO_TELEGRAM_BOT_TOKEN: 'tg-token',
  };
  const config = { get: (key: string) => env[key] } as unknown as ConfigService;

  const tg = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    answerCallbackQuery: jest.fn().mockResolvedValue(undefined),
  };
  const telegram = { forToken: jest.fn(() => tg) };
  const whatsapp = { sendText: jest.fn().mockResolvedValue(undefined) };
  const link = makeLink(opts.pending);
  const links = {
    findLink: jest.fn().mockResolvedValue(link),
    verifyLinkToken: jest.fn(),
    upsertLink: jest.fn(),
    getThread: jest.fn().mockResolvedValue({
      conversationId: 'conv-thread',
      updatedAt: new Date(),
    }),
    touchThread: jest.fn().mockResolvedValue(undefined),
    setThreadConversation: jest.fn().mockResolvedValue(undefined),
    setPending: jest.fn().mockResolvedValue(undefined),
    resetThread: jest.fn(),
    setDefaultWorkspace: jest.fn(),
  };
  const maestro = {
    createConversation: jest.fn().mockResolvedValue({ id: 'conv-new' }),
    runHeadlessTurn: jest
      .fn()
      .mockResolvedValue(opts.result ?? { text: 'Done — sent.' }),
  };
  const processor = new MaestroBridgeProcessor(
    links as never,
    maestro as never,
    telegram as never,
    whatsapp as never,
    { findAllByUser: jest.fn().mockResolvedValue([]) } as never,
    { emit: jest.fn() } as never,
    config,
    new MaestroLaunch(config),
    { findOne: jest.fn() } as never,
  );
  return { processor, tg, whatsapp, links, maestro };
}

type BridgeJob = Parameters<MaestroBridgeProcessor['process']>[0];
const job = (data: Record<string, unknown>) =>
  ({ data }) as unknown as BridgeJob;

const tgText = (text: string) =>
  job({
    channel: 'telegram',
    update: {
      update_id: 1,
      message: { chat: { id: 42 }, from: { id: 42 }, text },
    },
  });

const tgTap = (index: number) =>
  job({
    channel: 'telegram',
    update: {
      update_id: 2,
      callback_query: {
        id: 'cb-1',
        from: { id: 42 },
        message: { chat: { id: 42 } },
        data: `p:${index}`,
      },
    },
  });

const waText = (text: string) =>
  job({
    channel: 'whatsapp',
    payload: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: PNID },
                contacts: [{ wa_id: '923001234567', profile: { name: 'A' } }],
                messages: [
                  {
                    id: 'wamid.1',
                    from: '923001234567',
                    timestamp: '1700000000',
                    type: 'text',
                    text: { body: text },
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  });

/** A mock's recorded calls, typed for indexing. */
function callsOf(fn: jest.Mock): unknown[][] {
  return fn.mock.calls as unknown[][];
}

function turnArgs(h: ReturnType<typeof build>) {
  expect(h.maestro.runHeadlessTurn).toHaveBeenCalledTimes(1);
  return callsOf(h.maestro.runHeadlessTurn)[0][0] as {
    conversationId: string;
    message: string;
    approval?: { messageId: string; option: string };
  };
}

const CARD_QUESTION = {
  header: 'Confirm',
  question: 'Publish "Hello" to X now?',
  options: [YES, NO],
  multiSelect: false,
};

describe('MaestroBridgeProcessor confirm-card approvals', () => {
  describe('answering a typed-yes card', () => {
    it.each(['yes', 'YES', 'y', 'Haan', 'ha', 'yes!'])(
      'a typed "%s" on Telegram is sent as an approval of the card, not as text',
      async (typed) => {
        const h = build({ pending: APPROVAL_PENDING });

        await h.processor.process(tgText(typed));

        const args = turnArgs(h);
        expect(args.approval).toEqual({ messageId: 'msg-card', option: YES });
        // The card's own conversation, not whatever the thread rolled to.
        expect(args.conversationId).toBe('conv-card');
      },
    );

    it('a typed "haan" on WhatsApp is sent as an approval of the card', async () => {
      const h = build({ pending: APPROVAL_PENDING });

      await h.processor.process(waText('haan'));

      expect(turnArgs(h).approval).toEqual({
        messageId: 'msg-card',
        option: YES,
      });
    });

    it('a tap on the yes button is sent as an approval of the card', async () => {
      const h = build({ pending: APPROVAL_PENDING });

      await h.processor.process(tgTap(0));

      expect(turnArgs(h).approval).toEqual({
        messageId: 'msg-card',
        option: YES,
      });
    });

    it.each(['no', 'Cancel', 'nahi'])(
      'a typed "%s" sends a DECLINED approval (the cancel option)',
      async (typed) => {
        const h = build({ pending: APPROVAL_PENDING });

        await h.processor.process(tgText(typed));

        expect(turnArgs(h).approval).toEqual({
          messageId: 'msg-card',
          option: NO,
        });
      },
    );

    it('clears the pending card before the turn, whatever the server makes of it', async () => {
      // A stale/replayed card resolves to null inside streamMessage and runs
      // as a normal turn — the bridge must not keep offering it.
      const h = build({ pending: APPROVAL_PENDING });

      await h.processor.process(tgText('yes'));

      expect(h.links.setPending).toHaveBeenCalledWith('link-1', null);
      const clearOrder = h.links.setPending.mock.invocationCallOrder[0];
      const runOrder = h.maestro.runHeadlessTurn.mock.invocationCallOrder[0];
      expect(clearOrder).toBeLessThan(runOrder);
    });

    it('an unrelated Telegram message is a normal turn and drops the pending card', async () => {
      const h = build({ pending: APPROVAL_PENDING });

      await h.processor.process(tgText('what is in my inbox?'));

      const args = turnArgs(h);
      expect(args.approval).toBeUndefined();
      expect(args.message).toBe('what is in my inbox?');
      expect(h.links.setPending).toHaveBeenCalledWith('link-1', null);
    });
  });

  describe('answering a web-only card', () => {
    const WEB_ONLY: PendingChoice = {
      ...APPROVAL_PENDING,
      approval: 'web-only',
    };

    it.each(['no', 'Cancel', 'nahi', NO, '2'])(
      'a typed "%s" DECLINES it through the server (nothing runs on decline)',
      async (typed) => {
        const h = build({ pending: WEB_ONLY });

        await h.processor.process(tgText(typed));

        expect(turnArgs(h).approval).toEqual({
          messageId: 'msg-card',
          option: NO,
        });
        expect(h.links.setPending).toHaveBeenCalledWith('link-1', null);
      },
    );

    it.each(['yes', 'Haan', 'y', YES, '1'])(
      'a typed "%s" does NOT approve it — it re-sends the approve-in-Schedura line',
      async (typed) => {
        const h = build({ pending: WEB_ONLY });

        await h.processor.process(tgText(typed));

        expect(h.maestro.runHeadlessTurn).not.toHaveBeenCalled();
        const sent = callsOf(h.tg.sendMessage).map((c) => String(c[1]));
        expect(sent).toContain(BRIDGE_WEB_APPROVAL_TEXT);
        // Still open, so a later "no" can cancel it.
        expect(h.links.setPending).not.toHaveBeenCalled();
      },
    );

    it('a typed "haan" on WhatsApp does not approve it either', async () => {
      const h = build({ pending: WEB_ONLY });

      await h.processor.process(waText('haan'));

      expect(h.maestro.runHeadlessTurn).not.toHaveBeenCalled();
      const bodies = callsOf(h.whatsapp.sendText).map((c) => String(c[3]));
      expect(bodies).toContain(BRIDGE_WEB_APPROVAL_TEXT);
    });

    it('a card with no recorded mode is treated as web-only', async () => {
      const legacy: PendingChoice = { ...APPROVAL_PENDING };
      delete legacy.approval;
      const h = build({ pending: legacy });

      await h.processor.process(tgText('yes'));

      expect(h.maestro.runHeadlessTurn).not.toHaveBeenCalled();
    });
  });

  describe('rendering a confirm card', () => {
    it('a typed-yes card offers its options and records a pending approval', async () => {
      const h = build({
        result: {
          text: '',
          question: { questions: [CARD_QUESTION] },
          confirm: {
            messageId: 'msg-new',
            yesLabel: YES,
            approval: 'typed-yes',
          },
        },
      });

      await h.processor.process(tgText('post hello to x'));

      expect(h.links.setPending).toHaveBeenCalledWith('link-1', {
        kind: 'approval',
        items: [YES, NO],
        labels: [YES, NO],
        messageId: 'msg-new',
        conversationId: 'conv-thread',
        yesLabel: YES,
        approval: 'typed-yes',
      });
      const withButtons = callsOf(h.tg.sendMessage).find(
        (c) => (c[2] as { replyMarkup?: unknown } | undefined)?.replyMarkup,
      );
      expect(withButtons?.[1]).toBe(CARD_QUESTION.question);
    });

    it('a web-only card sends the approve-in-Schedura line and offers no buttons', async () => {
      const h = build({
        result: {
          text: '',
          question: { questions: [CARD_QUESTION] },
          confirm: {
            messageId: 'msg-new',
            yesLabel: YES,
            approval: 'web-only',
          },
        },
      });

      await h.processor.process(tgText('remove Sara from the team'));

      const sent = callsOf(h.tg.sendMessage);
      expect(
        sent.some((c) => String(c[1]).includes(BRIDGE_WEB_APPROVAL_TEXT)),
      ).toBe(true);
      expect(
        sent.some(
          (c) => (c[2] as { replyMarkup?: unknown } | undefined)?.replyMarkup,
        ),
      ).toBe(false);
      // Recorded so a typed "no" can cancel it — flagged web-only, so a yes
      // never can.
      expect(h.links.setPending).toHaveBeenCalledWith('link-1', {
        kind: 'approval',
        items: [YES, NO],
        labels: [YES, NO],
        messageId: 'msg-new',
        conversationId: 'conv-thread',
        yesLabel: YES,
        approval: 'web-only',
      });
    });

    it('a web-only card on WhatsApp sends no numbered list', async () => {
      const h = build({
        result: {
          text: '',
          question: { questions: [CARD_QUESTION] },
          confirm: {
            messageId: 'msg-new',
            yesLabel: YES,
            approval: 'web-only',
          },
        },
      });

      await h.processor.process(waText('delete the draft'));

      const bodies = callsOf(h.whatsapp.sendText).map((c) => String(c[3]));
      expect(bodies.some((b) => b.includes(BRIDGE_WEB_APPROVAL_TEXT))).toBe(
        true,
      );
      expect(bodies.some((b) => b.includes('Reply with the number'))).toBe(
        false,
      );
    });
  });

  describe('ask_user questions (no pendingAction)', () => {
    it('render as a question choice and feed the pick back as text', async () => {
      const pending: PendingChoice = {
        kind: 'question',
        items: ['Morning', 'Evening'],
        labels: ['Morning', 'Evening'],
      };
      const h = build({ pending });

      await h.processor.process(tgTap(1));

      const args = turnArgs(h);
      expect(args.message).toBe('Evening');
      expect(args.approval).toBeUndefined();
    });

    it('a typed "yes" on an open ask_user question is plain text, not an approval', async () => {
      const pending: PendingChoice = {
        kind: 'question',
        items: ['Morning', 'Evening'],
        labels: ['Morning', 'Evening'],
      };
      const h = build({ pending });

      await h.processor.process(waText('yes'));

      const args = turnArgs(h);
      expect(args.approval).toBeUndefined();
      expect(args.message).toBe('yes');
    });

    it('a question without confirm facts is stored as kind question', async () => {
      const h = build({
        result: {
          text: '',
          question: {
            questions: [
              {
                header: 'When',
                question: 'When should it go out?',
                options: ['Morning', 'Evening'],
                multiSelect: false,
              },
            ],
          },
        },
      });

      await h.processor.process(tgText('schedule it'));

      expect(h.links.setPending).toHaveBeenCalledWith('link-1', {
        kind: 'question',
        items: ['Morning', 'Evening'],
        labels: ['Morning', 'Evening'],
      });
    });
  });
});
