import { BadRequestException, type ArgumentsHost } from '@nestjs/common';
import {
  TEMPLATE_ERRORS,
  TemplateValidationFilter,
  templateError,
  validationFailed,
} from './whatsapp-template-errors';
import { MEDIA } from './whatsapp-template-limits';

function hostStub() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({ getResponse: () => ({ status }) }),
  } as unknown as ArgumentsHost;
  return { host, status, json };
}

describe('template error envelope', () => {
  it('builds the envelope with params', () => {
    const e = templateError('NAME_TAKEN', {
      params: { name: 'weekend_box' },
      details: { groupKey: '1:weekend_box' },
    });
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse()).toEqual({
      statusCode: 409,
      code: 'NAME_TAKEN',
      message: 'weekend_box already exists. Add a language to it instead.',
      details: { groupKey: '1:weekend_box' },
    });
  });

  it('uses §5.0 copy verbatim', () => {
    expect(TEMPLATE_ERRORS.TEMPLATE_NOT_FOUND).toEqual({
      status: 404,
      message: 'This template no longer exists.',
    });
    expect(TEMPLATE_ERRORS.DRAFT_CHANGED.message).toBe(
      'Someone else changed this draft. Reload to see their version.',
    );
    expect(TEMPLATE_ERRORS.NO_ACTIVE_CHANNEL).toEqual({
      status: 409,
      message: 'Reconnect a WhatsApp number in this business account first.',
    });
    expect(TEMPLATE_ERRORS.WABA_NOT_FOUND.message).toBe(
      'This WhatsApp Business account isn’t connected to this workspace.',
    );
    expect(TEMPLATE_ERRORS.TEMPLATE_NOT_SENDABLE).toEqual({
      status: 409,
      message: 'Only active templates can be sent.',
    });
  });

  it('omits details when none', () =>
    expect(templateError('NOT_A_DRAFT').getResponse()).not.toHaveProperty(
      'details',
    ));

  it('fills every placeholder of a two-parameter message', () => {
    expect(
      templateError('TEMPLATE_LIMIT_REACHED', {
        params: { count: 250, limit: 250 },
      }).getResponse(),
    ).toMatchObject({
      message:
        'This account has 250 of 250 templates, Meta’s limit. Delete some to add more.',
    });
  });

  it('META_REJECTED_REQUEST carries Meta’s text, or none, never a raw placeholder', () => {
    expect(
      templateError('META_REJECTED_REQUEST', {
        params: { reason: 'Bad body' },
      }).getResponse(),
    ).toMatchObject({ message: 'Meta didn’t accept this template: Bad body' });
    expect(templateError('META_REJECTED_REQUEST').getResponse()).toMatchObject({
      message: 'Meta didn’t accept this template',
    });
  });

  it('media caps are SI bytes, the FE numbers', () =>
    expect([
      MEDIA.IMAGE.maxBytes,
      MEDIA.VIDEO.maxBytes,
      MEDIA.DOCUMENT.maxBytes,
    ]).toEqual([5_000_000, 16_000_000, 100_000_000]));

  it('validationFailed is 422 with issues', () => {
    const issues = [
      { path: 'body.text', rule: 'BODY_MAX', message: 'Too long' },
    ];
    const e = validationFailed(issues);
    expect(e.getStatus()).toBe(422);
    expect(e.getResponse()).toEqual({
      statusCode: 422,
      code: 'VALIDATION_FAILED',
      message: 'Fix the marked fields, then try again.',
      details: { issues },
    });
  });

  it('the filter turns a class-validator 400 into VALIDATION_FAILED', () => {
    const { host, status, json } = hostStub();
    new TemplateValidationFilter().catch(
      new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: ['language must be a string', 'name must be a string'],
      }),
      host,
    );
    expect(status).toHaveBeenCalledWith(422);
    expect(json).toHaveBeenCalledWith({
      statusCode: 422,
      code: 'VALIDATION_FAILED',
      message: 'Fix the marked fields, then try again.',
      details: {
        issues: [
          { path: '', rule: 'shape', message: 'language must be a string' },
          { path: '', rule: 'shape', message: 'name must be a string' },
        ],
      },
    });
  });

  it('the filter leaves a plain BadRequest alone', () => {
    const { host, status, json } = hostStub();
    const body = { statusCode: 400, message: 'Nope', code: 'SOMETHING' };
    new TemplateValidationFilter().catch(new BadRequestException(body), host);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(body);
  });
});
