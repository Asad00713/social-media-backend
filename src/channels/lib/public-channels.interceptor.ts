import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { map, type Observable } from 'rxjs';
import { publicChannels } from './public-channel';

/**
 * Runs every response of the controller it decorates through the public
 * channel serializer (see public-channel.ts). Put on a controller, not on a
 * route: every route of a controller that answers with channels - including
 * the ones added later - is covered without anyone remembering to.
 */
@Injectable()
export class PublicChannelsInterceptor implements NestInterceptor {
  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    return next.handle().pipe(map((body: unknown) => publicChannels(body)));
  }
}
