import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { hostname } from 'os';
import { QUEUES } from '../../../queue/queue.module';
import {
  processRole,
  runsQueues,
} from '../../../common/process-role/process-role';
import { dedupById } from '../../../channels/utils/webhook-dedup.util';
import { decrypt } from '../../../common/utils/encryption.util';
import { NotificationEmitterService } from '../../../notifications/notification-emitter.service';
import { MaestroLaunch } from '../../maestro-launch';
import {
  AgentApiError,
  WhatsAppAgentApiClient,
  type AgentContact,
  type AgentInboundMessage,
} from './agent-api.client';
import {
  WA_AGENT_STORE_TOKEN,
  type AgentCoordinationStore,
} from './agent-coordination.store';
import {
  WhatsAppAgentRepository,
  type PollableAgent,
} from './whatsapp-agent.repository';

/** Data of one `whatsapp-agent-update` job on the MAESTRO_BRIDGE queue. */
export interface WhatsAppAgentJobData {
  channel: 'whatsapp-agent';
  agentRowId: string;
  message: AgentInboundMessage;
  profileName: string | null;
}

export const WA_AGENT_JOB_NAME = 'whatsapp-agent-update';

export interface AgentPollerTuning {
  /** How many agents ONE process polls at most. Extra replicas take the rest. */
  maxPollers: number;
  reconcileMs: number;
  leaseTtlMs: number;
  /** Minimum gap between two poll starts per agent: 4 s keeps us under 15/min. */
  minPollIntervalMs: number;
  /** Server-side hold, 0-25 s (manual §2). */
  pollTimeoutSec: number;
  /** After a 409 (someone else polls this agent), stay away this long. */
  conflictBackoffMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /**
   * Messages older than connected_at minus this are a backlog and are dropped
   * (the first poll reads from offset 0, which replays up to 30 days, §2).
   * The slack absorbs second-granularity timestamps and clock skew.
   */
  backlogGraceSec: number;
  shutdownWaitMs: number;
}

export const DEFAULT_POLLER_TUNING: AgentPollerTuning = {
  maxPollers: 300,
  reconcileMs: 10_000,
  leaseTtlMs: 60_000,
  minPollIntervalMs: 4_000,
  pollTimeoutSec: 25,
  conflictBackoffMs: 30_000,
  backoffBaseMs: 2_000,
  backoffMaxMs: 60_000,
  backlogGraceSec: 30,
  shutdownWaitMs: 5_000,
};

export const WA_AGENT_POLLER_TUNING = 'WA_AGENT_POLLER_TUNING';

/** Lease key for one agent row. */
export function pollLeaseKey(agentRowId: string): string {
  return `wa-agent-poll:${agentRowId}`;
}

/** True when a message predates the connection (minus the grace). */
export function isBacklog(
  m: Pick<AgentInboundMessage, 'timestamp'>,
  connectedAt: Date,
  graceSec: number,
): boolean {
  const ts = Number(m.timestamp);
  if (!Number.isFinite(ts)) return false;
  return ts < Math.floor(connectedAt.getTime() / 1000) - graceSec;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

interface RunningLoop {
  abort: AbortController;
  done: Promise<void>;
}

/**
 * Long-polls the WhatsApp Agent Platform for every connected agent and feeds
 * each inbound message into the existing MAESTRO_BRIDGE queue, so the Maestro
 * turn path (retries, dedup, drain, queue monitor) is the Telegram one.
 *
 * A BullMQ job is the wrong shape for a connection held 25 s forever, so this
 * is a service: it runs only where queues run (`ROLE` all / worker --
 * `QueueRoleGate` only pauses WorkerHosts, so the role is checked here).
 *
 * ONE poller per agent (a second poll is replaced with 409, manual §5): every
 * `reconcileMs` the live rows are listed and each unowned one is claimed with
 * a Redis lease; each loop iteration renews it (compare-and-PEXPIRE) and stops
 * the loop if it is no longer ours.
 *
 * Ordering per poll: enqueue every message FIRST, then store next_offset. A
 * crash in between re-reads the same messages on restart, and the dedup key
 * (`wa-agent-<row>-<wamid>`, 24 h) drops the duplicates -- at-least-once in,
 * exactly-once into Maestro.
 */
@Injectable()
export class AgentPollerSupervisor
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(AgentPollerSupervisor.name);
  private readonly tuning: AgentPollerTuning;
  readonly instanceId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  private readonly running = new Map<string, RunningLoop>();
  private readonly cooldownUntil = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private reconciling: Promise<void> | null = null;
  private stopping = false;

  constructor(
    private readonly repo: WhatsAppAgentRepository,
    private readonly api: WhatsAppAgentApiClient,
    @Inject(WA_AGENT_STORE_TOKEN)
    private readonly store: AgentCoordinationStore,
    @InjectQueue(QUEUES.MAESTRO_BRIDGE) private readonly queue: Queue,
    private readonly notifier: NotificationEmitterService,
    private readonly launch: MaestroLaunch,
    private readonly config: ConfigService,
    @Optional()
    @Inject(WA_AGENT_POLLER_TUNING)
    tuning?: Partial<AgentPollerTuning>,
  ) {
    // MAESTRO_WA_AGENT_MAX_POLLERS: a non-negative integer, 0 = polling off.
    // Unset or junk keeps the default rather than guessing.
    const raw = this.config.get<string>('MAESTRO_WA_AGENT_MAX_POLLERS');
    const max = raw === undefined || raw === '' ? NaN : Number(raw);
    this.tuning = {
      ...DEFAULT_POLLER_TUNING,
      ...(Number.isInteger(max) && max >= 0 ? { maxPollers: max } : {}),
      ...tuning,
    };
  }

  /** Agents this process polls right now (ops / specs). */
  get activeAgentIds(): string[] {
    return [...this.running.keys()];
  }

  onApplicationBootstrap(): void {
    if (!runsQueues(processRole())) return;
    this.start();
  }

  start(): void {
    if (this.timer || this.stopping) return;
    if (this.tuning.maxPollers === 0) {
      this.logger.log(
        'WhatsApp agent polling off (MAESTRO_WA_AGENT_MAX_POLLERS=0)',
      );
      return;
    }
    this.timer = setInterval(
      () => void this.reconcile(),
      this.tuning.reconcileMs,
    );
    this.timer.unref?.();
    void this.reconcile();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const loops = [...this.running.values()];
    for (const l of loops) l.abort.abort();
    await Promise.race([
      Promise.allSettled(loops.map((l) => l.done)),
      new Promise((r) => setTimeout(r, this.tuning.shutdownWaitMs).unref?.()),
    ]);
  }

  /** One pass: stop loops for rows that are gone, claim rows nobody polls. */
  reconcile(): Promise<void> {
    if (!this.reconciling) {
      this.reconciling = this.doReconcile().finally(() => {
        this.reconciling = null;
      });
    }
    return this.reconciling;
  }

  private async doReconcile(): Promise<void> {
    if (this.stopping) return;
    let rows: PollableAgent[];
    try {
      rows = await this.repo.listPollable();
    } catch (err) {
      this.logger.warn(`reconcile: could not list agents: ${errText(err)}`);
      return;
    }
    // A user who is not (or no longer) allowed Maestro costs no polls.
    const wanted = new Map(
      rows
        .filter((r) => this.launch.isEnabledFor(r.email))
        .map((r) => [r.id, r]),
    );
    for (const [id, loop] of this.running) {
      if (!wanted.has(id)) loop.abort.abort();
    }
    const now = Date.now();
    for (const row of wanted.values()) {
      if (this.stopping) return;
      if (this.running.has(row.id)) continue;
      if (this.running.size >= this.tuning.maxPollers) break;
      if ((this.cooldownUntil.get(row.id) ?? 0) > now) continue;
      let claimed = false;
      try {
        claimed = await this.store.acquireLease(
          pollLeaseKey(row.id),
          this.instanceId,
          this.tuning.leaseTtlMs,
        );
      } catch (err) {
        // Fail closed: without Redis we cannot prove nobody else polls.
        this.logger.warn(`reconcile: lease unavailable: ${errText(err)}`);
        return;
      }
      if (claimed) this.startLoop(row);
    }
  }

  private startLoop(row: PollableAgent): void {
    const abort = new AbortController();
    const done = this.loop(row, abort.signal)
      .catch((err) => {
        this.logger.error(`agent ${row.id} poll loop crashed: ${errText(err)}`);
      })
      .finally(async () => {
        this.running.delete(row.id);
        await this.store
          .releaseLease(pollLeaseKey(row.id), this.instanceId)
          .catch(() => undefined);
      });
    this.running.set(row.id, { abort, done });
  }

  private async loop(row: PollableAgent, signal: AbortSignal): Promise<void> {
    const t = this.tuning;
    let apiKey: string;
    try {
      apiKey = decrypt(row.apiKeyEncrypted);
    } catch {
      // ENCRYPTION_KEY mismatch, not a bad WhatsApp key: never mark broken.
      this.logger.error(`agent ${row.id}: stored key does not decrypt`);
      this.cooldownUntil.set(row.id, Date.now() + 10 * 60_000);
      return;
    }
    // First start: offset=0, never the offset-less head (a 204 carries no
    // next_offset and offset-less polls can miss messages, manual §2). The
    // backlog that replays is cut off by connected_at below.
    let offset = row.pollOffset ?? '0';
    let failures = 0;
    let lastStart = 0;

    while (!signal.aborted) {
      await abortableSleep(
        lastStart + t.minPollIntervalMs - Date.now(),
        signal,
      );
      if (signal.aborted) break;
      let ours = false;
      try {
        ours = await this.store.renewLease(
          pollLeaseKey(row.id),
          this.instanceId,
          t.leaseTtlMs,
        );
      } catch {
        ours = false;
      }
      if (!ours) break;
      lastStart = Date.now();

      try {
        const r = await this.api.getUpdates(
          apiKey,
          { offset, limit: 100, timeout: t.pollTimeoutSec },
          signal,
        );
        if (r.status === 200) {
          for (const m of r.messages) {
            if (isBacklog(m, row.connectedAt, t.backlogGraceSec)) continue;
            await this.enqueue(row.id, m, r.contacts);
          }
          // Only now: everything above is safely queued.
          await this.repo.recordPoll(row.id, {
            nextOffset: r.nextOffset,
            agentId: r.agentId,
          });
          offset = r.nextOffset;
        } else if (failures > 0) {
          await this.repo.recordPoll(row.id, {});
        }
        failures = 0;
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof AgentApiError && err.isKeyRejected()) {
          await this.markBroken(row, err);
          break;
        }
        if (err instanceof AgentApiError && err.isPollReplaced()) {
          this.logger.warn(`agent ${row.id}: another poll replaced ours (409)`);
          this.cooldownUntil.set(row.id, Date.now() + t.conflictBackoffMs);
          break;
        }
        failures += 1;
        await this.repo
          .recordFailure(
            row.id,
            err instanceof AgentApiError ? err.code : null,
            errText(err),
          )
          .catch(() => undefined);
        const exp = Math.min(
          t.backoffMaxMs,
          t.backoffBaseMs * 2 ** (failures - 1),
        );
        await abortableSleep(exp / 2 + Math.random() * (exp / 2), signal);
      }
    }
  }

  private async enqueue(
    agentRowId: string,
    message: AgentInboundMessage,
    contacts: AgentContact[],
  ): Promise<void> {
    const profileName =
      contacts.find((c) => c.wa_id === message.from)?.profile?.name ?? null;
    const data: WhatsAppAgentJobData = {
      channel: 'whatsapp-agent',
      agentRowId,
      message,
      profileName,
    };
    const id = `wa-agent-${agentRowId}-${message.id}`.replace(/:/g, '_');
    await this.queue.add(WA_AGENT_JOB_NAME, data, {
      // BullMQ refuses ':' in a custom id.
      jobId: id,
      removeOnComplete: true,
      removeOnFail: 100,
      attempts: 2,
      // removeOnComplete frees a jobId, so the jobId alone cannot stop a
      // replay after a crash; the TTL'd dedup key outlives the job.
      ...dedupById(id),
    });
  }

  private async markBroken(row: PollableAgent, err: AgentApiError) {
    try {
      const transitioned = await this.repo.markBroken(
        row.id,
        err.code,
        `key rejected (${err.http}/${err.code ?? '-'})`,
      );
      if (!transitioned) return; // someone else already did; notify once.
      this.logger.warn(
        `agent ${row.id}: WhatsApp rejected the key; marked broken`,
      );
      await this.notifier.maestroBridgeDisconnected(transitioned.userId, {
        channel: 'whatsapp',
        reason: 'key_invalid',
      });
    } catch (e) {
      this.logger.error(`agent ${row.id}: mark broken failed: ${errText(e)}`);
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
