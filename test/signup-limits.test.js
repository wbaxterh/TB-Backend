const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mail = require('nodemailer');
const sent = [];
mail.createTransport = () => ({ sendMail: async (data) => sent.push(data) });
const users = require('../routes/users');

async function setup(t) {
  sent.length = 0;
  const times = [];
  const collection = {
    findOne: async ({ email }) =>
      email === 'missing@example.org'
        ? null
        : {
            _id: 1,
            password: 'mock',
            createdAt: email === 'fresh@example.org' ? new Date(Date.now() - 38000) : undefined,
            email,
            isGoogleSSO: email === 'sso@example.org',
          },
    updateOne: async (filter, update) => {
      const now = update.$push.resetSendTimes.$each[0];
      assert.equal(update.$push.resetSendTimes.$slice, -3);
      const recent = times.some((x) => x > filter.resetSendTimes.$not.$gt);
      if (recent || (times.length === 3 && times[0] > filter.$or[1]['resetSendTimes.0'].$lte)) {
        return { matchedCount: 0 };
      }
      times.push(now);
      if (times.length > 3) times.shift();
      return { matchedCount: 1 };
    },
  };
  const app = express();
  app.use(express.json());
  app.use(users({ collection: () => collection }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const post = (email = 'User@Example.org', path = '/forgot-password') =>
    fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
  return { post, times };
}

test('concurrent reset requests share one send and return a generic reply', async (t) => {
  const { post } = await setup(t);
  const responses = await Promise.all([
    post(),
    post(),
    post('missing@example.org'),
    post('sso@example.org'),
  ]);
  assert.ok(responses.every((r) => r.status === 200));
  assert.equal(new Set(await Promise.all(responses.map((r) => r.text()))).size, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'user@example.org');
});

test('rolling hour blocks a fourth send until oldest expires', async (t) => {
  const { post, times } = await setup(t);
  const now = Date.now();
  times.push(now - 300000, now - 200000, now - 100000);
  await post();
  assert.equal(sent.length, 0);
  times[0] = now - 3600001;
  await post();
  assert.equal(sent.length, 1);
});

test('signup and recovery have independent IP budgets', async (t) => {
  const { post } = await setup(t);
  for (let i = 0; i < 3; i++) assert.equal((await post('a', '/')).status, 400);
  assert.equal((await post('a', '/')).status, 429);
  for (let i = 0; i < 10; i++) assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 429);
});

test('fresh registration cannot trigger immediate reset mail', async (t) => {
  const { post, times } = await setup(t);
  const reply = await post('fresh@example.org');
  assert.equal(reply.status, 200);
  assert.equal(sent.length, 0);
  assert.equal(times.length, 0);
});
