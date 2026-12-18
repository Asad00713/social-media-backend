import { PayloadTooLargeException } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { jsonShape, MAX_JSON_DEPTH, MAX_JSON_NODES } from './bounded-json';

/** The shape ceilings one route is held to. */
export interface JsonBounds {
  maxDepth: number;
  maxNodes: number;
}

/** What every route gets unless it is named in the overrides. */
export const DEFAULT_JSON_BOUNDS: JsonBounds = {
  maxDepth: MAX_JSON_DEPTH,
  maxNodes: MAX_JSON_NODES,
};

/**
 * The bounds for a request path: an override when the path is a named route
 * or below it (the same prefix rule as `app.use(route, ...)`, so it covers
 * exactly the requests that route's own parser read), else the defaults.
 */
export function jsonBoundsFor(
  path: string,
  routeBounds: Readonly<Record<string, JsonBounds>> = {},
): JsonBounds {
  for (const [route, bounds] of Object.entries(routeBounds)) {
    if (path === route || path.startsWith(`${route}/`)) return bounds;
  }
  return DEFAULT_JSON_BOUNDS;
}

/**
 * Refuses a parsed body that is nested too deeply or holds too many nodes,
 * BEFORE anything walks it recursively.
 *
 * This has to be middleware rather than a validator, which is not where it
 * was first put. `class-transformer`'s `plainToInstance` recurses over the
 * whole plain object to build the DTO, and the global `ValidationPipe` runs
 * it BEFORE any `@Validate` constraint gets a turn - so a
 * `@Validate(BoundedJsonConstraint)` on the field never fired. Measured: a
 * 5,000-deep `metadata` threw
 *
 *   RangeError: Maximum call stack size exceeded
 *     at TransformOperationExecutor.transform (class-transformer)
 *
 * with the field-level guard in place. The DTO guard is still worth keeping
 * for the shapes that do reach it, but the stack overflow can only be stopped
 * ahead of the transform.
 *
 * A body size limit does not cover this either: the deep payload above is a
 * few hundred kilobytes of text, comfortably inside the 256kb ceiling. V8's
 * `JSON.parse` is iterative, so the body parses without complaint and the
 * crash lands later, in our own stack.
 *
 * `jsonShape` is iterative for the same reason: a recursive depth check would
 * overflow on exactly the input it exists to reject.
 *
 * `routeBounds` gives a route ceilings of its own. The WhatsApp webhook needs
 * them: one history chunk legitimately holds thousands of messages, and a
 * message with `errors[].error_data` already sits at depth 14. Such a route
 * is still checked, only against its own bounds; every other route keeps the
 * defaults.
 */
export function bodyShapeMiddleware(
  routeBounds: Readonly<Record<string, JsonBounds>> = {},
) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const body: unknown = req.body;
    if (body === null || typeof body !== 'object') return next();

    const { maxDepth, maxNodes } = jsonBoundsFor(req.path ?? '', routeBounds);
    const { tooDeep, tooBig, depth, nodes } = jsonShape(
      body,
      maxDepth,
      maxNodes,
    );
    if (tooDeep) {
      throw new PayloadTooLargeException(
        `Request body is nested too deeply (depth ${depth}, max ${maxDepth})`,
      );
    }
    if (tooBig) {
      throw new PayloadTooLargeException(
        `Request body has too many entries (over ${nodes - 1}, max ${maxNodes})`,
      );
    }
    next();
  };
}
