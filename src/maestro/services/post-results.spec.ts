import { postResultOf } from './post-results';

describe('postResultOf', () => {
  const body = { kind: 'post', ok: true, action: 'scheduled', status: 'x' };

  it('keeps a successful write of each post tool, wrapped in refs or not', () => {
    const wrapped = { kind: 'refs', refs: [], data: body };
    for (const tool of ['compose_post', 'manage_post', 'publish_post']) {
      expect(postResultOf(tool, body)).toEqual({ tool, data: body });
      expect(postResultOf(tool, wrapped)).toEqual({ tool, data: wrapped });
    }
  });

  it('drops other tools, failures, confirm cards and non-objects', () => {
    expect(postResultOf('list_posts', body)).toBeNull();
    expect(postResultOf(undefined, body)).toBeNull();
    expect(
      postResultOf('compose_post', { kind: 'post', ok: false, message: 'm' }),
    ).toBeNull();
    expect(
      postResultOf('compose_post', { kind: 'question', questions: [] }),
    ).toBeNull();
    expect(postResultOf('compose_post', { kind: 'post', ok: true })).toBeNull();
    expect(postResultOf('compose_post', null)).toBeNull();
    expect(postResultOf('compose_post', [body])).toBeNull();
  });
});
