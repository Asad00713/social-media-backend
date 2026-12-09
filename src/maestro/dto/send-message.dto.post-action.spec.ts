import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SendMaestroMessageDto } from './send-message.dto';

async function errorsFor(body: unknown): Promise<string[]> {
  const dto = plainToInstance(SendMaestroMessageDto, body);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.map((e) => e.property);
}

describe('SendMaestroMessageDto.postAction', () => {
  it.each([
    [{ messageId: 'm-1', action: 'save' }],
    [{ messageId: 'm-1', action: 'publish' }],
    [
      {
        messageId: 'm-1',
        action: 'schedule',
        scheduledAt: '2031-05-01T08:15:00.000Z',
      },
    ],
  ])('accepts %j', async (postAction) => {
    expect(await errorsFor({ message: 'Save', postAction })).toEqual([]);
  });

  it.each([
    ['an unknown action', { messageId: 'm-1', action: 'delete' }],
    ['no message id', { action: 'save' }],
    [
      'a time that is not ISO-8601',
      { messageId: 'm-1', action: 'schedule', scheduledAt: 'next tuesday' },
    ],
    [
      // The proposal is read from the server's record; a request cannot
      // smuggle in different content or channels.
      'post content in the click',
      { messageId: 'm-1', action: 'save', content: 'something else' },
    ],
  ])('rejects %s', async (_label, postAction) => {
    expect(await errorsFor({ message: 'x', postAction })).toContain(
      'postAction',
    );
  });
});
