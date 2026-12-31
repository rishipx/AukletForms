import { Webhook } from 'standardwebhooks';
import { beforeEach, describe, expect, it } from 'vitest';
import { processDodoEvent, type BillingDeps, type BillingStore, type DodoEvent, type ProfilePatch, type ProfileRef } from '@/lib/billing/handlers';
import { planForProduct } from '@/lib/billing/plans';
import { verifyWebhook } from '@/lib/billing/webhook';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-10-23T12:00:00.000Z');
const PRODUCTS = { pro: 'pdt_pro', agency: 'pdt_agency' };
const NEXT_BILLING = '2026-11-23T12:00:00.000Z';

interface FakeProfile extends ProfileRef {
  email: string;
  monthly_submission_limit: number;
  current_cycle_usage: number;
  cycle_resets_at: string;
}

function makeStore(profiles: FakeProfile[]) {
  const claimed = new Set<string>();
  const updates: Array<{ id: string; patch: ProfilePatch }> = [];
  const store: BillingStore = {
    async claimEvent(id) {
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    async releaseEvent(id) {
      claimed.delete(id);
    },
    async findProfileById(id) {
      return profiles.find((p) => p.id === id) ?? null;
    },
    async findProfileByCustomerId(customerId) {
      return profiles.find((p) => p.billing_customer_id === customerId) ?? null;
    },
    async findProfileByEmail(email) {
      const hits = profiles.filter((p) => p.email.toLowerCase() === email.toLowerCase());
      return hits.length === 1 ? (hits[0] ?? null) : null;
    },
    async updateProfile(id, patch) {
      const profile = profiles.find((p) => p.id === id);
      if (!profile) throw new Error('missing profile');
      const current = profile.billing_updated_at;
      if (current && patch.billing_updated_at && Date.parse(patch.billing_updated_at) < Date.parse(current)) return false;
      Object.assign(profile, patch);
      updates.push({ id, patch });
      return true;
    },
  };
  return { store, claimed, updates };
}

const freeProfile = (over: Partial<FakeProfile> = {}): FakeProfile => ({
  id: USER_A,
  email: 'a@example.com',
  plan_tier: 'free',
  billing_customer_id: null,
  billing_subscription_id: null,
  billing_updated_at: null,
  monthly_submission_limit: 250,
  current_cycle_usage: 200,
  cycle_resets_at: '2026-11-01T00:00:00.000Z',
  ...over,
});

const proProfile = (over: Partial<FakeProfile> = {}): FakeProfile =>
  freeProfile({
    plan_tier: 'pro',
    monthly_submission_limit: 3000,
    billing_customer_id: 'cus_1',
    billing_subscription_id: 'sub_1',
    billing_updated_at: '2026-10-20T00:00:00.000Z',
    current_cycle_usage: 1234,
    ...over,
  });

interface SubOpts {
  subscription_id?: string;
  status?: string;
  product_id?: string;
  customer_id?: string;
  email?: string;
  user_id?: string | null;
  next_billing_date?: string;
  timestamp?: string;
}

/** Builds a webhook event shaped like Dodo's subscription payloads (`data` is the subscription object). */
function event(type: string, o: SubOpts = {}): DodoEvent {
  return {
    type,
    timestamp: o.timestamp ?? '2026-10-23T11:59:00.000Z',
    data: {
      subscription_id: o.subscription_id ?? 'sub_1',
      status: o.status ?? 'active',
      product_id: o.product_id ?? 'pdt_pro',
      customer: { customer_id: o.customer_id ?? 'cus_1', email: o.email ?? 'a@example.com', name: 'A' },
      metadata: o.user_id === null ? {} : { user_id: o.user_id ?? USER_A, plan: 'pro' },
      next_billing_date: o.next_billing_date ?? NEXT_BILLING,
    },
  };
}

let profiles: FakeProfile[];
let ctx: ReturnType<typeof makeStore>;
let deps: BillingDeps;
let seq: number;
const send = (e: DodoEvent, id?: string) => processDodoEvent(id ?? `msg_${++seq}`, e, deps);

beforeEach(() => {
  profiles = [freeProfile()];
  ctx = makeStore(profiles);
  seq = 0;
  deps = { store: ctx.store, planForProduct: (id) => planForProduct(id, PRODUCTS), now: () => NOW };
});

const me = () => profiles[0] as FakeProfile;

// ------------------------------------------------------------------ signature verification

describe('verifyWebhook', () => {
  const secret = `whsec_${Buffer.from('a-test-signing-key-32-bytes-long!!').toString('base64')}`;
  const body = JSON.stringify({ type: 'subscription.active', data: { subscription_id: 'sub_1' } });
  const sign = (payload: string, id = 'msg_1', at = new Date()) => {
    const wh = new Webhook(secret);
    return new Headers({
      'webhook-id': id,
      'webhook-timestamp': String(Math.floor(at.getTime() / 1000)),
      'webhook-signature': wh.sign(id, at, payload),
    });
  };

  it('accepts a correctly signed payload and returns the parsed JSON', () => {
    expect(verifyWebhook(body, sign(body), secret)).toEqual(JSON.parse(body));
  });

  it('rejects a tampered body', () => {
    expect(() => verifyWebhook(body.replace('sub_1', 'sub_2'), sign(body), secret)).toThrow();
  });

  it('rejects a timestamp outside the 5 minute tolerance (replay protection)', () => {
    const old = new Date(Date.now() - 10 * 60 * 1000);
    expect(() => verifyWebhook(body, sign(body, 'msg_1', old), secret)).toThrow();
  });
});

// ------------------------------------------------------------------ subscription.active

describe('subscription.active', () => {
  it('links the customer, applies the plan and starts a fresh quota window', async () => {
    expect(await send(event('subscription.active'))).toBe('processed');
    expect(me()).toMatchObject({
      plan_tier: 'pro',
      monthly_submission_limit: 3000,
      billing_customer_id: 'cus_1',
      billing_subscription_id: 'sub_1',
      current_cycle_usage: 0,
      cycle_resets_at: NEXT_BILLING,
      billing_updated_at: '2026-10-23T11:59:00.000Z',
    });
  });

  it('throws and releases the claim when the user cannot be found, so the retry can succeed', async () => {
    await expect(send(event('subscription.active', { user_id: USER_B, customer_id: 'cus_x', email: 'nobody@example.com' }), 'msg_x')).rejects.toThrow(
      /no matching user/,
    );
    expect(ctx.claimed.has('msg_x')).toBe(false);
    expect(await send(event('subscription.active'), 'msg_x')).toBe('processed');
  });
});

// ------------------------------------------------------------------ idempotency and ordering

describe('idempotency and ordering', () => {
  it('acknowledges a redelivered webhook without applying it twice', async () => {
    expect(await send(event('subscription.active'), 'msg_dup')).toBe('processed');
    const writes = ctx.updates.length;
    me().current_cycle_usage = 77; // usage accrued after the first delivery
    expect(await send(event('subscription.active'), 'msg_dup')).toBe('duplicate');
    expect(ctx.updates.length).toBe(writes);
    expect(me().current_cycle_usage).toBe(77);
  });

  it('ignores an event older than one already applied (a late "active" cannot undo a cancellation)', async () => {
    profiles[0] = proProfile({ billing_updated_at: '2026-10-20T00:00:00.000Z' });
    ctx = makeStore(profiles);
    deps = { ...deps, store: ctx.store };

    await send(event('subscription.cancelled', { status: 'cancelled', timestamp: '2026-10-22T10:00:00.000Z' }));
    expect(me().plan_tier).toBe('free');

    // Dodo delivers an OLDER "active" late.
    const late = await send(event('subscription.active', { timestamp: '2026-10-21T10:00:00.000Z' }));
    expect(late).toBe('ignored');
    expect(me()).toMatchObject({ plan_tier: 'free', monthly_submission_limit: 250 });
  });
});

// ------------------------------------------------------------------ renewals and plan changes

describe('events arriving together', () => {
  it('does not let an older event overwrite a newer one that lands after the profile was read', async () => {
    const profile = proProfile();
    const { store } = makeStore([profile]);
    const find = store.findProfileById;
    store.findProfileById = async (id) => {
      const snapshot = { ...(await find(id))! };
      profile.billing_updated_at = '2026-10-23T11:59:30.000Z'; // a cancellation wins the race
      profile.plan_tier = 'free';
      return snapshot;
    };
    const deps: BillingDeps = { store, planForProduct: (id) => planForProduct(id, PRODUCTS), now: () => NOW };

    expect(await processDodoEvent('wh_race', event('subscription.active'), deps)).toBe('ignored');
    expect(profile.plan_tier).toBe('free');
  });
});

describe('renewals and plan changes', () => {
  beforeEach(() => {
    profiles[0] = proProfile();
    ctx = makeStore(profiles);
    deps = { ...deps, store: ctx.store };
  });

  it('renewal starts a new quota window ending at the next billing date', async () => {
    expect(await send(event('subscription.renewed'))).toBe('processed');
    expect(me()).toMatchObject({ plan_tier: 'pro', current_cycle_usage: 0, cycle_resets_at: NEXT_BILLING });
  });

  it('a plan change updates plan and limit but KEEPS usage and the cycle (no quota trick)', async () => {
    const before = { usage: me().current_cycle_usage, resets: me().cycle_resets_at };
    await send(event('subscription.plan_changed', { product_id: 'pdt_agency' }));
    expect(me()).toMatchObject({ plan_tier: 'agency', monthly_submission_limit: 25000, current_cycle_usage: before.usage, cycle_resets_at: before.resets });
    await send(event('subscription.plan_changed', { product_id: 'pdt_pro', timestamp: '2026-10-23T12:30:00.000Z' }));
    expect(me()).toMatchObject({ plan_tier: 'pro', current_cycle_usage: before.usage });
  });
});

// ------------------------------------------------------------------ suspension, ending, updates

describe('suspension and ending', () => {
  beforeEach(() => {
    profiles[0] = proProfile();
    ctx = makeStore(profiles);
    deps = { ...deps, store: ctx.store };
  });

  it.each(['subscription.cancelled', 'subscription.expired', 'subscription.failed'])(
    '%s returns the user to free, frees the subscription slot and keeps the customer',
    async (type) => {
      await send(event(type, { status: 'cancelled' }));
      expect(me()).toMatchObject({ plan_tier: 'free', monthly_submission_limit: 250, billing_subscription_id: null, billing_customer_id: 'cus_1' });
    },
  );
});

describe('subscription.updated', () => {
  beforeEach(() => {
    profiles[0] = proProfile();
    ctx = makeStore(profiles);
    deps = { ...deps, store: ctx.store };
  });

  it.each(['cancelled', 'expired', 'failed'])('downgrades when the payload status is %s', async (status) => {
    await send(event('subscription.updated', { status }));
    expect(me()).toMatchObject({ plan_tier: 'free', billing_subscription_id: null });
  });
});

// ------------------------------------------------------------------ isolation

describe('isolation between users', () => {
  it('metadata wins over a different customer email, so a forged email cannot hijack another account', async () => {
    profiles.push(freeProfile({ id: USER_B, email: 'b@example.com' }));
    ctx = makeStore(profiles);
    deps = { ...deps, store: ctx.store };
    await send(event('subscription.active', { user_id: USER_A, email: 'b@example.com' }));
    expect(profiles[0]?.plan_tier).toBe('pro');
    expect(profiles[1]?.plan_tier).toBe('free');
  });
});
