import { log, errorMessage } from '../shared/log';
import { fetchForm, isFormConfig } from './supabase';
import type { Env, FormConfig } from '../shared/types';
import { isRecord } from '../shared/types';

/** Form settings are read on every request, so they are cached in Workers KV for a minute. "Not found" is cached too, so random ids cannot hammer the database. */

type CachedForm = { found: true; form: FormConfig } | { found: false };

const DEFAULT_TTL_SECONDS = 60;
const MIN_TTL_SECONDS = 60; // Workers KV rejects a smaller expirationTtl

export function cacheKey(formId: string): string {
  return `form:${formId}`;
}

function ttlSeconds(env: Env): number {
  const parsed = Number.parseInt(env.FORM_CACHE_TTL_SECONDS ?? '', 10);
  return Number.isFinite(parsed) ? Math.max(MIN_TTL_SECONDS, parsed) : DEFAULT_TTL_SECONDS;
}

function parseCached(value: unknown): CachedForm | null {
  if (!isRecord(value)) return null;
  if (value['found'] === false) return { found: false };
  if (value['found'] === true && isFormConfig(value['form'])) return { found: true, form: value['form'] };
  return null;
}

/** Cache first, Supabase on a miss. Returns null if the form does not exist. */
export async function loadFormConfig(env: Env, ctx: ExecutionContext, formId: string): Promise<FormConfig | null> {
  const key = cacheKey(formId);

  try {
    const cached = parseCached(await env.FORM_CACHE.get(key, 'json'));
    if (cached !== null) {
      return cached.found ? cached.form : null;
    }
  } catch (err) {
    // A KV outage must not take ingestion down; fall through to the database.
    log('warn', 'form cache read failed', { formId, error: errorMessage(err) });
  }

  const form = await fetchForm(env, formId);
  const entry: CachedForm = form === null ? { found: false } : { found: true, form };
  ctx.waitUntil(
    env.FORM_CACHE.put(key, JSON.stringify(entry), { expirationTtl: ttlSeconds(env) }).catch((err: unknown) => {
      log('warn', 'form cache write failed', { formId, error: errorMessage(err) });
    }),
  );
  return form;
}
