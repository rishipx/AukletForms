import { errorMessage, log } from './shared/log';
import { purgeOldData } from './data/supabase';
import type { Env } from './shared/types';

/** Runs once a day from the cron trigger in wrangler.toml. */
export async function runMaintenance(env: Env): Promise<void> {
  try {
    const result = await purgeOldData(env);
    log('info', 'maintenance finished', { result });
  } catch (err) {
    log('error', 'maintenance failed', { error: errorMessage(err) });
    throw err;
  }
}
