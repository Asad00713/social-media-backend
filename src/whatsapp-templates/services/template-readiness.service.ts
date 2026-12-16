import { Injectable, Logger } from '@nestjs/common';
import type { ChannelResponseDto } from '../../channels/dto/channel.dto';
import { TemplateGraphClient } from '../meta/template-graph.client';
import type { Readiness } from '../types/readiness';
import { WabaResolver } from '../waba-resolver.service';

/** How long one WABA's answer is reused (spec 5.13). `fresh` skips it. */
export const READINESS_TTL_MS = 60_000;

interface CachedReadiness {
  at: number;
  value: Readiness;
}

/** The number Meta knows the channel by (the resolver's rule). */
function phoneNumberIdOf(channel: ChannelResponseDto): string {
  return String(channel.metadata?.phoneNumberId ?? channel.platformAccountId);
}

/** What the app shows for the number; the number's id when it has none. */
function displayPhoneNumberOf(channel: ChannelResponseDto): string {
  const raw: unknown = channel.metadata?.displayPhoneNumber;
  return typeof raw === 'string' && raw ? raw : phoneNumberIdOf(channel);
}

/**
 * What a WABA has set up outside Schedura for the types that need it (spec
 * 5.13): a catalogue, published Flows, Calling per number. Advisory: any
 * lookup that fails is `unknown`, on its own, and no rule fails on
 * `unknown`. Answers are kept 60 s per WABA in this process.
 */
@Injectable()
export class TemplateReadinessService {
  private readonly logger = new Logger(TemplateReadinessService.name);
  private readonly cache = new Map<string, CachedReadiness>();

  constructor(
    private readonly resolver: WabaResolver,
    private readonly graph: TemplateGraphClient,
  ) {}

  /**
   * The WABA's readiness. A WABA this workspace does not have (or has no
   * active number for) is the resolver's 404 / 409, never cached.
   */
  async get(
    workspaceId: string,
    wabaId: string,
    opts: { fresh?: boolean } = {},
  ): Promise<Readiness> {
    const key = `${workspaceId}:${wabaId}`;
    const hit = this.cache.get(key);
    if (!opts.fresh && hit && Date.now() - hit.at < READINESS_TTL_MS) {
      return hit.value;
    }

    const acting = await this.resolver.resolveActing(workspaceId, wabaId);
    const channels =
      (await this.resolver.listWabas(workspaceId)).find(
        (g) => g.wabaId === wabaId,
      )?.channels ?? [];

    const [catalog, flows, calling] = await Promise.all([
      this.catalog(acting.accessToken, wabaId),
      this.flows(acting.accessToken, wabaId),
      Promise.all(channels.map((c) => this.calling(acting.accessToken, c))),
    ]);
    const value: Readiness = { catalog, flows, calling };

    this.remember(key, value);
    return value;
  }

  private async catalog(
    token: string,
    wabaId: string,
  ): Promise<Readiness['catalog']> {
    try {
      const [first] = await this.graph.listProductCatalogs(token, wabaId);
      return first
        ? { state: 'connected', catalogId: first.id, name: first.name }
        : { state: 'missing' };
    } catch (err) {
      this.failed('Catalogue', wabaId, err);
      return { state: 'unknown' };
    }
  }

  private async flows(
    token: string,
    wabaId: string,
  ): Promise<Readiness['flows']> {
    try {
      const published = (await this.graph.listFlows(token, wabaId))
        .filter((f) => f.status === 'PUBLISHED')
        .map(({ id, name, categories }) => ({ id, name, categories }));
      return { state: published.length > 0 ? 'ok' : 'none', published };
    } catch (err) {
      this.failed('Flows', wabaId, err);
      return { state: 'unknown', published: [] };
    }
  }

  private async calling(
    token: string,
    channel: ChannelResponseDto,
  ): Promise<Readiness['calling'][number]> {
    const entry = {
      channelId: channel.id,
      displayPhoneNumber: displayPhoneNumberOf(channel),
    };
    try {
      const status = await this.graph.getPhoneCallingStatus(
        token,
        phoneNumberIdOf(channel),
      );
      return {
        ...entry,
        state:
          status === 'ENABLED'
            ? 'enabled'
            : status === 'DISABLED'
              ? 'disabled'
              : 'unknown',
      };
    } catch (err) {
      this.failed('Calling', `channel ${channel.id}`, err);
      return { ...entry, state: 'unknown' };
    }
  }

  /** Stores the answer and drops the ones that have run out. */
  private remember(key: string, value: Readiness): void {
    const now = Date.now();
    for (const [k, v] of this.cache) {
      if (now - v.at >= READINESS_TTL_MS) this.cache.delete(k);
    }
    this.cache.set(key, { at: now, value });
  }

  private failed(what: string, of: string, err: unknown): void {
    this.logger.warn(
      `${what} readiness unknown (${of}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
