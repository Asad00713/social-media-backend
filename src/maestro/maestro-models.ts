/**
 * The models a user may pick for Maestro (the panel's model menu). The
 * choice lives in the browser (localStorage) and is sent with each message;
 * the service ignores any model not on this list.
 */
export const MAESTRO_MODELS = [
  'claude-haiku-4-5',
  'claude-sonnet-4-6',
] as const;
export type MaestroModel = (typeof MAESTRO_MODELS)[number];
