import { Injectable, type PipeTransform } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { templateError } from './whatsapp-template-errors';

/**
 * A template `:id` is our row uuid. Anything else names no template, so it is
 * 404 TEMPLATE_NOT_FOUND (spec 5.0), never a 400: an id that cannot exist
 * reads the same as one that does not.
 */
@Injectable()
export class TemplateIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !isUUID(value)) {
      throw templateError('TEMPLATE_NOT_FOUND');
    }
    return value;
  }
}
