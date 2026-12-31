import { describe, expect, it, vi } from 'vitest';
import { baseForm, callsTo, ENDPOINT, FORM_ID, inserts, installHarness, jsonPost, kv, send, upstream, USER_ID } from './helpers';

installHarness();

describe('successful submissions', () => {
  it('returns {success,id} immediately and does the work in the background', async () => {
    const res = await send(
      jsonPost({ name: 'Ada', email: 'ada@example.com', message: 'Hello' }, { 'cf-connecting-ip': '203.0.113.7', 'user-agent': 'vitest' }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://example.com');
    const body = (await res.json()) as { success: boolean; id: string };
    expect(body.success).toBe(true);
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);

    // Stored with the SAME id that was returned to the client.
    const insert = callsTo('/rest/v1/submissions')[0];
    expect(insert).toBeDefined();
    const row = JSON.parse(insert?.body ?? '{}') as Record<string, unknown>;
    expect(row['id']).toBe(body.id);
    expect(row['form_id']).toBe(FORM_ID);
    expect(row['payload']).toEqual({ name: 'Ada', email: 'ada@example.com', message: 'Hello' });
    expect(row['submitter_ip']).toBe('203.0.113.7');
    expect(row['user_agent']).toBe('vitest');

    const quota = callsTo('consume_submission_quota')[0];
    expect(JSON.parse(quota?.body ?? '{}')).toEqual({ p_user_id: USER_ID });

    const email = JSON.parse(callsTo('api.resend.com')[0]?.body ?? '{}') as Record<string, unknown>;
    expect(email['to']).toEqual(['owner@example.com']);
    expect(email['reply_to']).toBe('ada@example.com');
    expect(email['from']).toBe('Auklet <forms@notify.auklet.dev>');
    expect(callsTo('hooks.slack.com')).toHaveLength(1);
  });

  it('answers native form posts with a 302 to the form redirect_url', async () => {
    const res = await send(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://example.com', 'sec-fetch-mode': 'navigate', accept: 'text/html' },
        body: 'name=Ada&message=Hi',
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.com/thanks');
    expect(inserts()).toHaveLength(1);
  });

  it('answers 503 and alerts nobody if the submission cannot be saved', async () => {
    const normal = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/rest/v1/submissions') ? new Response('boom', { status: 500 }) : normal(input, init),
    );
    const res = await send(jsonPost({ name: 'Ada' }));
    expect(res.status).toBe(503);
    expect(callsTo('api.resend.com')).toHaveLength(0);
  });
});

describe('spam filtering', () => {
  it('silently succeeds on a tripped honeypot without storing, emailing or using quota', async () => {
    const res = await send(jsonPost({ name: 'Bot', _gotcha: 'http://spam.example' }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
    expect(callsTo('/rest/v1/submissions')).toHaveLength(0);
    expect(callsTo('consume_submission_quota')).toHaveLength(0);
    expect(callsTo('api.resend.com')).toHaveLength(0);
  });

  it('requires and verifies Turnstile when enabled, and strips the token from the stored payload', async () => {
    upstream.form = { ...baseForm, enable_turnstile: true, turnstile_secret_key: 'secret-123' };

    const missing = await send(jsonPost({ name: 'Ada' }));
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { type: string }).type).toBe('https://auklet.dev/problems/turnstile-required');

    upstream.turnstileSuccess = false;
    const rejected = await send(jsonPost({ name: 'Ada', 'cf-turnstile-response': 'bad' }));
    expect(rejected.status).toBe(403);
    expect(callsTo('consume_submission_quota')).toHaveLength(0);

    upstream.turnstileSuccess = true;
    upstream.calls.length = 0;
    const ok = await send(jsonPost({ name: 'Ada', 'cf-turnstile-response': 'good' }, { 'cf-connecting-ip': '203.0.113.9' }));
    expect(ok.status).toBe(200);
    const verify = callsTo('challenges.cloudflare.com')[0];
    expect(verify?.body).toContain('secret=secret-123');
    expect(verify?.body).toContain('response=good');
    expect(verify?.body).toContain('remoteip=203.0.113.9');
    const row = JSON.parse(callsTo('/rest/v1/submissions')[0]?.body ?? '{}') as { payload: Record<string, unknown> };
    expect(row.payload).toEqual({ name: 'Ada' });
  });

  it('fails closed with 503 when Turnstile cannot be reached', async () => {
    upstream.form = { ...baseForm, enable_turnstile: true, turnstile_secret_key: 'secret-123' };
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://challenges.cloudflare.com/')) throw new Error('network down');
      return original(input, init);
    });
    const res = await send(jsonPost({ name: 'Ada', 'cf-turnstile-response': 'tok' }));
    expect(res.status).toBe(503);
  });
});

describe('quota', () => {
  it('rejects with 429 problem+json when the quota is exhausted and stores nothing', async () => {
    upstream.quotaOk = false;
    const res = await send(jsonPost({ name: 'Ada' }));
    expect(res.status).toBe(429);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(res.headers.get('access-control-allow-origin')).toBe('https://example.com');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['type']).toBe('https://auklet.dev/problems/quota-exceeded');
    expect(body['status']).toBe(429);
    expect(callsTo('/rest/v1/submissions')).toHaveLength(0);
    expect(callsTo('api.resend.com')).toHaveLength(0);
  });
});

describe('CORS and routing', () => {
  it('answers allowed preflights with 204 and CORS headers', async () => {
    const res = await send(
      new Request(ENDPOINT, {
        method: 'OPTIONS',
        headers: { origin: 'https://example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
      }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://example.com');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')).toBe('content-type');
  });

  it('rejects disallowed origins with 403 on preflight and on POST, without CORS headers', async () => {
    const pre = await send(new Request(ENDPOINT, { method: 'OPTIONS', headers: { origin: 'https://evil.io' } }));
    expect(pre.status).toBe(403);
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();

    const post = await send(jsonPost({ name: 'Ada' }, { origin: 'https://evil.io' }));
    expect(post.status).toBe(403);
    expect(callsTo('consume_submission_quota')).toHaveLength(0);
  });
});

describe('form config cache', () => {
  it('reads Supabase once and serves later requests from KV', async () => {
    await send(jsonPost({ name: 'one' }));
    await send(jsonPost({ name: 'two' }));
    await send(jsonPost({ name: 'three' }));
    expect(callsTo('/rest/v1/forms')).toHaveLength(1);
    expect(kv.has(`form:${FORM_ID}`)).toBe(true);
  });
});
