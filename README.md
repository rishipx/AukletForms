# Auklet Forms

A backend for website forms. Point an HTML form or a `fetch()` call at your endpoint, and each submission is saved, shown in a dashboard and sent to email, Slack and Discord.

**Live demo:** <https://auklet-web.aukletform.workers.dev> (billing is in test mode, so no real money moves)

<p align="center">
  <img src="./docs/screenshots/06-submissions.png" alt="Submissions dashboard" width="100%">
  <img src="./docs/screenshots/05-forms-list.png" alt="Forms list" width="49%">
  <img src="./docs/screenshots/07-billing.png" alt="Plans and usage" width="49%">
</p>

<details>
<summary>Sign-in and form creation</summary>

<p align="center">
  <img src="./docs/screenshots/01-login.png" alt="Sign-in page" width="49%">
  <img src="./docs/screenshots/02-check-your-inbox.png" alt="Check your inbox" width="49%">
  <img src="./docs/screenshots/03-empty-dashboard.png" alt="Empty dashboard" width="49%">
  <img src="./docs/screenshots/04-create-form.png" alt="New form dialog" width="49%">
</p>
</details>

## How it works

```mermaid
flowchart LR
    V[Your website] --> W[Worker]
    W --> DB[(Supabase)]
    W --> N[Email, Slack, Discord]
    D[Dashboard] <--> DB
    P[Dodo Payments] --> D
```

1. The Worker checks the request: size, allowed domain, honeypot and optional Turnstile.
2. It uses one slot of the owner's monthly quota and saves the submission.
3. The visitor gets a response, and alerts are sent in the background.
4. The owner reads submissions in the dashboard and can export them as CSV.

## Design decisions

- **Quotas** are checked and counted in one SQL statement, so simultaneous requests can't pass the limit.
- **Users can't upgrade themselves.** Row Level Security limits them to their own rows, and a trigger blocks edits to plan and quota columns.
- **Billing webhooks** are applied once each, and an older event can't overwrite a newer one.
- **Turnstile secret keys** are stored encrypted with AES-256-GCM.

Built with TypeScript, Cloudflare Workers, Next.js, Supabase (PostgreSQL), Resend and Dodo Payments.

## Code

```text
apps/worker/   receives submissions and sends alerts
apps/web/      dashboard and billing
supabase/      tables, security rules, SQL functions and their tests
scripts/       end-to-end smoke test
```

## Run the tests

```bash
npm run install:all
npm test
npx supabase start && npx supabase test db   # database tests, needs Docker
```

To run or deploy it yourself, see the [setup guide](./docs/setup.md).

## Limitations

- Spam filtering is basic: a honeypot field, a link count and optional Turnstile.
- Slack and Discord webhook URLs are stored unencrypted.
- A failed alert is retried once, then only logged.

[GPL-3.0 License](./LICENSE)
