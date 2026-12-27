const assert = require('node:assert/strict');
const test = require('node:test');
const { readStore, billingState, authorized } = require('../services/mobileBilling');
const { effectiveSubscription, hasPremiumAccess } = require('../middleware/subscription');
const ios = 'com.thetrickbook.trickbook.plus.monthly';
const future = new Date(Date.now() + 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();
function subscriber(product = ios, overrides = {}, expires = future) {
  return {
    request_date_ms: Date.now(),
    subscriber: {
      entitlements: { plus: { product_identifier: product, expires_date: expires } },
      subscriptions: {
        [product]: { store: 'app_store', expires_date: expires, is_sandbox: false, ...overrides },
      },
    },
  };
}
const user = (payload) => ({ subscription: { mobile: readStore(payload) } });
test('renewal disabled keeps access until expiry and a valid grace period extends it', () => {
  const rider = user(subscriber(ios, { unsubscribe_detected_at: past }));
  assert.equal(billingState(rider).canBuy, false);
  assert.equal(effectiveSubscription(rider).status, 'canceled');
  const expired = subscriber(ios, {}, past);
  assert.equal(hasPremiumAccess(user(expired)), false);
  expired.subscriber.entitlements.plus.grace_period_expires_date = future;
  assert.equal(hasPremiumAccess(user(expired)), true);
});
test('Google base plan is required, refunds, sandbox, wrong products and missing dates are denied', () => {
  assert.equal(
    billingState(
      user(
        subscriber('trickbook_plus', { store: 'play_store', product_plan_identifier: 'monthly' }),
      ),
    ).provider,
    'play_store',
  );
  for (const payload of [
    subscriber('trickbook_plus', { store: 'play_store', product_plan_identifier: 'wrong' }),
    subscriber(ios, { refunded_at: past }),
    subscriber(ios, { is_sandbox: true }),
    subscriber('other'),
    subscriber(ios, {}, null),
  ])
    assert.equal(hasPremiumAccess(user(payload)), false);
});
test('web billing and mobile grants survive expiry of the other provider', () => {
  const rider = user(subscriber());
  Object.assign(rider.subscription, { plan: 'free', status: 'expired' });
  assert.equal(effectiveSubscription(rider).plan, 'premium');
  Object.assign(rider.subscription, {
    plan: 'premium',
    status: 'active',
    mobile: readStore(subscriber(ios, {}, past)),
  });
  assert.equal(billingState(rider).provider, 'stripe');
  assert.equal(billingState(rider).canBuy, false);
});
test('webhook requires the configured bearer credential', () => {
  const token = 'x'.repeat(32);
  assert.equal(authorized('Bearer ' + token, token), true);
  assert.equal(authorized('Bearer ' + token, 'y'.repeat(32)), false);
  assert.equal(authorized('Bearer undefined'), false);
});
