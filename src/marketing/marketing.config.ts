import type { ConfigService } from '@nestjs/config';

/**
 * Marketing sync settings. `token` null = DISABLED mode: the crons and the
 * processor no-op, status reports `enabled: false`, and the user's toggle
 * still writes the database (so nothing is lost when the token arrives).
 */
export interface MarketingConfig {
  token: string | null;
}

export const MARKETING_CONFIG = 'MARKETING_CONFIG';

export function marketingConfigFrom(config: ConfigService): MarketingConfig {
  const raw = config.get<string>('SENDER_API_TOKEN');
  const token = typeof raw === 'string' ? raw.trim() : '';
  return { token: token === '' ? null : token };
}
