import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { encrypt } from '../../../common/utils/encryption.util';
import { WorkspaceService } from '../../../workspace/workspace.service';
import { AgentApiError, WhatsAppAgentApiClient } from './agent-api.client';
import {
  WhatsAppAgentRepository,
  type WhatsAppAgentState,
} from './whatsapp-agent.repository';

/** Error codes the connect route answers with (the frontend switches on these). */
export const WA_AGENT_ERRORS = {
  /** 422: WhatsApp refused the key (400/100 or 401/190). */
  KEY_INVALID: 'WA_AGENT_KEY_INVALID',
  /** 409: the key is connected to a different Schedura account. */
  KEY_TAKEN: 'WA_AGENT_KEY_TAKEN',
  /** 409: something else polls this agent right now (409/1752041). */
  KEY_IN_USE: 'WA_AGENT_KEY_IN_USE',
  /** 503: WhatsApp did not answer (5xx, 429, network, timeout). */
  UNAVAILABLE: 'WA_AGENT_UNAVAILABLE',
} as const;

/** What the API returns for a connection: never the key or its fingerprint. */
export interface WhatsAppAgentView {
  status: 'awaiting_hello' | 'active' | 'broken' | 'disconnected';
  /** The creator's WhatsApp profile name, once they have written. */
  profileName: string | null;
  connectedAt: string;
  lastInboundAt: string | null;
  /** WhatsApp's error.code when it went broken (100 / 190), else null. */
  lastErrorCode: number | null;
}

export function presentAgent(s: WhatsAppAgentState): WhatsAppAgentView {
  return {
    status: s.status,
    profileName: s.profileName,
    connectedAt: s.connectedAt.toISOString(),
    lastInboundAt: s.lastInboundAt ? s.lastInboundAt.toISOString() : null,
    lastErrorCode: s.lastErrorCode,
  };
}

export function keyFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

/**
 * Connect / disconnect / status for "Maestro on WhatsApp" through the user's
 * own WhatsApp agent. One agent per Schedura user; `/switch` picks the
 * workspace, as on Telegram. Gating is Telegram's: the controller's launch
 * guard, and the workspace must be the caller's own (as `telegramDeepLink`).
 *
 * The key itself binds the account -- only the agent's creator can chat with
 * it (manual §1) -- so there is no handshake. WhatsApp cannot be messaged
 * first, so a fresh connection waits (`awaiting_hello`) for the user's hello.
 */
@Injectable()
export class WhatsAppAgentService {
  private readonly logger = new Logger(WhatsAppAgentService.name);

  constructor(
    private readonly repo: WhatsAppAgentRepository,
    private readonly api: WhatsAppAgentApiClient,
    private readonly workspaces: WorkspaceService,
  ) {}

  async connect(
    userId: string,
    workspaceId: string,
    rawKey: string,
  ): Promise<{ agent: WhatsAppAgentView }> {
    await this.workspaces.findOne(workspaceId, userId);
    const apiKey = rawKey.trim();
    const fingerprint = keyFingerprint(apiKey);

    const bound = await this.repo.findByFingerprint(fingerprint);
    if (bound && bound.userId !== userId) {
      throw new ConflictException({
        statusCode: 409,
        code: WA_AGENT_ERRORS.KEY_TAKEN,
        message:
          'This WhatsApp agent is already connected to another Schedura account.',
      });
    }
    if (bound) {
      // The same live key again: nothing to change. Validating it would
      // replace our own poller's held poll (409) for no gain.
      const state = await this.repo.stateForUser(userId);
      if (state) return { agent: presentAgent(state) };
    }

    await this.validate(apiKey);

    let state: WhatsAppAgentState;
    try {
      state = await this.repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: encrypt(apiKey),
        keyFingerprint: fingerprint,
      });
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        // Lost a race with another account binding the same key.
        throw new ConflictException({
          statusCode: 409,
          code: WA_AGENT_ERRORS.KEY_TAKEN,
          message:
            'This WhatsApp agent is already connected to another Schedura account.',
        });
      }
      throw err;
    }
    return { agent: presentAgent(state) };
  }

  /** Idempotent. Wipes the key; WhatsApp-side removal is the user's step. */
  async disconnect(userId: string): Promise<{ agent: null }> {
    await this.repo.disconnect(userId);
    return { agent: null };
  }

  async status(userId: string): Promise<{ agent: WhatsAppAgentView | null }> {
    const state = await this.repo.stateForUser(userId);
    return { agent: state ? presentAgent(state) : null };
  }

  /**
   * ONE call proves the key: an empty, non-blocking read from offset 0.
   * 200 or 204 = valid. Consumes nothing (polling never consumes, §2).
   */
  private async validate(apiKey: string): Promise<void> {
    try {
      await this.api.getUpdates(apiKey, { offset: '0', limit: 1, timeout: 0 });
    } catch (err) {
      if (err instanceof AgentApiError && err.isKeyRejected()) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          code: WA_AGENT_ERRORS.KEY_INVALID,
          message:
            "That key isn't valid. Copy it again from WhatsApp → Settings → Agents → your agent → API key.",
        });
      }
      if (err instanceof AgentApiError && err.isPollReplaced()) {
        throw new ConflictException({
          statusCode: 409,
          code: WA_AGENT_ERRORS.KEY_IN_USE,
          message:
            "Another app is reading this agent's messages right now. Stop it, or generate a new key in WhatsApp, then try again.",
        });
      }
      this.logger.warn(
        `connect: key validation got no answer: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: WA_AGENT_ERRORS.UNAVAILABLE,
        message: "WhatsApp didn't answer. Try again in a minute.",
      });
    }
  }
}
