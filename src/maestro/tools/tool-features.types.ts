import type { ToolContext } from '../maestro.types';
import type { ToolFeature } from './tool-policy';

/**
 * Checks the plan / launch gates a tool declares in its policy (`features`),
 * the same way the REST route doing the same thing checks them.
 *
 * Only the interface lives here; the implementation is injected into
 * `gateTools` so the gate stays free of billing and launch-flag imports.
 */
export interface ToolFeatureChecker {
  /** null = allowed; otherwise the refusal text the model should relay. */
  check(features: ToolFeature[], ctx: ToolContext): Promise<string | null>;
}
