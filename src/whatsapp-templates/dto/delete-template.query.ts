import { IsIn, IsOptional } from 'class-validator';

/**
 * `DELETE /:id?scope=` (spec 5.6.4). BE-1 deletes one language only; BE-2
 * widens `scope` to `'all'` (the whole group) with its Meta error mapping.
 * Until then `scope=all` is 422, never silently a one-row delete.
 */
export class DeleteTemplateQuery {
  @IsOptional()
  @IsIn(['language'])
  scope?: 'language';
}
