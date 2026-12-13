import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { AgentCoordinationStore } from './agent-coordination.store';

/** WhatsApp's per-agent limits, rolling 60 s (manual §6). */
export const AGENT_SEND_LIMIT_PER_MIN = 12;
export const AGENT_STATUS_LIMIT_PER_MIN = 12;
const WINDOW_MS = 60_000;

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
        await this.waitForSlot(agentKey);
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
  async tryStatus(agentKey: string): Promise<boolean> {
    try {
      const wait = await this.store.takeSlot(
        `wa-agent-rate:statuses:${agentKey}`,
        AGENT_STATUS_LIMIT_PER_MIN,
        WINDOW_MS,
        this.now(),
        randomUUID(),
      );
      return wait === 0;
    } catch {
      return true;
    }
  }

  private async waitForSlot(agentKey: string): Promise<void> {
    const started = this.now();
    for (;;) {
      let wait: number;
      try {
        wait = await this.store.takeSlot(
          `wa-agent-rate:messages:${agentKey}`,
          AGENT_SEND_LIMIT_PER_MIN,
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
