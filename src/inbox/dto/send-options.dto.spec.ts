import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SendOptionsDto, toSendOptions } from './send-options.dto';

/** Done was removed (0111). The live frontend may still send markDone until FE Part 3. */
describe('SendOptionsDto', () => {
  it('markDone is accepted and ignored', async () => {
    const dto = plainToInstance(SendOptionsDto, { markDone: true });
    expect(
      await validate(dto, { whitelist: true, forbidNonWhitelisted: true }),
    ).toEqual([]);
    const opts = toSendOptions({ markDone: true });
    expect(opts).toEqual({});
    expect('markDone' in opts).toBe(false);
  });

  it('typingStartedAt and force are still copied', () => {
    expect(
      toSendOptions({
        typingStartedAt: '2026-12-18T10:00:00.000Z',
        force: true,
      }),
    ).toEqual({
      typingStartedAt: new Date('2026-12-18T10:00:00.000Z'),
      force: true,
    });
  });
});
