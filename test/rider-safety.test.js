const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { ObjectId } = require('mongodb');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
process.env.JWT_SECRET = 'isolated-rider-test';
delete process.env.EMAIL_PASSWORD;
const { routes, blockedPair, blockedPeers } = require('../routes/riderSafety');

async function fixture(t) {
  const me = new ObjectId();
  const peer = new ObjectId();
  const doc = {
    _id: me,
    password: await bcrypt.hash('initial-password', 4),
    resetToken: 'pending',
  };
  const edges = new Map();
  const requests = new Map();
  const reports = [];
  const tables = {
    users: {
      findOne: async ({ _id }) =>
        me.equals(_id) ? { ...doc } : peer.equals(_id) ? { _id: peer } : null,
      updateOne: async (query, changes) => {
        if (!me.equals(query._id) || (query.password && query.password !== doc.password))
          return { modifiedCount: 0 };
        Object.assign(doc, changes.$set);
        for (const key of Object.keys(changes.$unset || {})) delete doc[key];
        return { matchedCount: 1, modifiedCount: 1 };
      },
    },
    rider_blocks: {
      updateOne: async ({ _id }, changes) => edges.set(_id, changes.$setOnInsert),
      deleteOne: async ({ _id }) => edges.delete(_id),
      findOne: async (q) =>
        [...edges.values()].find(
          (e) => q.owner.$in.includes(e.owner) && q.target.$in.includes(e.target),
        ),
      find: (q) => ({
        toArray: async () =>
          [...edges.values()].filter((e) =>
            q.$or.some((c) => c.owner === e.owner || c.target === e.target),
          ),
      }),
    },
    account_requests: {
      updateOne: async ({ _id }, changes) => {
        if (!requests.has(_id)) requests.set(_id, changes.$setOnInsert);
        return { acknowledged: true };
      },
    },
    safety_reports: {
      insertOne: async (row) => {
        reports.push(row);
        return { acknowledged: true };
      },
    },
  };
  const db = { collection: (name) => tables[name] };
  const app = express();
  app.use(express.json());
  app.use(routes(db));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  async function send(path, body, who = String(me)) {
    return fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
      method: path === 'privacy' ? 'PUT' : 'POST',
      headers: {
        'content-type': 'application/json',
        ...(who ? { 'x-auth-token': jwt.sign({ userId: who }, process.env.JWT_SECRET) } : {}),
      },
      body: JSON.stringify(body),
    });
  }
  return { doc, send, me: String(me), peer: String(peer), requests, reports, db, tables };
}

test('changing password needs current credentials and invalidates pending reset links', async (t) => {
  const { send, doc } = await fixture(t);
  const body = { currentPassword: 'initial-password', newPassword: 'changed-password' };
  assert.equal((await send('password', body, null)).status, 401);
  assert.equal((await send('password', { ...body, currentPassword: 'wrong' })).status, 403);
  assert.equal(doc.resetToken, 'pending');
  assert.equal((await send('password', body)).status, 200);
  assert.ok(await bcrypt.compare(body.newPassword, doc.password));
  assert.equal(doc.resetToken, undefined);
  assert.equal((await send('password', body)).status, 403);
});
test('privacy is scoped to the caller, validates toggles and fails closed on write failure', async (t) => {
  const { send, doc, tables } = await fixture(t);
  assert.equal((await send('privacy', { key: 'role', value: true })).status, 400);
  const change = { key: 'discoverable', value: false };
  doc.portfolio = { items: [] };
  assert.equal((await send('privacy', change)).status, 200);
  assert.equal(doc.portfolio, undefined);
  assert.equal(doc['privacy.discoverable'], false);
  tables.users.updateOne = async () => {
    throw new Error('offline');
  };
  assert.equal((await send('privacy', change)).status, 503);
});
test('a block applies in either direction, including groups, and only its owner can remove it', async (t) => {
  const { send, me, peer, db } = await fixture(t);
  assert.equal((await send('block', { target: me, blocked: true })).status, 400);
  assert.equal((await send('block', { target: peer, blocked: true })).status, 200);
  assert.deepEqual(await blockedPeers(db, peer), [me]);
  await send('block', { target: me, blocked: false }, peer);
  assert.equal(await blockedPair(db, [peer, me, 'someone-else']), true);
  await send('block', { target: peer, blocked: false });
  assert.equal(await blockedPair(db, [peer, me]), false);
});
test('requests are idempotent and reports cannot impersonate another rider', async (t) => {
  const { send, requests, me, peer, reports } = await fixture(t);
  for (let i = 0; i < 2; i++)
    assert.equal((await send('requests', { kind: 'deletion', userId: peer })).status, 202);
  assert.equal(requests.size, 1);
  assert.equal([...requests.values()][0].userId, me);
  assert.equal(
    (await send('report', { kind: 'ai', reference: 'turn', reason: 'unsafe', reporter: peer }))
      .status,
    201,
  );
  assert.equal(reports[0].reporter, me);
  assert.equal(
    (
      await send('report', {
        kind: 'ai',
        reference: 'turn',
        reason: 'unsafe',
        excerpt: 'x'.repeat(2001),
      })
    ).status,
    400,
  );
});
