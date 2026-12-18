import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { EmbeddedSignupWhatsAppDto } from './embedded-signup-whatsapp.dto';

// The global pipe, as main.ts configures it.
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
const validate = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: EmbeddedSignupWhatsAppDto });

describe('EmbeddedSignupWhatsAppDto.onboardingType', () => {
  it.each(['business_app', 'new_number'])(
    'accepts %s',
    async (onboardingType) => {
      await expect(
        validate({ code: 'c', onboardingType }),
      ).resolves.toMatchObject({
        onboardingType,
      });
    },
  );

  it('accepts a body without it', async () => {
    const out = (await validate({ code: 'c' })) as EmbeddedSignupWhatsAppDto;
    expect(out).toMatchObject({ code: 'c' });
    expect(out.onboardingType).toBeUndefined();
  });

  it('refuses any other value', async () => {
    const err: unknown = await validate({
      code: 'c',
      onboardingType: 'personal',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(
      JSON.stringify((err as BadRequestException).getResponse()),
    ).toContain('onboardingType');
  });
});
