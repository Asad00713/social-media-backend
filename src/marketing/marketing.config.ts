import type { ConfigService } from '@nestjs/config';

/**
 * Marketing sync settings. `token` null = DISABLED mode: the crons and the
 * processor no-op, status reports `enabled: false`, and the user's toggle
 * still writes the database (so nothing is lost when the sync is turned on).
 *
 * TWO switches, both required: SENDER_API_TOKEN and MARKETING_SYNC_ENABLED=true.
 * The token alone is not enough on purpose: the local .env files hold the
 * production token, and a local `start:dev` must never push the (stale) local
 * database into the production marketing audience. Only production sets the
 * flag.
 */
export interface MarketingConfig {
  token: string | null;
}

export const MARKETING_CONFIG = 'MARKETING_CONFIG';

export function marketingConfigFrom(config: ConfigService): MarketingConfig {
  const flag = config.get<string>('MARKETING_SYNC_ENABLED');
  const enabled =
    typeof flag === 'string' && flag.trim().toLowerCase() === 'true';
  const raw = config.get<string>('SENDER_API_TOKEN');
  const token = typeof raw === 'string' ? raw.trim() : '';
  return { token: enabled && token !== '' ? token : null };
}
