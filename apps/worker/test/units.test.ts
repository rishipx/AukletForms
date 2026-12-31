import { describe, expect, it } from 'vitest';
import { originMatches } from '../src/checks/cors';
import { isAllowedWebhook } from '../src/delivery/dispatch';
import { buildEmail } from '../src/delivery/format';
import { parseBody } from '../src/checks/parse';

import type { FormConfig } from '../src/shared/types';

const FORM: FormConfig = {
  id: '11111111-1111-4111-8111-111111111111',
  user_id: '22222222-2222-4222-8222-222222222222',
  name: 'Contact <script>',
  target_email: 'owner@example.com',
  allowed_domains: [],
  redirect_url: null,
  slack_webhook_url: null,
  discord_webhook_url: null,
  enable_turnstile: false,
  turnstile_secret_key: null,
};

describe('allowed domain matching', () => {
  it('matches exact hosts regardless of scheme and case', () => {
    expect(originMatches('https://Example.com', ['example.com'])).toBe(true);
    expect(originMatches('http://example.com', ['example.com'])).toBe(true);
  });

  it('does not treat subdomains or look-alikes as matches', () => {
    expect(originMatches('https://evil-example.com', ['example.com'])).toBe(false);
    expect(originMatches('https://example.com.evil.io', ['example.com'])).toBe(false);
    expect(originMatches('https://app.example.com', ['example.com'])).toBe(false);
  });
});

describe('body parsing', () => {
  const post = (body: BodyInit, contentType?: string) =>
    new Request('https://api.test/v1/f/x', { method: 'POST', body, headers: contentType ? { 'content-type': contentType } : {} });

  it('parses multipart bodies and records file metadata without contents', async () => {
    const fd = new FormData();
    fd.append('name', 'Ada');
    fd.append('upload', new File(['hello'], 'cv.txt', { type: 'text/plain' }));
    const p = await parseBody(post(fd), 4096);
    expect(p['name']).toBe('Ada');
    expect(p['upload']).toEqual({ filename: 'cv.txt', size: 5, contentType: 'text/plain', stored: false });
  });
});

describe('message formatting', () => {
  it('HTML-escapes submitter content and the form name in emails', () => {
    const { html, subject } = buildEmail(FORM, {
      id: 'sub-1',
      payload: { message: '<img src=x onerror=alert(1)>' },
      createdAt: '2026-10-23T00:00:00.000Z',
      origin: 'https://example.com',
    });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<script>');
    expect(subject).toBe('New submission: Contact <script>');
  });

  it('only allows genuine Slack and Discord webhook hosts', () => {
    const slack = new Set(['hooks.slack.com']);
    expect(isAllowedWebhook('https://hooks.slack.com/services/T/B/x', slack)).toBe(true);
    expect(isAllowedWebhook('http://hooks.slack.com/services/T/B/x', slack)).toBe(false);
    expect(isAllowedWebhook('https://hooks.slack.com.evil.io/x', slack)).toBe(false);
    expect(isAllowedWebhook('https://user:pw@hooks.slack.com/x', slack)).toBe(false);
    expect(isAllowedWebhook('https://169.254.169.254/latest', slack)).toBe(false);
  });
});
