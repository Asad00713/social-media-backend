import type { AgentToolDefinition } from '../maestro.types';
import { FEATURE_MIN_PLAN } from '../../billing/plan/plan-features';
import { assembleMaestroTools } from './assemble';
import { TOOL_FEATURES } from './tool-features.map';

/** Every service stubbed: the factories only close over them. */
function stubDeps() {
  const s = {} as never;
  return {
    users: s,
    workspaces: s,
    unsplash: s,
    pexels: s,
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
    channelAdmin: s,
  };
}

function allToolNames(): string[] {
  const tools: AgentToolDefinition[] = assembleMaestroTools(stubDeps(), {
    webSearchEnabled: true,
    canNavigate: true,
    // Slack is off at launch; build it here so its keys are checked too.
    slackEnabled: true,
  });
  return tools.map((t) => t.name);
}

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

  it('every inbox and channel-message tool needs inbox:use', () => {
    const messaging = allToolNames().filter(
      (n) =>
        /conversation|inbox/.test(n) ||
        /^(list|read|send|delete)_(discord|slack|telegram|whatsapp)_/.test(n),
    );
    expect(messaging.length).toBeGreaterThan(10);
    for (const name of messaging) {
      expect([name, TOOL_FEATURES[name]]).toEqual([
        name,
        expect.arrayContaining([{ plan: 'inbox:use' }]),
      ]);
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
    for (const name of allToolNames().filter((n) => n.includes('telegram'))) {
      expect(TOOL_FEATURES[name].some((f) => 'launch' in f)).toBe(false);
    }
  });
});
