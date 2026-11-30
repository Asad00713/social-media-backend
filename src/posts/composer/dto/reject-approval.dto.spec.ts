import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { REJECTION_REASON_MAX, RejectApprovalDto } from './reject-approval.dto';

/** The app's ValidationPipe: transform + whitelist + forbidNonWhitelisted. */
const check = async (body: Record<string, unknown>) => {
  const dto = plainToInstance(RejectApprovalDto, body);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, errors };
};

describe('RejectApprovalDto', () => {
  it('accepts a reason and trims the spaces around it', async () => {
    const { dto, errors } = await check({ reason: '  Wrong offer date  ' });
    expect(errors).toEqual([]);
    expect(dto.reason).toBe('Wrong offer date');
  });

  it('refuses a missing, empty or blank reason', async () => {
    for (const body of [{}, { reason: '' }, { reason: '   \n ' }]) {
      expect((await check(body)).errors).not.toEqual([]);
    }
  });

  it('refuses a reason that is not a string', async () => {
    expect((await check({ reason: 12 })).errors).not.toEqual([]);
  });

  it('accepts exactly the maximum and refuses one more', async () => {
    const atLimit = 'a'.repeat(REJECTION_REASON_MAX);
    expect((await check({ reason: atLimit })).errors).toEqual([]);
    expect((await check({ reason: atLimit + 'a' })).errors).not.toEqual([]);
  });

  it('measures the length after trimming', async () => {
    const padded = ` ${'a'.repeat(REJECTION_REASON_MAX)} `;
    expect((await check({ reason: padded })).errors).toEqual([]);
  });
});
