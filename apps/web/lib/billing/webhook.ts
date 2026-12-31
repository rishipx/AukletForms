import { Webhook } from 'standardwebhooks';

/** Verifies a Dodo Payments webhook (Standard Webhooks spec): HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{raw body}`, with a 5 minute timestamp tolerance. */
export function verifyWebhook(rawBody: string, headers: Headers, secret: string): unknown {
  const id = headers.get('webhook-id');
  const timestamp = headers.get('webhook-timestamp');
  const signature = headers.get('webhook-signature');
  if (!id || !timestamp || !signature) throw new Error('missing webhook headers');
  const wh = new Webhook(secret);
  return wh.verify(rawBody, { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature });
}
