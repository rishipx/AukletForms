# Setup

You need Node.js 22, and accounts on Supabase, Cloudflare and Resend. Billing also needs Dodo Payments.

```bash
npm run install:all
```

## 1. Database

Create a Supabase project, then:

```bash
npx supabase login
npx supabase link --project-ref <PROJECT_REF>
npx supabase db push
```

Under **Authentication > URL Configuration**, set the Site URL to `http://localhost:3000` and add `http://localhost:3000/auth/callback` as a redirect URL.

## 2. Worker

```bash
cd apps/worker
npx wrangler login
npx wrangler kv namespace create FORM_CACHE
```

In `wrangler.toml`, set `SUPABASE_URL`, `EMAIL_FROM` and the KV `id`. Then add the secrets and deploy:

```bash
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put TURNSTILE_ENC_KEY
npx wrangler deploy
```

Create the encryption key once and use the same value in the dashboard:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Until you verify a domain in Resend, email only reaches the address you signed up with.

## 3. Dashboard

In `apps/web`, copy `.env.example` to `.env.local` and fill it in. Then:

```bash
npm run dev
```

Sign in at <http://localhost:3000>, create a form and run the snippet from its **Integration** tab.

To deploy, set `NEXT_PUBLIC_SITE_URL` and `NEXT_PUBLIC_INGEST_URL` to the live addresses, run `npm run cf:deploy`, and add each server secret with `npx wrangler secret put <NAME>`. Add the live `/auth/callback` address in Supabase.

## 4. Billing (optional)

Keep Dodo in test mode.

1. Create two monthly subscription products and an API key.
2. Add a webhook pointing to `https://<dashboard>/api/webhooks/dodo`, subscribed to the `subscription.*` events.
3. Set all five `DODO_*` variables from `.env.example`.

On a plan change or cancellation, the account updates when Dodo sends the event.

## Smoke test without any accounts

In three terminals, from the repository root:

```bash
node scripts/mock-supabase.mjs
cd apps/worker && npx wrangler dev --var SUPABASE_URL:http://127.0.0.1:54399 --var SUPABASE_SERVICE_ROLE_KEY:sb_secret_local --var RESEND_API_KEY:re_fake
node scripts/smoke.mjs
```
