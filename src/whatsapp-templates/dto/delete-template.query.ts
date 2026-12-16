import { IsIn, IsOptional } from 'class-validator';

/**
 * `DELETE /:id?scope=` (spec 5.6.4): `language` (the default) deletes this
 * language; `all` deletes every language of the template, drafts included.
 */
export class DeleteTemplateQuery {
  @IsOptional()
  @IsIn(['language', 'all'])
  scope?: 'language' | 'all';
}
