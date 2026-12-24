import type { ToolFeature } from './tool-policy';
import type { ToolContext } from '../maestro.types';
export interface ToolFeatureChecker {
  /** null = allowed; otherwise the refusal text the model should relay. */
  check(features: ToolFeature[], ctx: ToolContext): Promise<string | null>;
}
