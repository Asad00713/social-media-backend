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

    it('redacts the search term of the contacts list', () => {
      expect(
        redactSensitivePath(`/inbox/workspaces/${W}/contacts?q=0300123`),
      ).toBe(`/inbox/workspaces/${W}/contacts?q=[redacted]`);
    });

    it('redacts it wherever it sits among other params, and keeps them', () => {
      expect(
        redactSensitivePath(
          `/inbox/workspaces/${W}/contacts?cursor=x&q=Ali&tag=VIP`,
        ),
      ).toBe(`/inbox/workspaces/${W}/contacts?cursor=x&q=[redacted]&tag=VIP`);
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
  });
});
