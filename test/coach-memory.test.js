const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

test('baseline requires consent, isolates accounts and never stores private extras', async (t) => {
  const secret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-only';
  t.after(() => {
    if (secret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = secret;
  });
  const rows = new Map();
  const db = {
    collection: (name) => ({
      findOne: async ({ _id }) => (name === 'users' ? { _id } : rows.get(String(_id))),
      replaceOne: async ({ _id }, value) => rows.set(String(_id), value),
      deleteOne: async ({ _id }) => rows.delete(String(_id)),
    }),
  };
  const server = express()
    .use(express.json(), require('../routes/coach')(db))
    .listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const a = '1'.repeat(24),
    b = '2'.repeat(24);
  const request = (userId, method = 'GET', data) =>
    fetch(`http://127.0.0.1:${server.address().port}/memory`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(userId && { 'x-auth-token': jwt.sign({ userId }, process.env.JWT_SECRET) }),
      },
      body: JSON.stringify(data),
    });
  const value = {
    userId: b,
    sport: 'snowboarding',
    goal: 'Ride away',
    availability: [6],
    region: 'CA',
    notes: 'private',
    skills: [{ name: 'Front board', attempts: 10, landed: 3, clip: 'blob:test' }],
  };
  assert.equal((await request(null)).status, 401);
  assert.equal((await request(a, 'PUT', value)).status, 400);
  assert.equal((await request(a, 'PUT', { ...value, remember: true, skills: [] })).status, 400);
  assert.equal(rows.size, 0);
  assert.equal((await request(a, 'PUT', { ...value, remember: true })).status, 200);
  assert.deepEqual(Object.keys(rows.get(a)).sort(), [
    'availability',
    'goal',
    'savedAt',
    'skills',
    'sport',
  ]);
  assert.equal(rows.get(a).skills[0].clip, undefined);
  assert.equal((await (await request(b)).json()).baseline, null);
  await request(b, 'DELETE');
  const response = await request(a);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal((await response.json()).baseline.skills[0].landed, 3);
  assert.equal((await request(a, 'DELETE')).status, 204);
  assert.equal(rows.size, 0);
});
