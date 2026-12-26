const { randomUUID, timingSafeEqual } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { hasPremiumAccess, activeStore } = require('../middleware/subscription');

const products = {
  app_store: 'com.thetrickbook.trickbook.plus.monthly',
  play_store: 'trickbook_plus:monthly',
};

// Never trust device claims or grant from a webhook payload. Re-read RevenueCat
// for the mapped account, including refunds, grace periods and transfers.
function readStore(data, sandbox = false) {
  const { subscriber, request_date_ms: checked } = data;
  if (!Number.isFinite(checked) || !subscriber?.entitlements || !subscriber.subscriptions)
    throw new Error('Invalid subscriber response');
  const grant = subscriber.entitlements.plus;
  const empty = { checked, expiresAt: null };
  if (!grant) return empty;
  const product = grant.product_identifier;
  const row =
    subscriber.subscriptions[product] ??
    (product === 'trickbook_plus:monthly' ? subscriber.subscriptions.trickbook_plus : undefined);
  if (
    !row ||
    !Object.hasOwn(products, row.store) ||
    row.refunded_at ||
    typeof row.is_sandbox !== 'boolean' ||
    (row.is_sandbox && !sandbox)
  )
    return empty;
  const sku =
    row.store === 'play_store' &&
    product === 'trickbook_plus' &&
    (row.product_plan_identifier === 'monthly' || grant.product_plan_identifier === 'monthly')
      ? 'trickbook_plus:monthly'
      : product;
  if (products[row.store] !== sku) return empty;
  const end = Math.min(Date.parse(row.expires_date), Date.parse(grant.expires_date));
  if (!Number.isFinite(end)) return empty;
  const expiresAt = new Date(Math.max(end, Date.parse(grant.grace_period_expires_date) || 0));
  return {
    checked,
    store: row.store,
    expiresAt,
    willRenew: !row.unsubscribe_detected_at && !row.billing_issues_detected_at,
    sandbox: row.is_sandbox,
  };
}
function authorized(header, secret) {
  if (!secret || secret.length < 24 || !header) return false;
  const a = Buffer.from(header),
    b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
function billingState(user) {
  const sub = user.subscription || {};
  const stripe =
    sub.plan === 'premium' && ['active', 'canceled', 'trialing', 'past_due'].includes(sub.status);
  const store = activeStore(user);
  const premium = hasPremiumAccess(user);
  return {
    premium,
    provider: stripe ? 'stripe' : (store?.store ?? null),
    canBuy: !premium && !stripe && !store,
    expiresAt: store?.expiresAt,
    willRenew: store?.willRenew,
  };
}
function mobileBilling(db, env = process.env, request = fetch) {
  const users = db.collection('users');
  const identities = db.collection('billing_identities');
  identities
    .createIndex({ alias: 1 }, { unique: true })
    .catch(() => console.error('Billing identity index unavailable'));
  const enabled = Boolean(env.REVENUECAT_SECRET_KEY && env.REVENUECAT_WEBHOOK_SECRET?.length >= 24);
  const fields = { role: 1, subscription: 1 };
  async function identity(userId) {
    // _id is unique per TrickBook account. The public store SDK only sees a random alias.
    await identities.updateOne(
      { _id: userId },
      { $setOnInsert: { alias: randomUUID() } },
      { upsert: true },
    );
    return (await identities.findOne({ _id: userId })).alias;
  }
  async function sync(alias) {
    const owner = await identities.findOne({ alias });
    if (!owner) return null;
    const response = await request(
      `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(alias)}`,
      {
        headers: { Authorization: `Bearer ${env.REVENUECAT_SECRET_KEY}` },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) throw new Error('Store unavailable');
    const status = readStore(
      await response.json(),
      env.REVENUECAT_SANDBOX === '1' && env.NODE_ENV !== 'production',
    );
    const _id = new ObjectId(owner._id);
    await users.updateOne(
      {
        _id,
        $or: [
          { 'subscription.mobile.checked': { $exists: false } },
          { 'subscription.mobile.checked': { $lt: status.checked } },
        ],
      },
      { $set: { 'subscription.mobile': status } },
    );
    return users.findOne({ _id }, { projection: fields });
  }
  return {
    enabled,
    identity,
    sync,
    async account(id) {
      return users.findOne({ _id: new ObjectId(id) }, { projection: fields });
    },
  };
}
module.exports = { mobileBilling, authorized, billingState, readStore };
