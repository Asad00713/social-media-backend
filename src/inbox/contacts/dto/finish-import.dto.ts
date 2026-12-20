// Hand-rolled on purpose (no package applies): the body that closes one of our
// own contact imports. An empty body is valid.

import { IsInt, IsOptional, Max, Min } from 'class-validator';

export class FinishImportDto {
  // Rows the browser dropped before sending; the server adds them to `invalid`.
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  clientInvalid?: number;
}
