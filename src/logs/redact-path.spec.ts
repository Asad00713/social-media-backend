import { redactSensitivePath } from './redact-path';

describe('redactSensitivePath', () => {
  const TOKEN = 'Zk3v_-Q9pLmN0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123';

  it('replaces the connect link token and keeps the rest of the path', () => {
    expect(redactSensitivePath(`/public/connect-links/${TOKEN}`)).toBe(
      '/public/connect-links/[redacted]',
    );
    expect(
      redactSensitivePath(`/public/connect-links/${TOKEN}/instagram/start`),
    ).toBe('/public/connect-links/[redacted]/instagram/start');
  });

  it('keeps the query string', () => {
    expect(redactSensitivePath(`/public/connect-links/${TOKEN}?a=1`)).toBe(
      '/public/connect-links/[redacted]?a=1',
    );
  });

  it('redacts the Facebook selection id in the query of a connect link path', () => {
    const SEL = 'q7Yx2LmN0aBcDeFgHiJkLmNoPqRsTuVw';
    expect(
      redactSensitivePath(
        `/public/connect-links/${TOKEN}/facebook/pages?selection=${SEL}`,
      ),
    ).toBe(
      '/public/connect-links/[redacted]/facebook/pages?selection=[redacted]',
    );
    // wherever it sits in the query, and the other params stay
    expect(
      redactSensitivePath(
        `/public/connect-links/${TOKEN}/facebook/pages?a=1&selection=${SEL}&b=2`,
      ),
    ).toBe(
      '/public/connect-links/[redacted]/facebook/pages?a=1&selection=[redacted]&b=2',
    );
    // inside a message too (Nest's 404 spells the URL)
    const msg = redactSensitivePath(
      `Cannot GET /public/connect-links/${TOKEN}/facebook/pagez?selection=${SEL}`,
    );
    expect(msg).not.toContain(SEL);
    expect(msg).not.toContain(TOKEN);
  });

  it('leaves a selection param of other paths alone', () => {
    expect(redactSensitivePath('/workspaces/abc/posts?selection=3')).toBe(
      '/workspaces/abc/posts?selection=3',
    );
  });

  it('leaves other paths alone', () => {
    expect(redactSensitivePath('/workspaces/abc/connect-links')).toBe(
      '/workspaces/abc/connect-links',
    );
    expect(redactSensitivePath('/auth/me')).toBe('/auth/me');
  });

  describe('WhatsApp numbers', () => {
    const KEY = '106:1234567890:923001234567';

    it('redacts the whole thread key of a DM route', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/w1/dms/${KEY}/template`),
      ).toBe('/inbox/workspaces/w1/dms/[redacted]/template');
      expect(redactSensitivePath(`/inbox/workspaces/w1/dms/${KEY}`)).toBe(
        '/inbox/workspaces/w1/dms/[redacted]',
      );
    });

    it('redacts the %3A-encoded key', () => {
      expect(
        redactSensitivePath(
          '/inbox/workspaces/w1/dms/106%3A1234567890%3A923001234567/template',
        ),
      ).toBe('/inbox/workspaces/w1/dms/[redacted]/template');
    });

    it('redacts the key in the conversation delete route', () => {
      expect(
        redactSensitivePath(
          '/inbox/workspaces/w/dms/conversation/7%3A106%3A923001234567',
        ),
      ).toBe('/inbox/workspaces/w/dms/conversation/[redacted]');
    });

    it('keeps the suffix and query after the key', () => {
      expect(
        redactSensitivePath(
          `/inbox/workspaces/w1/dms/${KEY}/whatsapp-templates?x=1`,
        ),
      ).toBe('/inbox/workspaces/w1/dms/[redacted]/whatsapp-templates?x=1');
    });

    it('redacts the contacts search term, wherever it sits', () => {
      expect(
        redactSensitivePath(
          '/inbox/workspaces/w1/whatsapp/channels/7/contacts?q=300',
        ),
      ).toBe('/inbox/workspaces/w1/whatsapp/channels/7/contacts?q=[redacted]');
      expect(
        redactSensitivePath(
          '/inbox/workspaces/w1/whatsapp/channels/7/contacts?foo=1&q=300&limit=5',
        ),
      ).toBe(
        '/inbox/workspaces/w1/whatsapp/channels/7/contacts?foo=1&q=[redacted]&limit=5',
      );
    });

    it('redacts every search term, any key spelling, trailing slash too', () => {
      expect(
        redactSensitivePath(
          '/inbox/workspaces/w1/whatsapp/channels/7/contacts/?q=300&limit=5&%51=0300',
        ),
      ).toBe(
        '/inbox/workspaces/w1/whatsapp/channels/7/contacts/?q=[redacted]&limit=5&%51=[redacted]',
      );
    });

    it('leaves unrelated URLs alone', () => {
      expect(
        redactSensitivePath(
          '/inbox/workspaces/w1/whatsapp/channels/7/contacts',
        ),
      ).toBe('/inbox/workspaces/w1/whatsapp/channels/7/contacts');
      expect(redactSensitivePath('/workspaces/abc/posts?q=300')).toBe(
        '/workspaces/abc/posts?q=300',
      );
    });
  });

  describe('Contacts search and export', () => {
    const W = '0b6f7c1e-3a52-4f6e-9d1a-5c2e8f4a7b90';

    it("redacts the search of a campaign's people", () => {
      expect(
        redactSensitivePath(
          `/whatsapp-campaigns/workspaces/${W}/${W}/people?view=getting&q=0300`,
        ),
      ).toBe(
        `/whatsapp-campaigns/workspaces/${W}/${W}/people?view=getting&q=[redacted]`,
      );
      expect(
        redactSensitivePath(
          `/whatsapp-campaigns/workspaces/${W}/${W}/results?q=0300&tab=read`,
        ),
      ).toBe(
        `/whatsapp-campaigns/workspaces/${W}/${W}/results?q=[redacted]&tab=read`,
      );
    });

    it('redacts the search term of the contacts list', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts?q=0300123`),
      ).toBe(`/inbox/workspaces/${W}/contacts?q=[redacted]`);
    });

    it('redacts it wherever it sits among other params, and keeps them', () => {
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts?limit=5&q=Ali&tag=VIP`,
        ),
      ).toBe(`/inbox/workspaces/${W}/contacts?limit=5&q=[redacted]&tag=VIP`);
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts?q=Ali&tag=VIP`),
      ).toBe(`/inbox/workspaces/${W}/contacts?q=[redacted]&tag=VIP`);
    });

    it('redacts it on the export route too', () => {
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts/export?q=ali@x.co`,
        ),
      ).toBe(`/inbox/workspaces/${W}/contacts/export?q=[redacted]`);
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts/export?tag=VIP&q=0300123`,
        ),
      ).toBe(`/inbox/workspaces/${W}/contacts/export?tag=VIP&q=[redacted]`);
    });

    it('redacts it inside a message too (Nest spells the URL in a 404)', () => {
      const msg = redactSensitivePath(
        `Cannot GET /inbox/workspaces/${W}/contacts?q=+92300`,
      );
      expect(msg).toBe(
        `Cannot GET /inbox/workspaces/${W}/contacts?q=[redacted]`,
      );
      expect(msg).not.toContain('92300');
    });

    it('leaves the tags route and a q-less list alone', () => {
      expect(redactSensitivePath(`/inbox/workspaces/${W}/contacts/tags`)).toBe(
        `/inbox/workspaces/${W}/contacts/tags`,
      );
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts?tag=VIP&limit=5`),
      ).toBe(`/inbox/workspaces/${W}/contacts?tag=VIP&limit=5`);
    });

    it('does not touch a param that merely ends in q, or a q on other paths', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts?faq=1&seq=2`),
      ).toBe(`/inbox/workspaces/${W}/contacts?faq=1&seq=2`);
      expect(redactSensitivePath(`/workspaces/${W}/posts?q=300`)).toBe(
        `/workspaces/${W}/posts?q=300`,
      );
    });

    it('redacts every q when the query repeats it, and keeps the others', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts?q=a&q=0300123`),
      ).toBe(`/inbox/workspaces/${W}/contacts?q=[redacted]&q=[redacted]`);
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts?q=Ali&tag=VIP&q=0300123`,
        ),
      ).toBe(
        `/inbox/workspaces/${W}/contacts?q=[redacted]&tag=VIP&q=[redacted]`,
      );
    });

    it('redacts q first, in the middle and last', () => {
      const base = `/inbox/workspaces/${W}/contacts`;
      expect(redactSensitivePath(`${base}?q=Ali&a=1&b=2`)).toBe(
        `${base}?q=[redacted]&a=1&b=2`,
      );
      expect(redactSensitivePath(`${base}?a=1&q=Ali&b=2`)).toBe(
        `${base}?a=1&q=[redacted]&b=2`,
      );
      expect(redactSensitivePath(`${base}?a=1&b=2&q=Ali`)).toBe(
        `${base}?a=1&b=2&q=[redacted]`,
      );
    });

    it('redacts it behind a trailing slash, on the list and the export', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts/?q=Ali`),
      ).toBe(`/inbox/workspaces/${W}/contacts/?q=[redacted]`);
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts/export/?q=Ali`),
      ).toBe(`/inbox/workspaces/${W}/contacts/export/?q=[redacted]`);
    });

    it('redacts a percent-encoded or upper-case key, and an upper-case route', () => {
      const base = `/inbox/workspaces/${W}/contacts`;
      expect(redactSensitivePath(`${base}?%71=Ali`)).toBe(
        `${base}?%71=[redacted]`,
      );
      expect(redactSensitivePath(`${base}?%51=Ali`)).toBe(
        `${base}?%51=[redacted]`,
      );
      expect(redactSensitivePath(`${base}?Q=Ali`)).toBe(`${base}?Q=[redacted]`);
      expect(redactSensitivePath(`${base}?q%5B%5D=Ali&q[0]=Bo`)).toBe(
        `${base}?q%5B%5D=[redacted]&q[0]=[redacted]`,
      );
      expect(
        redactSensitivePath(`/INBOX/WORKSPACES/${W}/CONTACTS/EXPORT?q=Ali`),
      ).toBe(`/INBOX/WORKSPACES/${W}/CONTACTS/EXPORT?q=[redacted]`);
    });

    it('redacts the whole query when a key cannot be decoded, and never throws', () => {
      const url = `/inbox/workspaces/${W}/contacts?%E0%A4%A=1&q=Ali`;
      expect(() => redactSensitivePath(url)).not.toThrow();
      expect(redactSensitivePath(url)).toBe(
        `/inbox/workspaces/${W}/contacts?[redacted]`,
      );
    });

    it('leaves an empty or valueless q as it is', () => {
      const base = `/inbox/workspaces/${W}/contacts`;
      expect(redactSensitivePath(`${base}?q=&tag=VIP`)).toBe(
        `${base}?q=&tag=VIP`,
      );
      expect(redactSensitivePath(`${base}?q&tag=VIP`)).toBe(
        `${base}?q&tag=VIP`,
      );
    });

    it('keeps the exact bytes of the other params and the fragment', () => {
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts?limit=a%2Bb&q=Ali+Khan&tag=V%20IP&x=1+2#top`,
        ),
      ).toBe(
        `/inbox/workspaces/${W}/contacts?limit=a%2Bb&q=[redacted]&tag=V%20IP&x=1+2#top`,
      );
    });

    it('redacts every q inside a Cannot GET message', () => {
      const msg = redactSensitivePath(
        `Cannot GET /inbox/workspaces/${W}/contacts/?Q=Ali&q=%2B92300`,
      );
      expect(msg).toBe(
        `Cannot GET /inbox/workspaces/${W}/contacts/?Q=[redacted]&q=[redacted]`,
      );
    });

    it('redacts every URL inside a multi-line stack, and leaves the rest', () => {
      const stack = [
        `NotFoundException: Cannot GET /inbox/workspaces/${W}/contacts?q=Ali&q=0300123`,
        '    at Router.handle (/app/node_modules/router/index.js:10:5)',
        `    at fetch /inbox/workspaces/${W}/contacts/export/?%71=ali@x.co&tag=VIP`,
        '    at Layer.handle (/app/dist/main.js:1:1)',
      ].join('\n');
      const out = redactSensitivePath(stack);
      expect(out).toBe(
        [
          `NotFoundException: Cannot GET /inbox/workspaces/${W}/contacts?q=[redacted]&q=[redacted]`,
          '    at Router.handle (/app/node_modules/router/index.js:10:5)',
          `    at fetch /inbox/workspaces/${W}/contacts/export/?%71=[redacted]&tag=VIP`,
          '    at Layer.handle (/app/dist/main.js:1:1)',
        ].join('\n'),
      );
      expect(out).not.toContain('Ali');
      expect(out).not.toContain('0300123');
      expect(out).not.toContain('ali@x.co');
    });

    // The cursor is base64url JSON of the last contact's lower-cased name.
    const CURSOR = Buffer.from(
      JSON.stringify({ k: 'ali khan', i: W }),
      'utf8',
    ).toString('base64url');

    it('redacts the list cursor: it carries a contact name', () => {
      const out = redactSensitivePath(
        `/inbox/workspaces/${W}/contacts?cursor=${CURSOR}&limit=50`,
      );
      expect(out).toBe(
        `/inbox/workspaces/${W}/contacts?cursor=[redacted]&limit=50`,
      );
      expect(out).not.toContain(CURSOR);
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts/export/?cursor=${CURSOR}`,
        ),
      ).toBe(`/inbox/workspaces/${W}/contacts/export/?cursor=[redacted]`);
    });

    it('redacts both q and cursor in one query, and every repeated cursor', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts?q=a&cursor=b`),
      ).toBe(`/inbox/workspaces/${W}/contacts?q=[redacted]&cursor=[redacted]`);
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts?cursor=a&tag=VIP&cursor=b`,
        ),
      ).toBe(
        `/inbox/workspaces/${W}/contacts?cursor=[redacted]&tag=VIP&cursor=[redacted]`,
      );
    });

    it('redacts an encoded or upper-case cursor key, and its bracket form', () => {
      const base = `/inbox/workspaces/${W}/contacts`;
      expect(redactSensitivePath(`${base}?%63ursor=${CURSOR}`)).toBe(
        `${base}?%63ursor=[redacted]`,
      );
      expect(redactSensitivePath(`${base}?CURSOR=x&Cursor=y`)).toBe(
        `${base}?CURSOR=[redacted]&Cursor=[redacted]`,
      );
      expect(redactSensitivePath(`${base}?cursor%5B%5D=x`)).toBe(
        `${base}?cursor%5B%5D=[redacted]`,
      );
    });

    it('does not touch a key that merely contains cursor', () => {
      const base = `/inbox/workspaces/${W}/contacts`;
      expect(redactSensitivePath(`${base}?nextcursor=1&cursors=2`)).toBe(
        `${base}?nextcursor=1&cursors=2`,
      );
    });

    it('leaves a cursor on the tags route alone, as it does q', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts/tags?cursor=x`),
      ).toBe(`/inbox/workspaces/${W}/contacts/tags?cursor=x`);
    });

    it('leaves a q on the tags route alone: it is not a search', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts/tags?q=x`),
      ).toBe(`/inbox/workspaces/${W}/contacts/tags?q=x`);
    });

    it('finishes quickly on a 30kB pathological input', () => {
      const inputs = [
        `/inbox/workspaces/${W}/contacts?` + '&'.repeat(30_000),
        '/contacts'.repeat(3_400),
        '/contacts/export/'.repeat(1_800) + 'x',
        '/contacts' + '/'.repeat(30_000) + 'x',
        `/inbox/workspaces/${W}/contacts?` + 'q=a&'.repeat(7_500),
        '/contacts?q=a'.repeat(2_300),
      ];
      for (const input of inputs) {
        const start = performance.now();
        redactSensitivePath(input);
        expect(performance.now() - start).toBeLessThan(50);
      }
    });
  });
});
