import { Injectable, Logger } from '@nestjs/common';
import { CLAUDE_FAST_MODEL, ClaudeTextService } from '../claude-text.service';
import { AutocompleteContextService } from './autocomplete-context.service';
import { AutocompleteGateService } from './autocomplete-gate.service';
import { AutocompleteLimiter } from './autocomplete-limiter.service';
import {
  AUTOCOMPLETE_SYSTEM_PROMPT,
  buildAutocompletePrompt,
  type AutocompleteSurface,
} from './lib/completion-prompt';
import { cleanCompletion, shouldSkipInput } from './lib/completion-text';

/** The model call's deadline; a slower suggestion is too late to show. */
export const AUTOCOMPLETE_TIMEOUT_MS = 2500;
/** A dozen words, with room to spare; thinking is off, so all of it is text. */
export const AUTOCOMPLETE_MAX_TOKENS = 40;
export const AUTOCOMPLETE_MODEL = CLAUDE_FAST_MODEL;

export interface AutocompleteRequest {
  workspaceId: string;
  surface: AutocompleteSurface;
  text: string;
  after?: string;
  platform?: string;
  conversationId?: string;
}

export interface AutocompleteCaller {
  userId: string;
  email?: string | null;
}

export interface AutocompleteResult {
  completion: string;
}

const NONE: AutocompleteResult = { completion: '' };

/**
 * One inline writing suggestion. Free (no AI credits), capped per user per
 * hour, and silent: every "no" — too little typed, suggestions off, launch
 * or plan closed, limit reached, Threads, a slow or failed model call — is
 * `{ completion: '' }`, never an error the person would see. Only a caller
 * outside the workspace gets an error (404), as on every workspace route.
 *
 * Logs counts and latency only, never what anyone wrote.
 */
@Injectable()
export class AutocompleteService {
  private readonly logger = new Logger(AutocompleteService.name);

  constructor(
    private readonly claude: ClaudeTextService,
    private readonly gate: AutocompleteGateService,
    private readonly context: AutocompleteContextService,
    private readonly limiter: AutocompleteLimiter,
  ) {}

  async complete(
    req: AutocompleteRequest,
    caller: AutocompleteCaller,
  ): Promise<AutocompleteResult> {
    if (shouldSkipInput(req.text, req.after)) return NONE;
    if (!this.claude.isReady()) return NONE;

    if (!(await this.gate.allows(req.surface, req.workspaceId, caller))) {
      return NONE;
    }
    if (!(await this.context.suggestionsOn(caller.userId))) return NONE;
    // Read before the context, so a user over the cap costs no DB reads.
    if (await this.limiter.exhausted(caller.userId)) return NONE;

    const ctx = await this.context.load({
      surface: req.surface,
      userId: caller.userId,
      workspaceId: req.workspaceId,
      platform: req.platform,
      conversationId: req.conversationId,
    });
    if (!ctx) return NONE;
    if (!(await this.limiter.consume(caller.userId))) return NONE;

    const started = Date.now();
    try {
      const reply = await this.claude.generate(
        AUTOCOMPLETE_SYSTEM_PROMPT,
        buildAutocompletePrompt(ctx, req.text, req.after),
        {
          model: AUTOCOMPLETE_MODEL,
          maxTokens: AUTOCOMPLETE_MAX_TOKENS,
          effort: 'low',
          disableThinking: true,
          timeoutMs: AUTOCOMPLETE_TIMEOUT_MS,
          maxRetries: 0,
        },
      );
      const completion = cleanCompletion(req.text, reply.text);
      this.logger.log(
        `autocomplete surface=${req.surface} ms=${Date.now() - started} ` +
          `in=${reply.inputTokens} out=${reply.outputTokens} ` +
          `context=${ctx.pastWriting.length}+${ctx.conversation?.length ?? 0} ` +
          `chars=${completion.length}`,
      );
      return { completion };
    } catch (err) {
      // A timeout, refusal or API error: the suggestion simply does not come.
      this.logger.warn(
        `autocomplete surface=${req.surface} ms=${Date.now() - started} ` +
          `failed=${err instanceof Error ? err.name : 'unknown'}`,
      );
      return NONE;
    }
  }
}
