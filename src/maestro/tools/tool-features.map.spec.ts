import type { AgentToolDefinition } from '../maestro.types';
import { FEATURE_MIN_PLAN } from '../../billing/plan/plan-features';
import { assembleMaestroTools } from './assemble';
import { TOOL_FEATURES } from './tool-features.map';
import { policyFor, type ToolFeature } from './tool-policy';

/** Every service stubbed: the factories only close over them. */
function stubDeps() {
  const s = {} as never;
  return {
    users: s,
    workspaces: s,
    unsplash: s,
    pexels: s,
    imageGeneration: s,
    exportFile: s,
    viewMedia: s,
    tavily: s,
    discord: s,
    slack: s,
    inbox: s,
    conversations: s,
    posts: s,
    channels: s,
    campaigns: s,
    scheduledMessages: s,
    drips: s,
    collab: s,
    library: {
      items: s,
      templates: s,
      snippets: s,
      links: s,
      categories: s,
    },
    libraryManage: s,
    cloudImport: s,
    brand: s,
    home: s,
    insights: s,
    reports: s,
    compose: s,
    inboxActions: s,
    account: s,
    channelAdmin: s,
  };
}

function allTools(): AgentToolDefinition[] {
  return assembleMaestroTools(stubDeps(), {
    webSearchEnabled: true,
    canNavigate: true,
    // Slack is off at launch; build it here so its keys are checked too.
    slackEnabled: true,
  });
}

function allToolNames(): string[] {
  return allTools().map((t) => t.name);
}

/** A tool's `action` enum values, when its schema has one. */
function actionsOf(tool: AgentToolDefinition): unknown[] {
  type Enumish = { options?: unknown; unwrap?: () => Enumish };
  const raw = tool.inputSchema.action as Enumish | undefined;
  const inner = typeof raw?.unwrap === 'function' ? raw.unwrap() : raw;
  return Array.isArray(inner?.options) ? inner.options : [];
}

/**
 * The features a call to this tool runs under, once per policy branch the
 * test can reach: no args, then each `action`. Gates live either in
 * TOOL_FEATURES (older tools) or inline on the policy (newer ones), and the
 * gate enforces both, so both count.
 */
function featureSets(tool: AgentToolDefinition): ToolFeature[][] {
  const table = TOOL_FEATURES[tool.name] ?? [];
  if (!tool.policy) return [table];
  const samples: Record<string, unknown>[] = [
    {},
    ...actionsOf(tool).map((action) => ({ action })),
  ];
  return samples.map((args) => [
    ...table,
    ...(policyFor(tool.policy!, args).features ?? []),
  ]);
}

/**
 * Tools whose name says "inbox" but that read and send no inbox content, so
 * they are not behind inbox:use — each for the reason given.
 */
const NOT_INBOX_READS: Record<string, string> = {
  discord_inbox_channels:
    'chooses which Discord channels feed the inbox; reads no messages, and its REST routes carry no inbox:use gate',
};

describe('TOOL_FEATURES', () => {
  it('every key is a real Maestro tool', () => {
    const names = allToolNames();
    const stale = Object.keys(TOOL_FEATURES).filter((n) => !names.includes(n));
    expect(stale).toEqual([]);
  });

  it('every plan feature named is a real PlanFeature', () => {
    for (const [name, features] of Object.entries(TOOL_FEATURES)) {
      for (const f of features) {
        if ('plan' in f)
          expect([name, f.plan in FEATURE_MIN_PLAN]).toEqual([name, true]);
      }
    }
  });

  it('every inbox and channel-message tool needs inbox:use, on every branch', () => {
    const messaging = allTools().filter(
      (t) =>
        !(t.name in NOT_INBOX_READS) &&
        (/conversation|inbox/.test(t.name) ||
          /^(list|read|send|delete)_(discord|slack|telegram|whatsapp)_/.test(
            t.name,
          )),
    );
    expect(messaging.length).toBeGreaterThan(10);
    // The inbox action tools (inline policies) are in the set too.
    expect(messaging.map((t) => t.name)).toEqual(
      expect.arrayContaining(['inbox_reply', 'inbox_find', 'inbox_scheduled']),
    );
    for (const tool of messaging) {
      for (const features of featureSets(tool)) {
        expect([tool.name, features]).toEqual([
          tool.name,
          expect.arrayContaining([{ plan: 'inbox:use' }]),
        ]);
      }
    }
  });

  it.each([
    ['whatsapp', /_whatsapp_/],
    ['discord', /_discord_/],
    ['slack', /_slack_/],
    ['campaigns', /_campaigns?$/],
  ] as const)('every %s tool carries its launch switch', (launch, re) => {
    const matching = allToolNames().filter((n) => re.test(n));
    expect(matching.length).toBeGreaterThan(0);
    for (const name of matching) {
      expect([name, TOOL_FEATURES[name]]).toEqual([
        name,
        expect.arrayContaining([{ launch }]),
      ]);
    }
  });

  it('telegram has no launch switch (it is live)', () => {
    for (const tool of allTools().filter((t) => t.name.includes('telegram'))) {
      for (const features of featureSets(tool)) {
        expect(features.some((f) => 'launch' in f)).toBe(false);
      }
    }
  });
});
