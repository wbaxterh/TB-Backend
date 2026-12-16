const test = require('node:test');
const assert = require('node:assert/strict');
const { trafficQuality, webFilter } = require('../services/webTraffic');

test('default web filter excludes automation but not ordinary browsers', () => {
  const filter = webFilter(new Date());
  for (const agent of ['Googlebot/2', 'bingbot', 'HeadlessChrome/159', 'Baiduspider']) {
    assert.ok(filter.userAgent.$not.test(agent));
  }
  assert.ok(!filter.userAgent.$not.test('Mozilla/5.0 Chrome/159'));
  assert.equal(webFilter(new Date(), 'all').userAgent, undefined);
  assert.ok(!filter.platform.$in.includes('android'));
});

test('conversions require a matching page session and count once', async () => {
  const view = {
    event: '$pageview',
    sessionId: 'a',
    referrer: 'https://www.google.com/search?q=x',
  };
  const signup = { event: 'signup_completed', sessionId: 'a' };
  const collection = {
    find: () => ({
      sort: () => [
        view,
        { ...view, referrer: '' },
        signup,
        signup,
        { ...signup, sessionId: 'orphan' },
        { ...view, sessionId: 'b', userAgent: 'HeadlessChrome/159' },
      ],
    }),
  };
  const result = await trafficQuality(collection, new Date());
  assert.deepEqual(result.sources, [{ name: 'google.com', sessions: 1, signups: 1 }]);
  assert.equal(result.breakdown.Headless, 1);
  assert.equal((await trafficQuality(collection, new Date(), 'all')).sessions, 2);
});
