import type { AgentCoordinationStore } from '../../src/maestro/bridge/whatsapp-agent/agent-coordination.store';

/**
 * In-memory twin of `RedisAgentCoordinationStore`: the same lease and
 * sliding-window semantics, one shared instance standing in for one Redis.
 * Time comes from `now()` (Date.now by default, so jest fake timers drive it).
 */
export class InMemoryAgentCoordinationStore implements AgentCoordinationStore {
  readonly leases = new Map<string, { owner: string; expiresAt: number }>();
  readonly windows = new Map<string, Array<{ at: number; member: string }>>();
  /** Set to make every call reject, like an unreachable Redis. */
  down = false;

  constructor(private readonly now: () => number = () => Date.now()) {}

  private check() {
    if (this.down) return Promise.reject(new Error('redis down'));
    return null;
  }

  private live(key: string) {
    const l = this.leases.get(key);
    if (l && l.expiresAt <= this.now()) {
      this.leases.delete(key);
      return undefined;
    }
    return l;
  }

  acquireLease(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const down = this.check();
    if (down) return down as Promise<boolean>;
    if (this.live(key)) return Promise.resolve(false);
    this.leases.set(key, { owner, expiresAt: this.now() + ttlMs });
    return Promise.resolve(true);
  }

  renewLease(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const down = this.check();
    if (down) return down as Promise<boolean>;
    const l = this.live(key);
    if (!l || l.owner !== owner) return Promise.resolve(false);
    l.expiresAt = this.now() + ttlMs;
    return Promise.resolve(true);
  }

  releaseLease(key: string, owner: string): Promise<void> {
    const down = this.check();
    if (down) return down as Promise<void>;
    const l = this.live(key);
    if (l && l.owner === owner) this.leases.delete(key);
    return Promise.resolve();
  }

  takeSlot(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number,
    member: string,
  ): Promise<number> {
    const down = this.check();
    if (down) return down as Promise<number>;
    const list = (this.windows.get(key) ?? []).filter(
      (e) => e.at > nowMs - windowMs,
    );
    this.windows.set(key, list);
    if (list.length < limit) {
      list.push({ at: nowMs, member });
      return Promise.resolve(0);
    }
    const oldest = Math.min(...list.map((e) => e.at));
    return Promise.resolve(Math.max(1, oldest + windowMs - nowMs));
  }
}
