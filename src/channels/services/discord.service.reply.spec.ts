import { DiscordService } from './discord.service';

/**
 * A reply whose parent was deleted on Discord must still deliver, as a plain
 * message: Discord's default (`fail_if_not_exists: true`) rejects it, and
 * every retry and scheduled fire would fail the same way.
 */
describe('DiscordService.createMessage as a reply', () => {
  const withRest = () => {
    const svc = new DiscordService();
    const post = jest
      .fn<Promise<unknown>, [string, { body: unknown; files?: unknown }]>()
      .mockResolvedValue({ id: 'm2', channel_id: 'c1' });
    (svc as unknown as { rest: unknown }).rest = { post };
    return { svc, post };
  };

  it('answers the message, and sends without the quote if it is gone', async () => {
    const { svc, post } = withRest();
    await svc.createMessage('c1', { content: 'hi', messageReferenceId: 'm1' });
    expect(post.mock.calls[0][1].body).toEqual({
      content: 'hi',
      message_reference: { message_id: 'm1', fail_if_not_exists: false },
    });
  });

  it('a plain message sends no reference', async () => {
    const { svc, post } = withRest();
    await svc.createMessage('c1', { content: 'hi' });
    expect(post.mock.calls[0][1].body).toEqual({ content: 'hi' });
  });
});
