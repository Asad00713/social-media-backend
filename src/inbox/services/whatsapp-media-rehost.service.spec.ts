import { WhatsAppMediaRehostService } from './whatsapp-media-rehost.service';

// Meta and R2 are mocks. Both fetches are stubbed so a stray real call fails
// loudly, and every case proves neither was reached.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const REAL_FETCH = global.fetch;
let fetchSpy: jest.Mock;
beforeEach(() => {
  mockUndiciCalls.n = 0;
  fetchSpy = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec'));
  global.fetch = fetchSpy as never;
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mockUndiciCalls.n).toBe(0);
  global.fetch = REAL_FETCH;
});

const channel = { id: 7, workspaceId: 'ws' };

function make() {
  const channelService = { getAccessToken: jest.fn().mockResolvedValue('tok') };
  const whatsapp = {
    downloadMedia: jest.fn().mockResolvedValue({
      buffer: Buffer.from([1]),
      contentType: 'image/jpeg',
    }),
  };
  const r2 = {
    uploadBuffer: jest
      .fn()
      .mockResolvedValue({ key: 'k', publicUrl: 'https://r2/k' }),
  };
  const svc = new WhatsAppMediaRehostService(
    channelService as any,
    whatsapp as any,
    r2 as any,
  );
  return { svc, channelService, whatsapp, r2 };
}

describe('WhatsAppMediaRehostService.rehost', () => {
  it('gets the token, downloads, uploads and returns the R2 url', async () => {
    const d = make();
    const out = await d.svc.rehost(channel, {
      mediaId: 'mid',
      kind: 'image',
      mimeType: 'image/png',
    });
    expect(d.channelService.getAccessToken).toHaveBeenCalledWith(7, 'ws');
    expect(d.whatsapp.downloadMedia).toHaveBeenCalledWith('tok', 'mid');
    expect(d.r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'image',
        workspaceId: 'ws',
        contentType: 'image/png',
        filename: 'whatsapp-mid',
      }),
    );
    expect(out).toEqual({
      kind: 'image',
      url: 'https://r2/k',
      contentType: 'image/png',
      name: null,
      size: 1,
    });
  });

  it('falls back to the downloaded content type when the message has none', async () => {
    const d = make();
    const out = await d.svc.rehost(channel, { mediaId: 'mid', kind: 'image' });
    expect(out.contentType).toBe('image/jpeg');
  });

  it('files audio under the voice kind but keeps the audio kind on the attachment', async () => {
    const d = make();
    const out = await d.svc.rehost(channel, { mediaId: 'a1', kind: 'audio' });
    expect(d.r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'voice', filename: 'whatsapp-a1' }),
    );
    expect(out.kind).toBe('audio');
  });

  it('keeps the document filename', async () => {
    const d = make();
    await d.svc.rehost(channel, {
      mediaId: 'f1',
      kind: 'file',
      filename: 'menu.pdf',
    });
    expect(d.r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'file', filename: 'menu.pdf' }),
    );
  });

  it('returns the document name and the byte count it stored', async () => {
    const d = make();
    d.whatsapp.downloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(2048),
      contentType: 'application/pdf',
    });
    const out = await d.svc.rehost(channel, {
      mediaId: 'f1',
      kind: 'file',
      filename: 'menu.pdf',
    });
    expect(out.name).toBe('menu.pdf');
    expect(out.size).toBe(2048);
  });

  it('a photo has no name, never the storage fallback name', async () => {
    const d = make();
    const out = await d.svc.rehost(channel, { mediaId: 'mid', kind: 'image' });
    expect(out.name).toBeNull();
    expect(out.size).toBe(1);
  });

  it('throws when the download fails, and uploads nothing', async () => {
    const d = make();
    d.whatsapp.downloadMedia.mockRejectedValue(new Error('boom'));
    await expect(
      d.svc.rehost(channel, { mediaId: 'mid', kind: 'image' }),
    ).rejects.toThrow('boom');
    expect(d.r2.uploadBuffer).not.toHaveBeenCalled();
  });

  it('throws when the upload fails', async () => {
    const d = make();
    d.r2.uploadBuffer.mockRejectedValue(new Error('r2 down'));
    await expect(
      d.svc.rehost(channel, { mediaId: 'mid', kind: 'image' }),
    ).rejects.toThrow('r2 down');
  });
});
