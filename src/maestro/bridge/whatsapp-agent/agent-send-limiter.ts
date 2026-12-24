import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { AgentCoordinationStore } from './agent-coordination.store';

/** DI token of the one limiter MaestroModule builds (shared by every caller). */
export const WA_AGENT_LIMITER = 'WA_AGENT_LIMITER';

/** WhatsApp's per-agent limits, rolling 60 s (manual §6). */
export const AGENT_SEND_LIMIT_PER_MIN = 12;
export const AGENT_STATUS_LIMIT_PER_MIN = 12;
/** Each media method (POST / GET / DELETE /media) has its OWN 12/min (§6). */
export const AGENT_MEDIA_LIMIT_PER_MIN = 12;
const WINDOW_MS = 60_000;

/** One counter per media method, per agent (manual §6). */
export type AgentMediaMethod = 'get' | 'post' | 'delete';

/** The Redis window key of one bucket -- exported so specs can read it. */
export function limiterKey(
  bucket: 'messages' | 'statuses' | `media-${AgentMediaMethod}`,
  agentKey: string,
): string {
  return `wa-agent-rate:${bucket}:${agentKey}`;
}

export interface AgentSendLimiterOptions {
  /** Longest a send waits for a slot before going anyway (WhatsApp then 429s). */
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Keeps one agent's outbound traffic inside WhatsApp's limits.
 *
 * - **Sends are serialised per agent** -- the manual: "Do not issue concurrent
 *   sends to the same recipient, as ordering between concurrent sends is not
 *   guaranteed" (§1). A per-agent promise chain in this process does it; one
 *   agent's turns are handled by one processor job at a time in practice.
 * - **A send over the limit WAITS for its slot** instead of failing, so a long
 *   Maestro answer split into several messages arrives late but complete.
 *   The window is shared through Redis, so two processes count together.
 * - **Statuses (read receipt / typing) never wait**: they are cosmetic, so one
 *   over the limit is simply skipped.
 * - **Media calls** count in their own per-method window. `media()` waits for
 *   a slot (an inbound file must be fetched to answer at all); `tryMedia()`
 *   never waits (an outbound upload that would delay the reply is skipped
 *   and the file goes as a link instead).
 *
 * Fail open on a Redis error: WhatsApp enforces the hard limit itself and the
 * transport backs off on 429, so an unreachable Redis costs at worst a retry,
 * never a lost reply.
 */
export class AgentSendLimiter {
  private readonly logger = new Logger(AgentSendLimiter.name);
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly maxWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly store: AgentCoordinationStore,
    opts: AgentSendLimiterOptions = {},
  ) {
    this.maxWaitMs = opts.maxWaitMs ?? 120_000;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Run `fn` (one POST /messages) after every earlier send of this agent has
   * settled and a rate slot is free. A failure of `fn` rejects only its own
   * caller; the chain carries on.
   */
  send<T>(agentKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(agentKey) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        await this.waitForSlot(limiterKey('messages', agentKey));
        return fn();
      });
    const tail = run.catch(() => undefined);
    this.chains.set(agentKey, tail);
    void tail.then(() => {
      if (this.chains.get(agentKey) === tail) this.chains.delete(agentKey);
    });
    return run;
  }

  /** One status slot if free right now; false = skip this status. */
  tryStatus(agentKey: string): Promise<boolean> {
    return this.trySlot(
      limiterKey('statuses', agentKey),
      AGENT_STATUS_LIMIT_PER_MIN,
    );
  }

  /**
   * Run one media call (`GET /media/<id>`, `POST /media`, ...) once a slot of
   * that method's window is free. Not serialised: media calls carry no order.
   */
  async media<T>(
    agentKey: string,
    method: AgentMediaMethod,
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.waitForSlot(
      limiterKey(`media-${method}`, agentKey),
      AGENT_MEDIA_LIMIT_PER_MIN,
    );
    return fn();
  }

  /** One media slot if free right now; false = do without this call. */
  tryMedia(agentKey: string, method: AgentMediaMethod): Promise<boolean> {
    return this.trySlot(
      limiterKey(`media-${method}`, agentKey),
      AGENT_MEDIA_LIMIT_PER_MIN,
    );
  }

  private async trySlot(key: string, limit: number): Promise<boolean> {
    try {
      const wait = await this.store.takeSlot(
        key,
        limit,
        WINDOW_MS,
        this.now(),
        randomUUID(),
      );
      return wait === 0;
    } catch {
      return true;
    }
  }

  private async waitForSlot(
    key: string,
    limit: number = AGENT_SEND_LIMIT_PER_MIN,
  ): Promise<void> {
    const started = this.now();
    for (;;) {
      let wait: number;
      try {
        wait = await this.store.takeSlot(
          key,
          limit,
          WINDOW_MS,
          this.now(),
          randomUUID(),
        );
      } catch (err) {
        this.logger.warn(
          `send limiter unavailable, sending anyway: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return;
      }
      if (wait <= 0) return;
      if (this.now() - started + wait > this.maxWaitMs) return;
      await this.sleep(wait);
    }
  }
}
