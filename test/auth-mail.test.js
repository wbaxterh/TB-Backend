const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const nodemailer = require('nodemailer');
const { authMail } = require('../services/authMail');

// In-memory collection supporting the mail flow's conditional writes and unique _id.
function collection() {
  const docs = new Map();
  const matches = (doc, query) =>
    Object.entries(query).every(([key, value]) => {
      if (key === '$or') return value.some((clause) => matches(doc, clause));
      if (key === 'resetSendTimes.2') return !!doc.resetSendTimes?.[2] === value.$exists;
      if (key === 'resetSendTimes.0') return doc.resetSendTimes?.[0] <= value.$lte;
      if (value?.$not) return !(doc[key] || []).some((v) => v > value.$not.$gt);
      if (value?.$lt !== undefined) return doc[key] < value.$lt;
      if (value?.$lte !== undefined) return doc[key] <= value.$lte;
      if (value?.$gt !== undefined) return doc[key] > value.$gt;
      if (value?.$ne !== undefined) return doc[key] !== value.$ne;
      if (value?.$in) return value.$in.includes(doc[key]);
      return doc[key] === value;
    });
  const find = (query) => [...docs.values()].find((doc) => matches(doc, query));
  return {
    docs,
    async createIndex() {},
    async insertOne(doc) {
      doc._id = 'test-id';
      docs.set(doc._id, { ...doc });
      return { insertedId: doc._id };
    },
    async findOne(query) {
      const doc = find(query);
      return doc ? { ...doc } : null;
    },
    async updateOne(query, update, options) {
      let doc = find(query);
      if (!doc) {
        if (!options?.upsert) return { matchedCount: 0 };
        if (docs.has(query._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
        doc = { _id: query._id, ...update.$setOnInsert };
        docs.set(doc._id, doc);
      }
      Object.assign(doc, update.$set);
      if (update.$push?.resetSendTimes) {
        const { $each, $slice } = update.$push.resetSendTimes;
        doc.resetSendTimes = [...(doc.resetSendTimes || []), ...$each].slice($slice);
      }
      for (const [key, n] of Object.entries(update.$inc || {})) doc[key] = (doc[key] || 0) + n;
      for (const key of Object.keys(update.$unset || {})) delete doc[key];
      return { matchedCount: 1 };
    },
    async deleteOne(query) {
      return { deletedCount: find(query) && docs.delete(query._id) ? 1 : 0 };
    },
  };
}

const email = 'rider@example.org';
const host = 'thetrickbook.com';
process.env.TURNSTILE_SECRET_KEY = 'test-only';
process.env.TURNSTILE_HOSTNAMES = host;
const messages = [];
nodemailer.createTransport = () => ({ sendMail: async (message) => messages.push(message) });
const usersRouter = require('../routes/users');

async function setup(t) {
  messages.length = 0;
  const users = collection();
  const state = collection();
  const db = { collection: (name) => (name === 'users' ? users : state) };
  const app = express();
  app.use(express.json());
  app.use('/contact', require('../routes/contact')(db));
  app.use(usersRouter(db));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const request = global.fetch;
  const post = async (path, body) => {
    const response = await request(`http://127.0.0.1:${server.address().port}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    const action = options.body.get('response');
    if (action === 'offline') throw new Error('offline');
    return Response.json({
      success: action !== 'invalid',
      hostname: action === 'foreign' ? 'other.example' : host,
      action: ['foreign', 'invalid'].includes(action) ? 'signup' : action,
    });
  });
  return { post, users, state, db };
}

test('contact requires its own proof, uses a fixed destination and throttles repeat sends', async (t) => {
  const { post, db } = await setup(t);
  const form = { email, name: 'Rider', message: 'Question about my account' };
  const send = (token, fields) =>
    post('contact/send-email', { ...form, turnstileToken: token, ...fields });
  assert.equal((await send()).status, 403);
  assert.equal((await send('password_reset')).status, 403);
  assert.equal((await send('contact', { name: 'Bad\r\nHeader' })).status, 400);
  assert.equal(messages.length, 0);
  assert.equal((await send('contact')).status, 200);
  assert.equal((await send('contact')).status, 429);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, 'admin@thetrickbook.com');
  assert.equal(messages[0].replyTo, email);
  assert.equal(await authMail(db).allowSend(email, 'password_reset'), true);
});

test('recovery preserves the two-minute cooldown and hotfix send history', async (t) => {
  const { post, users } = await setup(t);
  const request = (address) =>
    post('forgot-password', { email: address, turnstileToken: 'password_reset' });
  await users.insertOne({ email, password: 'hash', createdAt: new Date(Date.now() - 44000) });
  assert.equal((await request(email)).status, 200);
  assert.equal((await users.findOne({ email })).resetToken, undefined);
  const old = 'prior@example.org';
  await users.insertOne({
    email: old,
    password: 'hash',
    resetSendTimes: [3, 2, 1].map((m) => Date.now() - m * 120000),
  });
  assert.equal((await request(old)).status, 200);
  assert.equal(messages.length, 0);
});

test('missing, failed, wrong-action and off-site challenges never reach account or mail writes', async (t) => {
  const { post, state, users } = await setup(t);
  for (const turnstileToken of [undefined, 'foreign', 'invalid', 'password_reset', 'offline']) {
    const res = await post('request-verification', { email, turnstileToken });
    assert.equal(res.status, turnstileToken === 'offline' ? 503 : 403);
  }
  assert.equal((await post('forgot-password', { email, turnstileToken: 'signup' })).status, 403);
  assert.equal((await post('', { email, name: 'Rider', password: 'example-pass' })).status, 400);
  assert.equal(state.docs.size + users.docs.size + messages.length, 0);
});

test('signup requires an email-bound single-use code, even for concurrent submissions', async (t) => {
  const { post, users } = await setup(t);
  const result = await post('request-verification', {
    email: ` ${email.toUpperCase()} `,
    turnstileToken: 'signup',
  });
  assert.equal(result.status, 200);
  assert.equal(users.docs.size, 0);
  assert.deepEqual(Object.keys(result.body), ['challengeId']);
  assert.equal(messages[0].to, email);
  const verificationCode = messages[0].text.match(/\d{8}/)[0];
  const data = { email, name: 'Rider', password: 'example-pass', verificationCode, ...result.body };
  assert.equal((await post('', { ...data, email: 'other@example.org' })).status, 400);
  assert.equal((await post('', { ...data, isGoogleSSO: true })).status, 400);
  const responses = await Promise.all([post('', data), post('', data)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 400]);
  const user = responses.find((r) => r.status === 201).body;
  assert.ok(user.emailVerifiedAt);
  assert.equal(user.password, undefined);
  assert.equal(user.verificationCode, undefined);
});

test('codes expire independently of TTL cleanup and lock after five incorrect guesses', async (t) => {
  const { db, state } = await setup(t);
  const mail = authMail(db);
  const { challengeId, code } = await mail.issueCode(email);
  const consume = (guess) => mail.consumeCode(email, challengeId, guess);
  for (let i = 0; i < 5; i++) assert.equal(await consume('wrong'), false);
  assert.equal(await consume(code), false);
  const next = await mail.issueCode(email);
  for (const doc of state.docs.values()) doc.expiresAt = new Date(0);
  assert.equal(await mail.consumeCode(email, next.challengeId, next.code), false);
});

test('shared recipient and global limits hold across workers, aliases and concurrent requests', async (t) => {
  const { db } = await setup(t);
  const send = (address) => authMail(db).allowSend(address, 'signup');
  const results = await Promise.all([send('r.ider+1@gmail.com'), send('rider@googlemail.com')]);
  assert.equal(results.filter(Boolean).length, 1);
  const burst = await Promise.all(Array.from({ length: 32 }, (_, i) => send(`${i}@example.org`)));
  assert.equal(burst.filter(Boolean).length, 29);
  assert.equal(await authMail(db).allowSend(email, 'password_reset'), true);
});

test('recovery suppresses duplicates, SSO and unverified mail; reset is single-use', async (t) => {
  const { post, users } = await setup(t);
  const reset = () => post('forgot-password', { email, turnstileToken: 'password_reset' });
  const generic = await reset();
  assert.equal(generic.status, 200);
  for (const fields of [
    { isGoogleSSO: true },
    { appleUserId: 'apple' },
    { emailVerified: false },
  ]) {
    await users.insertOne({ email, password: 'old', ...fields });
    assert.deepEqual(await reset(), generic);
  }
  assert.equal(messages.length, 0);
  await users.insertOne({ email, password: 'old', name: '<b>untrusted</b>' });
  assert.deepEqual(await reset(), generic);
  assert.deepEqual(await reset(), generic);
  assert.equal(messages.length, 1);
  assert.ok(!messages[0].html.includes('untrusted'));
  const token = messages[0].html.match(/token=([a-f0-9]{64})/)[1];
  assert.notEqual((await users.findOne({ email })).resetToken, token);
  const finish = () => post('reset-password', { token, newPassword: 'another-password' });
  const responses = await Promise.all([finish(), finish()]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
});
