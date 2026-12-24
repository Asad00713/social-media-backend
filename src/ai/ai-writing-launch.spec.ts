/* eslint-disable @typescript-eslint/no-unsafe-argument -- Reflect metadata reads */
import 'reflect-metadata';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { REQUIRES_FEATURE } from '../billing/plan/requires-feature.decorator';
import { FEATURE_MIN_PLAN } from '../billing/plan/plan-features';
import { FirstWeekController } from '../first-week/first-week.controller';
import { MediaLibraryController } from '../media-library/media-library.controller';
import { MaestroController } from '../maestro/maestro.controller';
import {
  MAESTRO_COMING_SOON_CODE,
  MaestroLaunch,
  MaestroLaunchGuard,
} from '../maestro/maestro-launch';
import { AiController } from './ai.controller';
import { ComposerAssistController } from './composer-assist.controller';
import { AutocompleteController } from './autocomplete/autocomplete.controller';

/**
 * AI writing is live at launch; Maestro, the agent, is not (owner, 2026-12-12).
 *
 * The two are separate products that happen to share a model. The writers —
 * every route that turns a prompt into text for the person to edit — must
 * answer with `MAESTRO_ENABLED` unset, on every plan, metered only by
 * credits. The agent's routes stay behind `MaestroLaunchGuard` and its
 * `maestro:use` plan key.
 *
 * Pinned on the controllers' own metadata, so moving a writer under the agent's
 * gate (or the agent out from under it) fails here rather than in production.
 */

type Ctor = abstract new (...args: never[]) => unknown;

/** The controllers whose routes write text with AI. */
const WRITERS: Record<string, Ctor> = {
  AiController,
  ComposerAssistController,
  MediaLibraryController, // alt text
  FirstWeekController, // the Home "first week" drafts
  // Inline suggestions: the maestro surface checks MaestroLaunch itself, so
  // the composer and inbox surfaces never sit behind the agent's gate.
  AutocompleteController,
};

/**
 * The one writer-controller route under a plan feature, and why: auto-captions
 * pay a speech-to-text provider per call and belong to the paid video editor.
 * It is speech to text, not AI writing.
 */
const PLAN_GATED: Record<string, string> = {
  'AiController.transcribeAudio': 'media:video-edit',
};

function guardsOf(ctor: Ctor, handler?: object): unknown[] {
  return [
    ...((Reflect.getMetadata('__guards__', ctor) as unknown[]) ?? []),
    ...((handler
      ? (Reflect.getMetadata('__guards__', handler) as unknown[])
      : undefined) ?? []),
  ];
}

function routesOf(ctor: Ctor): Array<[string, object]> {
  const proto = (ctor as unknown as { prototype: Record<string, object> })
    .prototype;
  return Object.getOwnPropertyNames(proto)
    .filter(
      (n) =>
        n !== 'constructor' &&
        Reflect.getMetadata('path', proto[n]) !== undefined,
    )
    .map((n) => [n, proto[n]]);
}

describe('AI writing is live without Maestro', () => {
  describe.each(Object.entries(WRITERS))('%s', (name, ctor) => {
    it('has routes to check', () => {
      expect(routesOf(ctor).length).toBeGreaterThan(0);
    });

    it('no route is behind the Maestro launch gate', () => {
      for (const [, handler] of routesOf(ctor)) {
        expect(guardsOf(ctor, handler)).not.toContain(MaestroLaunchGuard);
      }
    });

    it("no route needs the agent's plan key (maestro:use)", () => {
      expect(Reflect.getMetadata(REQUIRES_FEATURE, ctor)).toBeUndefined();
      for (const [route, handler] of routesOf(ctor)) {
        const feature = Reflect.getMetadata(REQUIRES_FEATURE, handler) as
          | string
          | undefined;
        expect(feature).not.toBe('maestro:use');
        // Every other plan gate is listed, with its reason, above.
        expect(feature).toBe(PLAN_GATED[`${name}.${route}`]);
      }
    });
  });

  it('every listed plan gate is real (no stale exemption)', () => {
    for (const key of Object.keys(PLAN_GATED)) {
      const [name, route] = key.split('.');
      const ctor = WRITERS[name];
      const handler = routesOf(ctor).find(([r]) => r === route)?.[1];
      expect(handler).toBeDefined();
      expect(Reflect.getMetadata(REQUIRES_FEATURE, handler as object)).toBe(
        PLAN_GATED[key],
      );
    }
  });
});

describe('Maestro, the agent, stays "coming soon"', () => {
  it('the whole MaestroController sits behind MaestroLaunchGuard', () => {
    expect(guardsOf(MaestroController)).toContain(MaestroLaunchGuard);
  });

  it.each([[undefined], [''], ['1'], ['TRUE'], ['yes']])(
    'MAESTRO_ENABLED=%p refuses with 403 MAESTRO_COMING_SOON',
    (value) => {
      const config = { get: () => value } as unknown as ConfigService;
      const guard = new MaestroLaunchGuard(new MaestroLaunch(config));
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({ user: { email: 'someone@example.test' } }),
        }),
      } as unknown as ExecutionContext;
      let thrown: unknown;
      try {
        guard.canActivate(ctx);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ForbiddenException);
      expect(
        ((thrown as ForbiddenException).getResponse() as { code: string }).code,
      ).toBe(MAESTRO_COMING_SOON_CODE);
    },
  );

  it('the agent keeps its Pro plan key', () => {
    expect(FEATURE_MIN_PLAN['maestro:use']).toBe('PRO');
  });
});
