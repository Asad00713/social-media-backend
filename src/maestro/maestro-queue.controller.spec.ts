import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MaestroQueueController } from './maestro-queue.controller';
import {
  EnqueueMaestroMessageDto,
  MAESTRO_MESSAGE_MAX_LENGTH,
  ReorderMaestroQueueDto,
  UpdateQueuedMaestroMessageDto,
} from './dto/send-message.dto';

const OWNER = { userId: 'user-owner' };
const STRANGER = { userId: 'user-other' };
const CONV = 'conv-1';
const ITEM = '6f1c1d3e-4a5b-4c6d-8e7f-001122334455';

function setup() {
  const conversations = {
    findById: jest.fn((id: string) =>
      id === CONV
        ? Promise.resolve({ id: CONV, userId: OWNER.userId })
        : Promise.reject(new NotFoundException(`Conversation ${id} not found`)),
    ),
  };
  const queue = {
    enqueue: jest.fn().mockResolvedValue('queued'),
    update: jest.fn().mockResolvedValue('ok'),
    remove: jest.fn().mockResolvedValue('ok'),
    reorder: jest.fn((_c: string, ids: string[]) => Promise.resolve(ids)),
  };
  const controller = new MaestroQueueController(
    conversations as never,
    queue as never,
  );
  return { controller, conversations, queue };
}

/** The `code` a refused request carries, as the client reads it. */
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpException) {
      return (err.getResponse() as { code?: string }).code ?? '';
    }
    throw err;
  }
  throw new Error('expected a refusal');
}

async function errorsOf<T extends object>(
  cls: new () => T,
  body: unknown,
): Promise<string[]> {
  const errors = await validate(plainToInstance(cls, body) as object);
  return errors.map((e) => e.property);
}

describe('MaestroQueueController', () => {
  describe('ownership', () => {
    it('only the conversation’s own user touches its queue', async () => {
      const { controller, queue } = setup();
      const body = { id: ITEM, text: 'hi' };

      await expect(controller.enqueue(STRANGER, CONV, body)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        controller.update(STRANGER, CONV, ITEM, { text: 'x' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(controller.remove(STRANGER, CONV, ITEM)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        controller.reorder(STRANGER, CONV, { ids: [ITEM] }),
      ).rejects.toThrow(ForbiddenException);
      // Refused before the queue was ever reached.
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(queue.update).not.toHaveBeenCalled();
      expect(queue.remove).not.toHaveBeenCalled();
      expect(queue.reorder).not.toHaveBeenCalled();
    });

    it('an unknown conversation is 404', async () => {
      const { controller, queue } = setup();
      await expect(
        controller.enqueue(OWNER, 'nope', { id: ITEM, text: 'hi' }),
      ).rejects.toThrow(NotFoundException);
      expect(queue.enqueue).not.toHaveBeenCalled();
    });
  });

  describe('POST', () => {
    it('201 { id, status: queued }', async () => {
      const { controller, queue } = setup();
      await expect(
        controller.enqueue(OWNER, CONV, { id: ITEM, text: 'also blue' }),
      ).resolves.toEqual({ id: ITEM, status: 'queued' });
      expect(queue.enqueue).toHaveBeenCalledWith(CONV, {
        id: ITEM,
        text: 'also blue',
      });
    });

    it.each(['NO_ACTIVE_TURN', 'QUEUE_FULL', 'ALREADY_TAKEN'])(
      '%s is a 409 carrying that code',
      async (code) => {
        const { controller, queue } = setup();
        queue.enqueue.mockResolvedValue(code);
        const p = controller.enqueue(OWNER, CONV, { id: ITEM, text: 'hi' });
        await expect(p).rejects.toThrow(ConflictException);
        await expect(
          codeOf(controller.enqueue(OWNER, CONV, { id: ITEM, text: 'hi' })),
        ).resolves.toBe(code);
      },
    );
  });

  describe('PATCH / DELETE', () => {
    it('PATCH answers { id, text }', async () => {
      const { controller } = setup();
      await expect(
        controller.update(OWNER, CONV, ITEM, { text: 'edited' }),
      ).resolves.toEqual({ id: ITEM, text: 'edited' });
    });

    it('a taken message is 409 ALREADY_TAKEN on both', async () => {
      const { controller, queue } = setup();
      queue.update.mockResolvedValue('ALREADY_TAKEN');
      queue.remove.mockResolvedValue('ALREADY_TAKEN');
      await expect(
        codeOf(controller.update(OWNER, CONV, ITEM, { text: 'x' })),
      ).resolves.toBe('ALREADY_TAKEN');
      await expect(codeOf(controller.remove(OWNER, CONV, ITEM))).resolves.toBe(
        'ALREADY_TAKEN',
      );
    });

    it('an id never queued is 404, and Redis down is 503', async () => {
      const { controller, queue } = setup();
      queue.update.mockResolvedValue('NOT_FOUND');
      queue.remove.mockResolvedValue('UNAVAILABLE');
      const notFound = controller.update(OWNER, CONV, ITEM, { text: 'x' });
      await expect(notFound).rejects.toThrow(NotFoundException);
      await expect(
        codeOf(controller.update(OWNER, CONV, ITEM, { text: 'x' })),
      ).resolves.toBe('QUEUE_ITEM_NOT_FOUND');
      await expect(codeOf(controller.remove(OWNER, CONV, ITEM))).resolves.toBe(
        'QUEUE_UNAVAILABLE',
      );
    });
  });

  describe('PUT order', () => {
    it('answers the order the queue now has', async () => {
      const { controller, queue } = setup();
      queue.reorder.mockResolvedValue([ITEM]);
      await expect(
        controller.reorder(OWNER, CONV, { ids: [ITEM, 'gone'] }),
      ).resolves.toEqual({ ids: [ITEM] });
    });
  });

  describe('validation', () => {
    it('takes a uuid id and text up to the normal message cap', async () => {
      await expect(
        errorsOf(EnqueueMaestroMessageDto, {
          id: ITEM,
          text: 'x'.repeat(MAESTRO_MESSAGE_MAX_LENGTH),
        }),
      ).resolves.toEqual([]);
    });

    it('refuses text over the cap, blank text, or a non-string', async () => {
      for (const text of [
        'x'.repeat(MAESTRO_MESSAGE_MAX_LENGTH + 1),
        '   ',
        '',
        42,
      ]) {
        await expect(
          errorsOf(EnqueueMaestroMessageDto, { id: ITEM, text }),
        ).resolves.toEqual(['text']);
        await expect(
          errorsOf(UpdateQueuedMaestroMessageDto, { text }),
        ).resolves.toEqual(['text']);
      }
    });

    it('refuses an id that is not a uuid', async () => {
      await expect(
        errorsOf(EnqueueMaestroMessageDto, { id: 'not-a-uuid', text: 'hi' }),
      ).resolves.toEqual(['id']);
    });

    it('reorder takes uuids only', async () => {
      await expect(
        errorsOf(ReorderMaestroQueueDto, { ids: [ITEM] }),
      ).resolves.toEqual([]);
      await expect(
        errorsOf(ReorderMaestroQueueDto, { ids: [ITEM, 'x'] }),
      ).resolves.toEqual(['ids']);
      await expect(
        errorsOf(ReorderMaestroQueueDto, { ids: 'x' }),
      ).resolves.toEqual(['ids']);
    });
  });
});
