import { EmailButton } from '../../render/components/button';
import { DetailRows } from '../../render/components/detail-rows';
import { Heading, Paragraph } from '../../render/components/text';
import { defineTemplate } from '../define-template';

export interface AiCreditsAlertProps {
  /** 80 = warning, 100 = out for the month. */
  threshold: 80 | 100;
  workspaceName: string;
  /** Already formatted, e.g. `8,000`. */
  used: string;
  limit: string;
  /** The day the month's credits start over, formatted; null = unknown. */
  resetsOn: string | null;
  billingUrl: string;
}

const BILLING_URL = 'https://app.schedura.test/w/ws_1/settings/billing';

function intro(p: AiCreditsAlertProps): string {
  if (p.threshold === 100) {
    return `${p.workspaceName} has used all of this month's AI credits, so AI writing, Maestro and drip content are paused${
      p.resetsOn ? ` until ${p.resetsOn}` : ''
    }. Buy more credits or change plan to carry on now.`;
  }
  return `${p.workspaceName} has used 80% of this month's AI credits. When they run out, AI writing, Maestro and drip content pause${
    p.resetsOn ? ` until ${p.resetsOn}` : ''
  }.`;
}

/**
 * The monthly AI-credit alert, at 80% and at 100% (audit #9). Monthly only:
 * the DAILY thresholds ring the bell and nothing else, because an email on
 * every busy day trains people to filter the one that matters.
 */
export const AI_CREDITS_ALERT = defineTemplate<AiCreditsAlertProps>({
  id: 'ai-credits-alert',
  category: 'billing',
  event: 'billing_alert',
  footer: 'billing',
  subject: (p) =>
    p.threshold === 100
      ? `${p.workspaceName} is out of AI credits for this month`
      : `${p.workspaceName} has used 80% of this month's AI credits`,
  preheader: (p) =>
    p.threshold === 100
      ? 'AI features are paused until your credits start over.'
      : `${p.used} of ${p.limit} credits used.`,
  Body: (p) => (
    <>
      <Heading>
        {p.threshold === 100
          ? "You've used this month's AI credits"
          : "You've used 80% of this month's AI credits"}
      </Heading>
      <Paragraph>{intro(p)}</Paragraph>
      <DetailRows
        title="This month"
        rows={[
          { label: 'Used', value: `${p.used} of ${p.limit} credits` },
          ...(p.resetsOn ? [{ label: 'Starts over', value: p.resetsOn }] : []),
        ]}
      />
      <EmailButton href={p.billingUrl} variant="primary">
        {p.threshold === 100 ? 'Get more credits' : 'See usage'}
      </EmailButton>
    </>
  ),
  fixture: {
    threshold: 80,
    workspaceName: 'Rehman Workspace',
    used: '8,000',
    limit: '10,000',
    resetsOn: 'Jan 1, 2027',
    billingUrl: BILLING_URL,
  },
  variants: {
    'out-of-credits': {
      threshold: 100,
      workspaceName: 'Rehman Workspace',
      used: '10,000',
      limit: '10,000',
      resetsOn: 'Jan 1, 2027',
      billingUrl: BILLING_URL,
    },
  },
});
