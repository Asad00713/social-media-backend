import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Fail-closed net over the wiring the unit specs cannot see: a provider
 * dropped from MaestroModule leaves every spec green while the feature is
 * dead in production (a supervisor the container never builds never polls;
 * the processor's transport is @Optional, so a missing one would silently
 * drop every WhatsApp agent message).
 */
const src = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(src, p), 'utf8');
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('WhatsApp agent wiring', () => {
  const mod = stripComments(read('maestro/maestro.module.ts'));

  it.each([
    'AgentPollerSupervisor,',
    'WhatsAppAgentTransport,',
    'WhatsAppAgentService,',
    'WhatsAppAgentMediaService,',
    'WhatsAppAgentRepository,',
    'provide: WA_AGENT_LIMITER',
    'provide: WA_AGENT_STORE_TOKEN',
    'provide: WA_AGENT_REDIS',
    'provide: WhatsAppAgentApiClient',
    'WhatsAppAgentRedisCloser,',
  ])('MaestroModule provides %s', (needle) => {
    expect(mod).toContain(needle);
  });

  it('spreads the WhatsApp agent providers into the module', () => {
    expect(mod).toMatch(
      /providers: \[[\s\S]*\.\.\.WHATSAPP_AGENT_PROVIDERS,[\s\S]*\]/,
    );
  });

  it('the supervisor gates itself on the process role at bootstrap', () => {
    const sup = stripComments(
      read('maestro/bridge/whatsapp-agent/agent-poller.supervisor.ts'),
    );
    expect(sup).toMatch(
      /onApplicationBootstrap\(\): void \{\s*if \(!runsQueues\(processRole\(\)\)\) return;/,
    );
  });

  it('the transport takes the media service (without it no file reaches Maestro)', () => {
    const t = stripComments(
      read('maestro/bridge/whatsapp-agent/whatsapp-agent.transport.ts'),
    );
    expect(t).toMatch(
      /@Optional\(\) private readonly media\?: WhatsAppAgentMediaService/,
    );
  });

  it('the old Cloud API WhatsApp bridge is still wired (owner: keep it)', () => {
    expect(mod).toContain('WhatsAppService,');
    const ctl = stripComments(read('maestro/maestro.controller.ts'));
    expect(ctl).toContain("@Post('bridge/whatsapp/link-token')");
  });
});
