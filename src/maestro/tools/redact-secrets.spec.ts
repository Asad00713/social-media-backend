import type { AgentToolDefinition } from '../maestro.types';
import { confirmCard } from './confirm';
import { REDACTED, redactSecrets, redactSecretsDeep } from './redact-secrets';
import { runTool } from './run-tool';

/** Telegram's documentation example token, split so no scanner reads it as a leak. */
const FAKE_TELEGRAM_TOKEN_SECRET = [
  'AAHdqTcvCH1vGWJxfSeof',
  'SAs0K5PALDsaw',
].join('');
const FAKE_TELEGRAM_TOKEN = `123456789:${FAKE_TELEGRAM_TOKEN_SECRET}`;

const CTX = { userId: 'u1', workspaceId: 'ws1' };

describe('redactSecrets', () => {
  const saved = { FRONTEND_URL: process.env.FRONTEND_URL };
  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://app.example.com/';
  });
  afterEach(() => {
    if (saved.FRONTEND_URL === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = saved.FRONTEND_URL;
  });

  it.each([
    [
      'Request failed: GET https://graph.facebook.com/v21.0/me?fields=id&access_token=EAAB123xyz',
      'access_token=EAAB123xyz',
    ],
    ['https://api.example.com/x?api_key=abc123def', 'abc123def'],
    ['https://app.example.com/invite/accept?token=tok_9f8e7d', 'tok_9f8e7d'],
    [
      'https://www.facebook.com/dialog/oauth?client_id=1&redirect_uri=x&state=st4te9&code=c0de1',
      'st4te9',
    ],
    ['key sk-ant-api03-abcdefghijklmnop', 'sk-ant-api03-abcdefghijklmnop'],
    ['stripe sk_live_51Habcdefghijk', 'sk_live_51Habcdefghijk'],
    ['hook whsec_abcdefghijklmn', 'whsec_abcdefghijklmn'],
    ['slack xoxb-1234567890-abcdefghij', 'xoxb-1234567890-abcdefghij'],
    [
      // Built at run time: a literal bot token in source trips GitHub's
      // secret scanner, even this one (Telegram's own documentation example).
      `bot ${FAKE_TELEGRAM_TOKEN}`,
      FAKE_TELEGRAM_TOKEN_SECRET,
    ],
    [
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
      'abcdefghijklmnopqrstuvwxyz',
    ],
    [
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ],
    ['join at https://app.example.com/join/ab-0123456789', 'ab-0123456789'],
    ['connect https://app.example.com/c/Xy9_secretRaw', 'Xy9_secretRaw'],
    ['report https://app.example.com/r/shareTok123', 'shareTok123'],
  ])('redacts %s', (input, secret) => {
    const out = redactSecrets(input);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it.each([
    'https://images.unsplash.com/photo-1?ixid=M3w1&ixlib=rb-4.0.3&q=80&w=1080',
    'https://bucket.r2.dev/a.png?X-Amz-Signature=abc&X-Amz-Credential=def',
    'https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&is=2&hm=abcdef',
    'https://www.reddit.com/r/socialmedia/comments/abc',
    'https://shop.example/promo?code=SUMMER24',
    'Is the discount still valid? My order is 123456789.',
    'desk-organizer-ideas-for-small-spaces-and-more',
  ])('leaves %s alone', (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it('walks objects and arrays without mutating the input', () => {
    const input = {
      a: ['ok', { b: 'see ?token=s3cr3t' }],
      n: 3,
      d: new Date(0),
    };
    const out = redactSecretsDeep(input);
    expect(JSON.stringify(out)).not.toContain('s3cr3t');
    expect(input.a[1]).toEqual({ b: 'see ?token=s3cr3t' });
    expect(out.n).toBe(3);
    expect(out.d).toBe(input.d);
  });
});

describe('runTool redacts results and errors', () => {
  function tool(handler: AgentToolDefinition['handler']): AgentToolDefinition {
    return { name: 'probe', description: 'probe', inputSchema: {}, handler };
  }

  it('a result string carrying a key is redacted', async () => {
    const out = await runTool(
      tool(async () => ({ text: 'my key is sk-ant-api03-abcdefghijklmnop' })),
      {},
      CTX,
    );
    expect(out.isError).toBe(false);
    expect(out.text).not.toContain('sk-ant-api03');
  });

  it('a thrown provider error quoting its URL is redacted', async () => {
    const out = await runTool(
      tool(async () => {
        throw new Error(
          'GET https://graph.threads.net/me?access_token=THQWabc123 failed',
        );
      }),
      {},
      CTX,
    );
    expect(out.isError).toBe(true);
    expect(out.text).not.toContain('THQWabc123');
  });

  it('the confirm card stamp keeps the original args', async () => {
    const args = { text: 'see https://x.example/?token=keepme' };
    const out = await runTool(
      tool(async () => confirmCard('Send it?', 'Yes, send')),
      args,
      CTX,
    );
    const parsed = JSON.parse(out.text) as {
      pendingAction?: { args: Record<string, unknown> };
    };
    expect(parsed.pendingAction?.args).toEqual(args);
  });
});
