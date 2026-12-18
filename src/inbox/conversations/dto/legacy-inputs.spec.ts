import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BulkConversationsDto } from './bulk.dto';
import { ListConversationsQueryDto } from './list-conversations.query';
import { PatchConversationDto } from './patch-conversation.dto';

/**
 * Done was removed (0111). Until FE Part 3 is live everywhere, the old
 * frontend's views, statuses and bulk action must still answer 200.
 */
const OPTS = { whitelist: true, forbidNonWhitelisted: true };
const ID = '11111111-1111-4111-8111-111111111111';

describe('pre-Part-3 inputs', () => {
  it.each(['to_reply', 'done'])('view=%s lists All', async (view) => {
    const dto = plainToInstance(ListConversationsQueryDto, { view });
    expect(await validate(dto, OPTS)).toEqual([]);
    expect(dto.view).toBe('all');
  });

  it('a missing view lists All', async () => {
    const dto = plainToInstance(ListConversationsQueryDto, {});
    expect(await validate(dto, OPTS)).toEqual([]);
    expect(dto.view).toBe('all');
  });

  it.each(['later', 'scheduled', 'all'])('view=%s is kept', async (view) => {
    const dto = plainToInstance(ListConversationsQueryDto, { view });
    expect(await validate(dto, OPTS)).toEqual([]);
    expect(dto.view).toBe(view);
  });

  it.each(['done', 'to_reply'])(
    'PATCH status %s means open',
    async (status) => {
      const dto = plainToInstance(PatchConversationDto, { status });
      expect(await validate(dto, OPTS)).toEqual([]);
      expect(dto.status).toBe('open');
    },
  );

  it('PATCH status closed is refused', async () => {
    const dto = plainToInstance(PatchConversationDto, { status: 'closed' });
    expect(await validate(dto, OPTS)).not.toEqual([]);
  });

  it.each(['done', 'open'])('bulk %s is accepted', async (action) => {
    const dto = plainToInstance(BulkConversationsDto, { ids: [ID], action });
    expect(await validate(dto, OPTS)).toEqual([]);
  });
});
