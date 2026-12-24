import {
  HttpException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { liveWorkspaces } from '../../posts/soft-delete/soft-delete';
import { isPhoneNumber } from 'class-validator';
import type Redis from 'ioredis';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { REDIS_CLIENT } from '../../channels/analytics/redis-client.provider';
import { isMetaGraphError } from '../../channels/services/meta-graph';
import { ChannelService } from '../../channels/services/channel.service';
import { WhatsAppService } from '../../channels/services/whatsapp.service';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import { workspace } from '../../drizzle/schema/workspace.schema';
import { TemplateImageService } from '../../media/template-image.service';
import { usableZone } from '../../email/links/format-when';
import { noteTemplateSent } from '../../whatsapp-campaigns/send-ledger';
import type { TestSendDto } from '../dto/test-send.dto';
import { sendErrorMetaOf, sendErrorOf } from '../lib/send-errors';
import { formatTemplateDate } from '../lib/template-dates';
import { compileSendComponents, sendSupport } from '../lib/template-send';
import { TemplateEventsService } from '../template-events.service';
import { TemplateReadService } from '../template-read.service';
import { phoneNumberIdOf, wabaIdOf } from '../waba-resolver.service';
import { templateError, validationFailed } from '../whatsapp-template-errors';

/** Tests one user may send an hour (spec 5.10). */
export const TEST_SEND_LIMIT = 10;
const HOUR_MS = 3_600_000;
const HOUR_SECONDS = 3600;
/**
 * ioredis (maxRetriesPerRequest: null) queues a command for as long as Redis
 * is down, so the limiter is raced against this timer; the same pattern as
 * `contact-ack-limiter.ts` and `email-once.service.ts` (neither exports its
 * helper). A timeout takes the fail-closed 503 path.
 */
export const LIMITER_TIMEOUT_MS = 2000;

/**
 * INCR, and start the hour's expiry on the first hit, in one step: a crash
 * between the two calls can never leave a counter that never expires.
 */
const COUNT_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n
`;

/**
 * `+14155550134` -> `+1••••••0134`: the country code and the last 4 digits,
 * nothing else. A number whose country code can't be read keeps only its last
 * 4 digits.
 */
export function maskRecipient(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  const last4 = digits.slice(-4);
  const country = parsePhoneNumberFromString(`+${digits}`)?.countryCallingCode;
  const kept =
    country !== undefined && digits.length > country.length + 4 ? country : '';
  const hidden = Math.max(0, digits.length - kept.length - last4.length);
  return `+${kept}${'•'.repeat(hidden)}${last4}`;
}

/** The code a refusal carries, for the audit event. */
function resultOf(failure: unknown): string {
  if (failure instanceof HttpException) {
    const body = failure.getResponse();
    if (typeof body === 'object' && body !== null) {
      const code = (body as { code?: unknown }).code;
      if (typeof code === 'string') return code;
    }
  }
  return 'INTERNAL_ERROR';
}

/** The Redis key of one user's tests in one clock hour. */
export function testSendKey(userId: string, now: number = Date.now()): string {
  return `wa-tpl-test:${userId}:${Math.floor(now / HOUR_MS)}`;
}

/**
 * Send a test of an approved template to a number the caller types (spec 5.10).
 *
 * Why the recipient stays free-form E.164 and is not limited to the caller's
 * own number: the test goes out on the WABA of the caller's own workspace, so
 * Meta bills that account and Meta's own sending limits apply to it; the route
 * needs `inbox:reply` and the tester gate; and at most 10 tests an hour per
 * user get through (a limiter that is down refuses the test, it never lets
 * it through). A tester may also want a colleague's phone.
 *
 * Looks the template up by workspace (then checks the sending number is on the
 * template's WABA), never by channel. Nothing is written to the Inbox. Every
 * test that reaches Meta, accepted or refused, leaves a `test_sent` History
 * event with who sent it, the masked recipient (country code and last 4
 * digits, never the full number) and the outcome. A test the limiter refuses
 * leaves none.
 */
@Injectable()
export class TemplateTestSendService {
  private readonly logger = new Logger(TemplateTestSendService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly reads: TemplateReadService,
    private readonly channels: ChannelService,
    private readonly whatsapp: WhatsAppService,
    private readonly events: TemplateEventsService,
    // Optional so hand-built specs keep their arguments; Nest injects it.
    @Optional() private readonly templateImages?: TemplateImageService,
  ) {}

  async send(
    workspaceId: string,
    userId: string,
    id: string,
    dto: TestSendDto,
  ): Promise<{ messageId: string }> {
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    // A draft has no Meta id yet: it was never a template anyone could send.
    if (!row.metaTemplateId) throw templateError('TEMPLATE_NOT_FOUND');
    if (row.status !== 'APPROVED') {
      throw templateError('TEMPLATE_NOT_SENDABLE', {
        details: { status: row.status },
      });
    }
    if (sendSupport(row) !== 'ok') {
      throw templateError('TEMPLATE_NOT_SENDABLE', {
        details: { status: row.status, reason: 'UNSUPPORTED_TYPE' },
      });
    }

    const to = dto.to.trim();
    if (!to.startsWith('+') || !isPhoneNumber(to)) {
      throw validationFailed([
        {
          path: 'to',
          rule: 'value.phone',
          message: 'Enter a full number that starts with + and a country code.',
        },
      ]);
    }
    // Meta wants digits only, no `+`, spaces or dashes.
    const toWaId = to.replace(/\D/g, '');

    const active = await this.channels.getWorkspaceChannels(workspaceId, {
      platform: 'whatsapp',
      isActive: true,
    });
    const channel = active.find(
      (c) => c.id === dto.channelId && wabaIdOf(c) === row.wabaId,
    );
    if (!channel) {
      throw validationFailed([
        {
          path: 'channelId',
          rule: 'value.channel',
          message: 'Pick a WhatsApp number of this business account.',
        },
      ]);
    }

    // A picture WhatsApp would refuse (a WebP saved as .jpg: Meta 131053)
    // goes as its JPEG copy, as in the Inbox send.
    const values = this.templateImages
      ? await this.templateImages.sendableValues(dto.values)
      : dto.values;
    const compiled = compileSendComponents(row, values);
    if (compiled.issues.length > 0) throw validationFailed(compiled.issues);

    // The token first, so a failure here does not burn one of the user's
    // tests; it still leaves an audit event, with the error as the outcome.
    let accessToken: string;
    try {
      accessToken = await this.channels.getAccessToken(channel.id, workspaceId);
    } catch (err) {
      await this.audit(row, workspaceId, userId, channel.id, to, resultOf(err));
      throw err;
    }

    await this.takeSlot(userId);

    let messageId = '';
    let failure: unknown = null;
    try {
      ({ messageId } = await this.whatsapp.sendTemplate(
        accessToken,
        phoneNumberIdOf(channel),
        toWaId,
        row.name,
        row.language,
        compiled.components,
      ));
      await noteTemplateSent(this.db, row.wabaId, toWaId);
    } catch (err) {
      failure = await this.sendFailure(err, workspaceId, row, to, toWaId);
    }

    // Audit after the Meta call, on accept and on refusal.
    await this.audit(
      row,
      workspaceId,
      userId,
      channel.id,
      to,
      failure === null ? 'sent' : resultOf(failure),
    );
    // sendFailure returns the HttpException/Error to throw (a mapped error or
    // the original one).
    if (failure !== null) throw failure as Error;
    return { messageId };
  }

  /**
   * The `test_sent` History event: who, which number sent it, the masked
   * recipient and the outcome. Best effort: it must never change what the
   * caller is told.
   */
  private async audit(
    row: WhatsAppMessageTemplate,
    workspaceId: string,
    userId: string,
    channelId: number,
    to: string,
    result: string,
  ): Promise<void> {
    const recipient = maskRecipient(to);
    // The History event goes with the template row when it is deleted (ON
    // DELETE CASCADE). This line stays: who sent which template to which
    // (masked) number, and how it ended. Never the full number.
    this.logger.log(
      `test_sent ${JSON.stringify({
        userId,
        workspaceId,
        templateId: row.id,
        channelId,
        recipient,
        result,
      })}`,
    );
    try {
      await this.events.record(this.db, {
        templateId: row.id,
        workspaceId,
        type: 'test_sent',
        data: { channelId, recipient, result },
        actorUserId: userId,
      });
    } catch (err) {
      this.logger.error(
        `test_sent event write failed: ${err instanceof Error ? err.name : typeof err}`,
      );
    }
  }

  /**
   * Counts this test against the user's hour. Over the limit is 429. A limiter
   * that errors fails CLOSED: the test is refused with 503, because letting
   * it through would silently drop the 10-an-hour limit on a route that sends
   * real messages.
   */
  private async takeSlot(userId: string): Promise<void> {
    let count: number;
    let timer: NodeJS.Timeout | undefined;
    try {
      // Fail-closed is intended. A timed-out eval is only abandoned, not
      // cancelled: ioredis keeps it queued and it may still INCR once Redis is
      // back, so a test refused with 503 can still use up one of the 10.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`redis timeout after ${LIMITER_TIMEOUT_MS} ms`)),
          LIMITER_TIMEOUT_MS,
        );
      });
      count = Number(
        await Promise.race([
          this.redis.eval(COUNT_SCRIPT, 1, testSendKey(userId), HOUR_SECONDS),
          timeout,
        ]),
      );
    } catch (err) {
      this.logger.warn(
        `test-send limiter unavailable: ${err instanceof Error ? err.name : typeof err}`,
      );
      throw new HttpException(
        {
          statusCode: 503,
          code: 'META_UNAVAILABLE',
          // NEW copy: the table's META_UNAVAILABLE says "Couldn’t reach Meta",
          // which is not what happened here.
          message:
            'Test sends are unavailable right now. Try again in a minute.',
        },
        503,
      );
    } finally {
      clearTimeout(timer);
    }
    if (count > TEST_SEND_LIMIT) throw templateError('RATE_LIMITED');
  }

  /** A Meta refusal in the spec 5.0 envelope; anything else passes through. */
  private async sendFailure(
    err: unknown,
    workspaceId: string,
    row: WhatsAppMessageTemplate,
    to: string,
    toWaId: string,
  ): Promise<unknown> {
    if (!isMetaGraphError(err)) return err;
    // No answer from Meta at all: not a refusal of this template.
    if (err.type === 'NETWORK') return templateError('META_UNAVAILABLE');
    const mapped = sendErrorOf(sendErrorMetaOf(err), {
      firstName: to,
      templateName: row.name,
      category: row.category,
      recipient: toWaId,
      pausedUntil: row.pausedUntil
        ? formatTemplateDate(
            row.pausedUntil,
            await this.zoneOf(workspaceId),
            'time',
            new Date(),
          )
        : null,
    });
    return new HttpException(
      {
        statusCode: mapped.httpStatus,
        code: mapped.code,
        message: mapped.title,
        details: { detail: mapped.detail, metaCode: mapped.metaCode },
      },
      mapped.httpStatus,
    );
  }

  private async zoneOf(workspaceId: string): Promise<string> {
    try {
      const [ws] = await this.db
        .select({ timezone: workspace.timezone })
        .from(workspace)
        .where(and(eq(workspace.id, workspaceId), liveWorkspaces()))
        .limit(1);
      return usableZone(ws?.timezone ?? 'UTC');
    } catch {
      return 'UTC';
    }
  }
}
