import { beforeEach, describe, expect, it, vi } from 'vitest';
import { baseForm, callsTo, FORM_ID, insertedRow, inserts, installHarness, jsonPost, makeEnv, send, statusPatches, upstream } from './helpers';

installHarness();

describe('notification email budget', () => {
  it.each(['form_cap', 'global_cap'] as const)('%s: still stores the submission and relays to Slack, but sends no email', async (verdict) => {
    upstream.emailBudget = verdict;
    const res = await send(jsonPost({ name: 'Ada' }));
    expect(res.status).toBe(200);
    expect(callsTo('api.resend.com')).toHaveLength(0);
    expect(callsTo('hooks.slack.com')).toHaveLength(1);
    expect(statusPatches()).toEqual([{ notify_status: 'skipped_cap' }]);
  });

  it('records "failed" when Resend rejects the email', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.resend.com/')) return new Response('nope', { status: 422 });
      return original(input, init);
    });
    await send(jsonPost({ name: 'Ada' }));
    expect(statusPatches()).toEqual([{ notify_status: 'failed' }]);
  });
});

describe('spam heuristic', () => {
  const links = (n: number) => Array.from({ length: n }, (_, i) => `https://spam${i}.example/x`).join(' ');

  it('stores link-stuffed submissions as spam without emailing, relaying or spending email budget', async () => {
    const res = await send(jsonPost({ name: 'Bot', message: links(4) }));
    expect(res.status).toBe(200);
    const row = insertedRow();
    expect(row['is_spam']).toBe(true);
    expect(row['notify_status']).toBe('skipped_spam');
    expect(callsTo('api.resend.com')).toHaveLength(0);
    expect(callsTo('hooks.slack.com')).toHaveLength(0);
    expect(callsTo('consume_email_slot')).toHaveLength(0);
  });
});

describe('rate limiting', () => {
  const limiter = (success: boolean) => {
    const keys: string[] = [];
    return { keys, binding: { limit: async ({ key }: { key: string }) => (keys.push(key), { success }) } as unknown as RateLimit };
  };

  it('answers 429 before any cache or database access when the limiter says no', async () => {
    const rl = limiter(false);
    const res = await send(jsonPost({ name: 'Ada' }, { 'cf-connecting-ip': '198.51.100.9' }), { ...makeEnv(), RATE_LIMITER: rl.binding });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(((await res.json()) as { type: string }).type).toBe('https://auklet.dev/problems/rate-limited');
    expect(upstream.calls).toHaveLength(0);
    expect(rl.keys).toEqual([`198.51.100.9:${FORM_ID}`]);
  });
});

describe('submission size', () => {
  it('rejects more than 64 KiB of fields with 413 and consumes no quota', async () => {
    const res = await send(jsonPost({ message: 'x'.repeat(70_000) }));
    expect(res.status).toBe(413);
    expect(((await res.json()) as { type: string }).type).toBe('https://auklet.dev/problems/submission-too-large');
    expect(callsTo('consume_submission_quota')).toHaveLength(0);
    expect(inserts()).toHaveLength(0);
  });
});

describe('encrypted Turnstile secrets', () => {
  const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
  const ENCRYPTED = 'enc:v1:oKGio6Slpqeoqaqr1mBIbASKQ/4jJKqncgiurQTFNXW/xCcP7mtSlFdfeKO3KzHp8cvTlF24Rg==';
  const verifyBody = () => callsTo('challenges.cloudflare.com')[0]?.body ?? '';

  beforeEach(() => {
    upstream.form = { ...baseForm, enable_turnstile: true, turnstile_secret_key: ENCRYPTED };
  });

  it('decrypts the stored key just before calling Cloudflare', async () => {
    const res = await send(jsonPost({ name: 'Ada', 'cf-turnstile-response': 'tok' }), { ...makeEnv(), TURNSTILE_ENC_KEY: KEY });
    expect(res.status).toBe(200);
    expect(new URLSearchParams(verifyBody()).get('secret')).toBe('0x4AAAAAAA-turnstile-secret');
  });

  it('fails closed with 503 and never calls Cloudflare if the key is missing or wrong', async () => {
    const missing = await send(jsonPost({ name: 'Ada', 'cf-turnstile-response': 'tok' }));
    expect(missing.status).toBe(503);
    const wrong = await send(jsonPost({ name: 'Ada', 'cf-turnstile-response': 'tok' }), {
      ...makeEnv(),
      TURNSTILE_ENC_KEY: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=',
    });
    expect(wrong.status).toBe(503);
    expect(callsTo('challenges.cloudflare.com')).toHaveLength(0);
  });
});
