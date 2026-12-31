import { buildDiscordMessage, buildEmail, buildSlackMessage, findReplyTo, type SubmissionView } from './format';
import { errorMessage, log } from '../shared/log';
import { reserveEmailSlot, updateNotifyStatus } from '../data/supabase';
import type { Env, FormConfig, SubmissionRow } from '../shared/types';

const RESEND_URL = 'https://api.resend.com/emails';
const ATTEMPT_TIMEOUT_MS = 8000;
const RETRY_DELAY_MS = 300;

/** Webhook targets are limited to the real Slack and Discord hosts. */
const SLACK_HOSTS: ReadonlySet<string> = new Set(['hooks.slack.com']);
const DISCORD_HOSTS: ReadonlySet<string> = new Set(['discord.com', 'ptb.discord.com', 'canary.discord.com', 'discordapp.com']);

export function isAllowedWebhook(raw: string, hosts: ReadonlySet<string>): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && hosts.has(url.hostname) && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/** Resend rejects any request without a User-Agent (403, error code 1010), and Workers' fetch() does not add one. */
const USER_AGENT = 'auklet-worker/1.0 (+https://auklet.dev)';

/** One retry on a network error, 429 or 5xx. Each attempt gets its own timeout. */
async function postWithRetry(url: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('user-agent')) headers.set('user-agent', USER_AGENT);

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    try {
      const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
      if (res.status !== 429 && res.status < 500) return res;
      lastError = new Error(`HTTP ${res.status}`);
      if (attempt === 1) return res;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function assertOk(res: Response, label: string): Promise<void> {
  if (res.ok) return;
  const detail = (await res.text().catch(() => '')).slice(0, 300);
  throw new Error(`${label} failed: HTTP ${res.status} ${detail}`);
}

async function sendEmail(env: Env, form: FormConfig, view: SubmissionView): Promise<void> {
  const { subject, html, text } = buildEmail(form, view);
  const replyTo = findReplyTo(view.payload);
  const res = await postWithRetry(RESEND_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
      // Makes the retry above safe: Resend de-duplicates on this key.
      'idempotency-key': `auklet-${view.id}`,
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [form.target_email],
      subject,
      html,
      text,
      ...(replyTo !== null ? { reply_to: replyTo } : {}),
    }),
  });
  await assertOk(res, 'resend email');
}

async function sendWebhook(url: string, payload: Record<string, unknown>, label: string): Promise<void> {
  const res = await postWithRetry(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  await assertOk(res, label);
}

const DEFAULT_GLOBAL_EMAIL_CAP = 90; // Resend's free plan allows 100 a day; leave headroom
const DEFAULT_FORM_EMAIL_CAP = 25;

function capFrom(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Sends the email, Slack and Discord alerts after the visitor already has a response. */
export async function notify(env: Env, form: FormConfig, row: SubmissionRow, origin: string | null, requestId: string): Promise<void> {
  const view: SubmissionView = { id: row.id, payload: row.payload, createdAt: new Date().toISOString(), origin };
  const context = { formId: form.id, submissionId: row.id, requestId };

  const budget = await reserveEmailSlot(
    env,
    form.id,
    capFrom(env.EMAIL_DAILY_FORM_CAP, DEFAULT_FORM_EMAIL_CAP),
    capFrom(env.EMAIL_DAILY_GLOBAL_CAP, DEFAULT_GLOBAL_EMAIL_CAP),
  );
  if (budget !== 'ok') log('warn', 'daily email budget used up, email skipped', { ...context, scope: budget });

  const run = async (task: string, send: () => Promise<void>): Promise<boolean> => {
    try {
      await send();
      return true;
    } catch (err) {
      log('error', 'notification failed', { ...context, task, error: errorMessage(err) });
      return false;
    }
  };
  const webhook = (task: string, url: string | null, hosts: ReadonlySet<string>, build: typeof buildSlackMessage) => {
    if (url === null) return;
    if (!isAllowedWebhook(url, hosts)) {
      log('warn', 'webhook url rejected: host not allowed', { ...context, task });
      return;
    }
    return run(task, () => sendWebhook(url, build(form, view), `${task} webhook`));
  };

  const [emailSent] = await Promise.all([
    budget === 'ok' ? run('email', () => sendEmail(env, form, view)) : false,
    webhook('slack', form.slack_webhook_url, SLACK_HOSTS, buildSlackMessage),
    webhook('discord', form.discord_webhook_url, DISCORD_HOSTS, buildDiscordMessage),
  ]);

  const status = budget !== 'ok' ? 'skipped_cap' : emailSent ? 'sent' : 'failed';
  await updateNotifyStatus(env, row.id, status).catch((err: unknown) => {
    log('error', 'could not record notify status', { ...context, error: errorMessage(err) });
  });
}
