import { FaviconService, normaliseDomain } from './favicon.service';

function imageResponse(bytes = 10, type = 'image/png'): Response {
  return new Response(Buffer.alloc(bytes, 1), {
    status: 200,
    headers: { 'content-type': type, 'content-length': String(bytes) },
  });
}

function serviceWith(fetchImpl: jest.Mock): FaviconService {
  const service = new FaviconService();
  service.fetchImpl = fetchImpl as unknown as FaviconService['fetchImpl'];
  return service;
}

describe('normaliseDomain', () => {
  it('accepts a hostname and drops www. and case', () => {
    expect(normaliseDomain('WWW.Example.com')).toBe('example.com');
    expect(normaliseDomain('blog.mean.ceo')).toBe('blog.mean.ceo');
  });

  it('refuses anything that is not a bare hostname', () => {
    for (const bad of [
      'https://example.com',
      'example.com/path',
      'localhost',
      'exa mple.com',
      '-bad.com',
      '',
      undefined,
      ['example.com'],
      'a'.repeat(260) + '.com',
    ]) {
      expect(normaliseDomain(bad)).toBeNull();
    }
  });
});

describe('FaviconService', () => {
  it('only ever asks Google’s fixed favicon host, with the domain as a parameter', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(imageResponse());
    await serviceWith(fetchImpl).get('example.com');
    const calls = fetchImpl.mock.calls as Array<[string]>;
    const url = new URL(calls[0][0]);
    expect(url.origin + url.pathname).toBe(
      'https://www.google.com/s2/favicons',
    );
    expect(url.searchParams.get('domain')).toBe('example.com');
  });

  it('never fetches for an invalid domain', async () => {
    const fetchImpl = jest.fn();
    expect(
      await serviceWith(fetchImpl).get('http://169.254.169.254'),
    ).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('serves a cached icon without fetching again', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(imageResponse());
    const service = serviceWith(fetchImpl);
    const first = await service.get('example.com');
    const second = await service.get('www.example.com');
    expect(first?.contentType).toBe('image/png');
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('shares one fetch between concurrent requests for a domain', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(imageResponse());
    const service = serviceWith(fetchImpl);
    await Promise.all([service.get('example.com'), service.get('example.com')]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-image, an oversized body and a failed request', async () => {
    const html = jest
      .fn()
      .mockResolvedValue(
        new Response('<html>', { headers: { 'content-type': 'text/html' } }),
      );
    expect(await serviceWith(html).get('a.com')).toBeNull();

    const huge = jest.fn().mockResolvedValue(imageResponse(70 * 1024));
    expect(await serviceWith(huge).get('b.com')).toBeNull();

    const down = jest.fn().mockRejectedValue(new Error('timeout'));
    expect(await serviceWith(down).get('c.com')).toBeNull();
  });

  it('refuses an SVG, which could run script on our origin', async () => {
    const svg = jest.fn().mockResolvedValue(imageResponse(10, 'image/svg+xml'));
    expect(await serviceWith(svg).get('svg.com')).toBeNull();
    const upper = jest
      .fn()
      .mockResolvedValue(imageResponse(10, 'IMAGE/PNG; charset=binary'));
    expect((await serviceWith(upper).get('png.com'))?.contentType).toBe(
      'image/png',
    );
  });

  it('remembers a miss so a missing icon is not fetched on every render', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error('down'));
    const service = serviceWith(fetchImpl);
    await service.get('example.com');
    await service.get('example.com');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
