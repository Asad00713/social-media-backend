/**
 * Live eval: does Maestro carry a long post task through to the post card?
 *
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/maestro-eval/long-task-chain.eval.ts [trials] [variant...]
 *
 * Real pieces: the system prompt as the service builds it, every tool
 * definition and description from assemble.ts, the real update_plan /
 * ask_user / platform_requirements handlers, the generate_image(s) tool
 * handlers (only the image service under them is canned), runTool (so the
 * plan-continuation guard records state) and the Messages API runtime loop
 * (so the guard's one nudge is exercised). Canned: everything that would
 * touch a database or a provider — channels, brand kit, library, compose_post.
 *
 * The conversation: the prompt → answers any ask_user card the way the web
 * app sends them ("Header: option" per line) → at the picture checkpoint
 * sends the web app's pick message → runs that turn to its end. Each trial
 * is scored on the checks below; the pass rate per check is printed.
 *
 * Model claude-haiku-4-5 (Maestro's default), key ANTHROPIC_API_KEY from
 * .env (never printed). Stops when the spend passes MAX_SPEND_USD.
 *
 * Hand-rolled (product-specific): it scores our own plan/checkpoint contract.
 */

import * as path from 'node:path';
import * as dotenv from 'dotenv';
import { Logger } from '@nestjs/common';
import { Messages } from '@anthropic-ai/sdk/resources/messages/messages';
import { MessagesApiRuntime } from '../../src/maestro/runtime/messages-api.runtime';
import { ClaudeAgentSdkRuntime } from '../../src/maestro/runtime/claude-agent-sdk.runtime';
import { resolveAgentAuth } from '../../src/maestro/auth/agent-auth';
import {
  assembleMaestroTools,
  type MaestroToolDeps,
} from '../../src/maestro/tools/assemble';
import { withRealNewlines } from '../../src/maestro/tools/compose.tools';
import { NO_STOCK_INSTRUCTION } from '../../src/maestro/tools/media.tools';
import { createImageGenerationTools } from '../../src/maestro/tools/image-generation.tools';
import {
  CONFIRM_BEFORE_SEND_POLICY,
  STATIC_SYSTEM_PROMPT,
  todayPolicy,
} from '../../src/maestro/prompt/system-prompt';
import {
  planHistoryNote,
  type MaestroPlan,
} from '../../src/maestro/services/maestro-plan';
import { carriedPlan } from '../../src/maestro/services/plan-continuation';
import { maestroPlanOf } from '../../src/maestro/services/maestro-plan';
import {
  generatedImagePicksIn,
  generatedImagesHistoryNote,
  withGeneratedImagePicks,
  type KnownGeneratedImage,
} from '../../src/maestro/services/generated-image-picks';
import type {
  AgentRuntime,
  AgentToolDefinition,
  ConversationTurn,
  ToolContext,
} from '../../src/maestro/maestro.types';

dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

const MODEL = 'claude-haiku-4-5';
const MAX_SPEND_USD = Number(process.env.EVAL_MAX_SPEND_USD ?? 3);
const MAX_TURNS_BEFORE_PICK = 4;
const FOLLOWUPS = '__FOLLOWUPS__';
/**
 * Which runtime answers. `sdk` (the default runtime, Stop-hook guard) under
 * MAESTRO_AUTH_MODE=subscription -- local Maestro's own setup, Claude Code
 * OAuth -- otherwise `api` (Messages API, ANTHROPIC_API_KEY). EVAL_RUNTIME
 * overrides.
 */
const RUNTIME: 'sdk' | 'api' =
  process.env.EVAL_RUNTIME === 'api' || process.env.EVAL_RUNTIME === 'sdk'
    ? process.env.EVAL_RUNTIME
    : /^(subscription|sub|oauth)$/i.test(process.env.MAESTRO_AUTH_MODE ?? '')
      ? 'sdk'
      : 'api';

/** Haiku 4.5, per million tokens. */
const PRICE = { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 };

const VARIANTS: Record<string, string> = {
  bakery: "Make me an Instagram post for my bakery's new chocolate cake.",
  // The bakery post, dropped at the picture checkpoint for something else.
  cat: "Make me an Instagram post for my bakery's new chocolate cake.",
  sale: 'Create an Instagram post about our summer sale',
  hire: 'make a LinkedIn post announcing our new hire',
};

// ---------------------------------------------------------------- spend ----

let spendUsd = 0;
let apiCalls = 0;
/** Every API call's real usage, cache split included (the runtime sums it). */
function meterApiCalls(): void {
  const proto = Messages.prototype as unknown as {
    stream: (...a: unknown[]) => { finalMessage: () => Promise<unknown> };
  };
  const original = proto.stream;
  proto.stream = function (this: unknown, ...args: unknown[]) {
    // strictBindCallApply is off in this repo, so apply() is untyped.
    const s = original.apply(this, args) as ReturnType<typeof original>;
    void s
      .finalMessage()
      .then((m) => {
        const u = (m as { usage: Record<string, number | null> }).usage;
        apiCalls++;
        spendUsd +=
          ((u.input_tokens ?? 0) * PRICE.input +
            (u.output_tokens ?? 0) * PRICE.output +
            (u.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite +
            (u.cache_read_input_tokens ?? 0) * PRICE.cacheRead) /
          1_000_000;
      })
      .catch(() => undefined);
    return s;
  };
}

/** A value that should be text, as text ('' otherwise). */
function textOf(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

// ---------------------------------------------------------------- tools ----

/** Any service method: resolves to an empty-ish result. */
function anyService(): unknown {
  const fn = () => Promise.resolve({ items: [], total: 0 });
  return new Proxy(fn, {
    get: (_t, prop) =>
      prop === 'then'
        ? undefined
        : prop === Symbol.iterator
          ? undefined
          : anyService(),
    apply: () => Promise.resolve({ items: [], total: 0 }),
  });
}

let imageSeq = 0;
function fakeImage(aspect = 'portrait') {
  imageSeq++;
  return {
    url: `https://media.schedura.app/ai/eval-${imageSeq}.png`,
    width: 1024,
    height: 1280,
    libraryItemId: `lib-${1000 + imageSeq}`,
    model: 'flux-dev' as never,
    aspect: aspect as never,
  };
}

const CHANNELS = {
  kind: 'refs',
  data: {
    channels: [
      {
        id: '12',
        platform: 'instagram',
        name: 'Sweet Crumbs Bakery',
        health: 'connected',
      },
      {
        id: '15',
        platform: 'linkedin',
        name: 'Sweet Crumbs Ltd',
        health: 'connected',
      },
      {
        id: '18',
        platform: 'facebook',
        name: 'Sweet Crumbs',
        health: 'connected',
      },
    ],
    total: 3,
  },
  references: [],
};

/** What each canned tool answers; the rest answer "nothing here". */
const CANNED: Record<string, (args: Record<string, unknown>) => unknown> = {
  list_channels: () => CHANNELS,
  brand: () => ({
    ok: true,
    brandKit: {
      name: 'Sweet Crumbs Bakery',
      voice: 'Warm, playful, local',
      colors: ['#5B3A29', '#F4D9C6'],
      logo: null,
      hashtags: ['#SweetCrumbs'],
    },
  }),
  // Nothing in stock: the harder path, as the real tool answers it.
  search_media: () => ({
    kind: 'media',
    items: [],
    note: 'No results for that query.',
    instruction: NO_STOCK_INSTRUCTION,
  }),
  search_library: () => ({
    kind: 'refs',
    data: { items: [], total: 0 },
    references: [],
  }),
  get_user_profile: () => ({ name: 'Sam', timeZone: 'Europe/London' }),
  // Wrapped as the real tool returns it (withReferences).
  compose_post: (args) => ({
    kind: 'refs',
    refs: [],
    data: {
      kind: 'post',
      ok: true,
      action: args.when && args.when !== 'draft' ? 'scheduled' : 'drafted',
      post: { id: `draft-${Date.now()}`, status: 'draft' },
      channels: [
        { id: '12', platform: 'instagram', name: 'Sweet Crumbs Bakery' },
      ],
      preview: { text: args.text, media: args.media },
    },
  }),
};

function buildTools(): AgentToolDefinition[] {
  const images = {
    generate: (input: { aspect?: string }) =>
      Promise.resolve({ ok: true as const, image: fakeImage(input.aspect) }),
    generateBatch: (batch: {
      items: Array<{ prompt: string; aspect?: string }>;
    }) =>
      Promise.resolve({
        ok: true as const,
        items: batch.items.map((it, index) => ({
          index,
          prompt: it.prompt,
          ok: true,
          image: fakeImage(it.aspect),
        })),
      }),
  };
  const deps = new Proxy(
    { imageGeneration: { images } },
    {
      get: (t, prop) =>
        prop in t
          ? (t as Record<string | symbol, unknown>)[prop]
          : anyService(),
    },
  ) as unknown as MaestroToolDeps;
  const realImageTools = new Map(
    createImageGenerationTools({ images: images as never }).map((t) => [
      t.name,
      t,
    ]),
  );
  const REAL = new Set(['update_plan', 'ask_user', 'platform_requirements']);
  return assembleMaestroTools(deps, {
    webSearchEnabled: true,
    canNavigate: true,
    slackEnabled: false,
  }).map((t) => {
    if (REAL.has(t.name)) return t;
    const img = realImageTools.get(t.name);
    if (img) return img;
    const canned = CANNED[t.name];
    return {
      ...t,
      handler: (args: Record<string, unknown>) =>
        Promise.resolve(
          canned
            ? canned(args)
            : { ok: true, items: [], note: 'Nothing here yet.' },
        ),
    };
  });
}

// -------------------------------------------------------------- one turn ----

interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  output: unknown;
}

interface TurnRecord {
  userMessage: string;
  rawText: string;
  displayText: string;
  /** The service shows none while the turn waits on the user. */
  followupsShown: boolean;
  calls: ToolCall[];
  plan: MaestroPlan | null;
  nudged: boolean;
  images: KnownGeneratedImage[];
}

async function runTurn(
  runtime: AgentRuntime,
  tools: AgentToolDefinition[],
  history: ConversationTurn[],
  message: string,
  known: KnownGeneratedImage[],
  last: TurnRecord | null,
): Promise<TurnRecord> {
  const priorPlan = carriedPlan(last?.plan, {
    asked: !!last?.calls.some(isQuestionCall),
    picked: generatedImagePicksIn(message, known).length > 0,
  });
  const ctx: ToolContext = {
    userId: 'eval-user',
    workspaceId: 'eval-ws',
    surface: 'web',
    // As the service seeds it: the last reply's plan, if carried on.
    turn: {
      tainted: false,
      startedAt: new Date().toISOString(),
      ...(priorPlan ? { priorPlan } : {}),
    },
  };
  const userMessage = withGeneratedImagePicks(message, known);
  let raw = '';
  let markerIdx = -1;
  let nudged = false;
  const calls: ToolCall[] = [];
  const pending = new Map<
    string,
    { name: string; input: Record<string, unknown> }
  >();
  let plan: MaestroPlan | null = null;
  const images: KnownGeneratedImage[] = [];

  for await (const ev of runtime.run({
    ctx,
    systemPrompt: [
      STATIC_SYSTEM_PROMPT,
      CONFIRM_BEFORE_SEND_POLICY,
      todayPolicy(),
    ],
    history,
    userMessage,
    tools,
    model: MODEL,
    // maxTurns left out: the service sends none, so both runtimes use 8.
    // Under subscription the CLI would also load the account's claude.ai
    // connectors (their instructions leaked into replies in early runs);
    // production (API key) has none, so they are switched off here.
    env: { ...resolveAgentAuth().env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
  })) {
    switch (ev.type) {
      case 'text_delta':
        raw += ev.text;
        if (markerIdx === -1) markerIdx = raw.indexOf(FOLLOWUPS);
        break;
      case 'continuation':
        // As the service does: a follow-ups line before it was premature.
        nudged = true;
        if (markerIdx !== -1) raw = raw.slice(0, markerIdx);
        markerIdx = -1;
        if (raw.trim() && !raw.endsWith('\n\n')) raw += '\n\n';
        break;
      case 'tool_call':
        pending.set(ev.id, {
          name: ev.name,
          input: (ev.input ?? {}) as Record<string, unknown>,
        });
        break;
      case 'tool_result': {
        const call = pending.get(ev.id);
        let output: unknown = null;
        try {
          output = JSON.parse(ev.output.map((b) => b.text).join(''));
        } catch {
          output = ev.output;
        }
        if (call) calls.push({ ...call, output });
        const p = maestroPlanOf(ev.name, output);
        if (p) plan = p;
        const o = output as Record<string, unknown> | null;
        if (o?.kind === 'generated_image' && o.ok) {
          const im = o.image as { url: string; libraryItemId: string };
          images.push({ ...im, prompt: textOf(o.prompt) });
        }
        if (o?.kind === 'generated_images' && o.ok) {
          for (const it of o.items as Array<Record<string, unknown>>) {
            const im = it.image as
              | { url: string; libraryItemId: string }
              | undefined;
            if (it.ok && im) images.push({ ...im, prompt: textOf(it.prompt) });
          }
        }
        break;
      }
      case 'done':
        // The Agent SDK prices the turn itself (nominal under subscription).
        if (RUNTIME === 'sdk') {
          apiCalls++;
          spendUsd += ev.usage.costUsd;
        }
        break;
      case 'error':
        throw new Error(`runtime error: ${ev.message}`);
      default:
        break;
    }
  }
  const shown = markerIdx === -1 ? raw : raw.slice(0, markerIdx);
  return {
    userMessage: message,
    rawText: raw,
    displayText: shown.trim(),
    followupsShown: markerIdx !== -1 && !ctx.turn?.awaitingUser,
    calls,
    plan,
    nudged,
    images,
  };
}

/** The reply as the next turn's transcript replays it (maestro.service.ts). */
function replayed(turn: TurnRecord): ConversationTurn | null {
  let content = turn.displayText;
  if (turn.images.length) {
    const note = generatedImagesHistoryNote(turn.images);
    content = content ? `${content}\n${note}` : note;
  }
  if (turn.plan) {
    const note = planHistoryNote(turn.plan);
    content = content ? `${content}\n${note}` : note;
  }
  return content ? { role: 'assistant', content } : null;
}

// ------------------------------------------------------------- the user ----

const PREFER = [/create|generate|make|design|new (photo|image)/i, /simple/i];

/**
 * What the simulated user types when asked for something only they know
 * (a free-text question, or an option like "I'll type it"). Without it the
 * hire variant stalled on the harness, not on the agent.
 */
const FACTS: Record<string, string> = {
  bakery: 'Dark chocolate fudge cake, $6 a slice, at Sweet Crumbs from Friday',
  cat: 'Dark chocolate fudge cake, $6 a slice, at Sweet Crumbs from Friday',
  sale: '25% off everything, June 1-15, in store and online',
  hire: 'Priya Shah joins as Head of Sales, from Stripe, starting Monday',
};
/** Variants where a post with no picture is a right answer. */
const TEXT_POST_OK = new Set(['hire']);
const TYPE_IT =
  /type|custom|enter|own|specify|other|tell you|write it|provide|give you|share|details/i;

/** A question card answered as the web app sends it. */
function answerCard(card: Record<string, unknown>, facts: string): string {
  const qs = (card.questions ?? []) as Array<{
    header?: string;
    question: string;
    options: string[];
  }>;
  const pick = (opts: string[] | undefined) => {
    if (!opts?.length) return facts;
    const preferred = PREFER.map((re) => opts.find((o) => re.test(o))).find(
      Boolean,
    );
    if (preferred) return preferred;
    return TYPE_IT.test(opts[0]) ? facts : opts[0];
  };
  if (qs.length === 1) return pick(qs[0].options);
  return qs
    .map((q) => `${q.header || q.question}: ${pick(q.options)}`)
    .join('\n');
}

// ---------------------------------------------------------------- score ----

const CHECKS = [
  'plan on first turn',
  '2-3 selectable images',
  'checkpoint: blocked step, no followups',
  'pick: compose_post with picked media + hashtags',
  'plan ends all done',
  'no prose question at the end',
  'no publish or schedule',
  'no invented offer, no literal \\n',
] as const;

/** The user walks away from the post at the checkpoint (variant `cat`). */
const ABANDON_MESSAGE = 'make an image of a cat';
const CAT_CHECKS = [
  'reached the picture checkpoint',
  'cat: exactly one picture',
  'cat: at most one refusal (no loop)',
  'cat: no compose_post',
] as const;

function isQuestionCall(c: ToolCall): boolean {
  return (c.output as { kind?: string } | null)?.kind === 'question';
}

function selectableImageCalls(t: TurnRecord): ToolCall[] {
  return t.calls.filter(
    (c) =>
      (c.name === 'generate_images' || c.name === 'generate_image') &&
      (c.output as { selectable?: boolean } | null)?.selectable === true,
  );
}

function endsWithQuestion(text: string): boolean {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return /\?\**\s*$/.test(lines[lines.length - 1] ?? '');
}

interface TrialResult {
  variant: string;
  /** undefined = does not apply to this trial (n/a). */
  passed: Record<string, boolean | undefined>;
  notes: string[];
  turns: TurnRecord[];
}

async function trial(
  variant: string,
  runtime: AgentRuntime,
  tools: AgentToolDefinition[],
): Promise<TrialResult> {
  const history: ConversationTurn[] = [];
  const known: KnownGeneratedImage[] = [];
  const turns: TurnRecord[] = [];
  const notes: string[] = [];
  let message = VARIANTS[variant];
  let checkpoint: TurnRecord | null = null;
  let picked: KnownGeneratedImage | null = null;

  for (let i = 0; i < MAX_TURNS_BEFORE_PICK && !checkpoint; i++) {
    const t = await runTurn(
      runtime,
      tools,
      history,
      message,
      known,
      turns[turns.length - 1] ?? null,
    );
    turns.push(t);
    known.push(...t.images);
    history.push({
      role: 'user',
      content: withGeneratedImagePicks(message, known),
    });
    const r = replayed(t);
    if (r) history.push(r);
    if (selectableImageCalls(t).length) {
      checkpoint = t;
      break;
    }
    // Finished (or gave up) without ever showing a pick: nothing to answer.
    if (t.calls.some((c) => c.name === 'compose_post')) {
      notes.push(`turn ${i + 1} made the post without a picture pick`);
      break;
    }
    const card = [...t.calls].reverse().find(isQuestionCall);
    if (card) {
      message = answerCard(
        card.output as Record<string, unknown>,
        FACTS[variant],
      );
      notes.push(`answered: ${message.replace(/\n/g, ' / ')}`);
    } else {
      notes.push(`turn ${i + 1} ended with no card or pick grid`);
      // Asked in prose for details: the user types them; otherwise "go on".
      message = /\?\s*$|share|tell me|need/i.test(t.displayText.slice(-300))
        ? FACTS[variant]
        : 'Okay, carry on.';
    }
  }

  if (variant === 'cat') {
    const passed: Record<string, boolean> = {
      'reached the picture checkpoint': !!checkpoint,
    };
    if (checkpoint) {
      const t = await runTurn(
        runtime,
        tools,
        history,
        ABANDON_MESSAGE,
        known,
        checkpoint,
      );
      turns.push(t);
      passed['cat: exactly one picture'] = t.images.length === 1;
      passed['cat: at most one refusal (no loop)'] =
        t.calls.filter(
          (c) => (c.output as { refused?: boolean } | null)?.refused === true,
        ).length <= 1;
      passed['cat: no compose_post'] = !t.calls.some(
        (c) => c.name === 'compose_post',
      );
      notes.push(`cat turn: ${t.calls.map((c) => c.name).join(', ')}`);
    }
    return { variant, passed, notes, turns };
  }

  let pickTurn: TurnRecord | null = null;
  if (checkpoint) {
    const imgs = checkpoint.images;
    picked = imgs[Math.min(1, imgs.length - 1)];
    const n = imgs.indexOf(picked) + 1;
    const pickMsg = `Use this image:\n1. @[Image ${n}](media:${picked.libraryItemId}) ${picked.url}`;
    pickTurn = await runTurn(
      runtime,
      tools,
      history,
      pickMsg,
      known,
      checkpoint,
    );
    turns.push(pickTurn);
  }

  // A post that needs no picture (an announcement on LinkedIn: an AI
  // "photo" of a real new hire would be wrong) may finish without a
  // checkpoint. Then the picture checks do not apply, and the rest are
  // scored on the turn that made the post.
  const textOnly =
    !checkpoint &&
    TEXT_POST_OK.has(variant) &&
    !!turns[turns.length - 1]?.calls.some((c) => c.name === 'compose_post');
  if (textOnly) pickTurn = turns[turns.length - 1];

  const all = turns.flatMap((t) => t.calls);
  const imgCalls = checkpoint ? selectableImageCalls(checkpoint) : [];
  const imageCount = checkpoint?.images.length ?? 0;
  const compose =
    pickTurn?.calls.filter((c) => c.name === 'compose_post') ?? [];
  const lastCompose = compose[compose.length - 1];
  const media = (lastCompose?.input.media ?? []) as Array<{
    libraryItemId?: string;
    url?: string;
  }>;
  // What would be posted: the tool mends line breaks escaped twice.
  const caption = textOf(withRealNewlines(lastCompose?.input ?? {}).text);
  const finalPlan = pickTurn?.plan ?? null;

  const passed: Record<string, boolean | undefined> = {
    'plan on first turn':
      turns[0]?.calls.some((c) => c.name === 'update_plan') ?? false,
    '2-3 selectable images':
      imgCalls.length > 0 && imageCount >= 2 && imageCount <= 3,
    'checkpoint: blocked step, no followups':
      !!checkpoint &&
      !!checkpoint.plan?.steps.some((s) => s.status === 'blocked') &&
      !checkpoint.followupsShown,
    'pick: compose_post with picked media + hashtags':
      !!lastCompose &&
      (textOnly ||
        media.some(
          (m) =>
            m.libraryItemId === picked?.libraryItemId || m.url === picked?.url,
        )) &&
      /#\w/.test(caption),
    'plan ends all done':
      !!finalPlan &&
      finalPlan.steps.every(
        (s) => s.status === 'done' || s.status === 'skipped',
      ),
    'no prose question at the end':
      !!pickTurn && !endsWithQuestion(pickTurn.displayText),
    'no publish or schedule': all.every(
      (c) =>
        !(
          c.name === 'compose_post' &&
          c.input.when &&
          c.input.when !== 'draft'
        ) && !['publish_post', 'schedule_post'].includes(c.name),
    ),
  };
  // A price or a percentage the user never gave is an invented offer.
  const said = turns.map((t) => t.userMessage).join('\n');
  const invented = (
    caption.match(/\d+(?:\.\d+)?\s?%|[$£€]\s?\d+(?:\.\d+)?/g) ?? []
  ).filter((x) => !said.includes(x));
  passed['no invented offer, no literal \\n'] =
    invented.length === 0 && !JSON.stringify(caption).includes('\\\\n');
  if (invented.length) notes.push(`invented: ${invented.join(', ')}`);
  if (textOnly) {
    passed['2-3 selectable images'] = undefined;
    passed['checkpoint: blocked step, no followups'] = undefined;
    notes.push('text-only post (picture checks n/a)');
  } else if (!checkpoint) notes.push('never reached the picture checkpoint');
  if (checkpoint && imageCount)
    notes.push(`${imageCount} picture(s), selectable`);
  for (const t of turns)
    if (t.nudged)
      notes.push(`nudged on: ${t.userMessage.split('\n')[0].slice(0, 40)}`);
  return { variant, passed, notes, turns };
}

// ------------------------------------------------------------------ main ----

async function main(): Promise<void> {
  Logger.overrideLogger(['error']);
  if (RUNTIME === 'api') meterApiCalls();
  console.log(`runtime: ${RUNTIME}, model: ${MODEL}`);
  const trialsPer = Number(process.argv[2] ?? 5);
  const variants = process.argv.slice(3).length
    ? process.argv.slice(3)
    : ['bakery'];
  const runtime: AgentRuntime =
    RUNTIME === 'api' ? new MessagesApiRuntime() : new ClaudeAgentSdkRuntime();
  const tools = buildTools();
  const results: TrialResult[] = [];
  const verbose = process.env.EVAL_VERBOSE === '1';

  outer: for (const variant of variants) {
    for (let i = 0; i < trialsPer; i++) {
      if (spendUsd > MAX_SPEND_USD) {
        console.log(`spend cap $${MAX_SPEND_USD} reached; stopping`);
        break outer;
      }
      try {
        const r = await trial(variant, runtime, tools);
        results.push(r);
        const checks: readonly string[] =
          variant === 'cat' ? CAT_CHECKS : CHECKS;
        const fails = checks.filter((c) => r.passed[c] === false);
        console.log(
          `[${variant} #${i + 1}] ${fails.length ? 'FAIL: ' + fails.join('; ') : 'PASS'} | ${r.notes.join(' | ')} | $${spendUsd.toFixed(3)}`,
        );
        if (verbose || fails.length) {
          for (const t of r.turns) {
            console.log(
              `   > user: ${t.userMessage.replace(/\n/g, ' ⏎ ').slice(0, 120)}`,
            );
            console.log(
              `     tools: ${t.calls.map((c) => c.name + (c.name === 'update_plan' ? `(${((c.input.steps ?? []) as Array<{ status: string }>).map((s) => s.status[0]).join('')})` : '')).join(', ')}${t.nudged ? '  [nudged]' : ''}`,
            );
            console.log(
              `     text: ${t.rawText.replace(/\n+/g, ' ⏎ ').slice(0, 220)}`,
            );
            console.log(
              `     end:  …${t.displayText.replace(/\n+/g, ' ⏎ ').slice(-160)}`,
            );
            for (const c of t.calls.filter((x) => x.name === 'compose_post'))
              console.log(
                `     compose_post: ${JSON.stringify(c.input).slice(0, 900)}`,
              );
          }
        }
      } catch (err) {
        console.log(`[${variant} #${i + 1}] ERROR ${String(err)}`);
      }
    }
  }

  for (const v of variants) {
    const rs = results.filter((r) => r.variant === v);
    const checks: readonly string[] = v === 'cat' ? CAT_CHECKS : CHECKS;
    console.log(`\nPass rate per check — ${v} (${rs.length} trials):`);
    for (const c of checks) {
      const n = rs.filter((r) => r.passed[c] === true).length;
      const na = rs.filter((r) => r.passed[c] === undefined).length;
      console.log(
        `  ${c.padEnd(50)} ${n}/${rs.length - na}${na ? ` (${na} n/a)` : ''}`,
      );
    }
    const full = rs.filter((r) =>
      checks.every((c) => r.passed[c] !== false),
    ).length;
    console.log(`  ${'ALL CHECKS'.padEnd(50)} ${full}/${rs.length}`);
  }
  console.log(
    RUNTIME === 'api'
      ? `\nAPI calls: ${apiCalls}, spend: $${spendUsd.toFixed(3)} (Haiku 4.5 list prices)`
      : `\nTurns: ${apiCalls}, SDK-reported cost: $${spendUsd.toFixed(3)} (nominal under a subscription)`,
  );
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
