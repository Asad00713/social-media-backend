// Checks the WhatsApp campaign bodies share.

import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  IsDefined,
  IsObject,
  isISO8601,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { cleanText } from '../lib/clean-text';

const INSTANT =
  /^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A moment, with its zone. Without one ("2027-01-05T10:00") the server would
 * read it on its own clock and the campaign would go at the wrong hour.
 */
export const IsInstant = () =>
  ValidateBy({
    name: 'isInstant',
    validator: {
      validate: (v: unknown) =>
        typeof v === 'string' &&
        INSTANT.test(v) &&
        isISO8601(v, { strict: true }) &&
        !Number.isNaN(Date.parse(v)),
      defaultMessage: () =>
        '$property must be a date and time with a zone, like 2027-01-05T10:00:00Z',
    },
  });

/** Absent is fine, null is not: these columns can't be cleared. */
export const IfSent = () => ValidateIf((_o, value) => value !== undefined);

/** One nested object. `ValidateNested` alone lets `[]` and a missing one by. */
export const IsNested = () =>
  applyDecorators(IsDefined(), IsObject(), ValidateNested());

/** A list of nested objects; `[[]]` is refused. */
export const IsNestedList = () =>
  applyDecorators(IsObject({ each: true }), ValidateNested({ each: true }));

/** Without the spaces around it and the characters Postgres refuses. */
export const Tidy = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? cleanText(value).trim() : value,
  );
