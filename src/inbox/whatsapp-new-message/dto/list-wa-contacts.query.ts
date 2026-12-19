import { IsOptional, IsString, MaxLength } from 'class-validator';

export class ListWaContactsQuery {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  q?: string;
}
