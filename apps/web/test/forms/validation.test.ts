import { describe, expect, it } from 'vitest';
import { parseFormInput } from '@/lib/forms/validation';

function fd(entries: Array<[string, string]>): FormData {
  const data = new FormData();
  for (const [k, v] of entries) data.append(k, v);
  return data;
}

const VALID: Array<[string, string]> = [
  ['name', '  Contact form '],
  ['target_email', 'Owner@Example.com'],
];

describe('parseFormInput', () => {
  it('accepts a minimal valid form and normalizes it', () => {
    const r = parseFormInput(fd(VALID));
    expect(r).toEqual({
      ok: true,
      value: {
        name: 'Contact form',
        target_email: 'owner@example.com',
        allowed_domains: [],
        redirect_url: null,
        slack_webhook_url: null,
        discord_webhook_url: null,
        enable_turnstile: false,
        turnstile_secret_key: null,
      },
    });
  });

  it('accepts genuine Slack and Discord webhooks', () => {
    const r = parseFormInput(
      fd([
        ...VALID,
        ['slack_webhook_url', 'https://hooks.slack.com/services/T000/B000/xxxx'],
        ['discord_webhook_url', 'https://discord.com/api/webhooks/123/abc'],
      ]),
    );
    expect(r.ok).toBe(true);
  });

  it('requires a secret when Turnstile is on, and drops it when off', () => {
    expect(parseFormInput(fd([...VALID, ['enable_turnstile', 'on']])).ok).toBe(false);
    const on = parseFormInput(fd([...VALID, ['enable_turnstile', 'on'], ['turnstile_secret_key', ' 0x4AAA ']]));
    expect(on.ok && on.value.turnstile_secret_key).toBe('0x4AAA');
    const off = parseFormInput(fd([...VALID, ['turnstile_secret_key', '0x4AAA']]));
    expect(off.ok && off.value.turnstile_secret_key).toBeNull();
  });
});
