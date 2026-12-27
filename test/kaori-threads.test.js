const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const register = require('../routes/kaoriThreads');

async function fixture(t) {
  const docs = [];
  const state = { used: 0, context: [], fail: false, exhausted: false };
  const matches = (q, d) =>
    d.userId === q.userId && d.botId === q.botId && (!q._id || q._id.equals(d._id));
  const chats = {
    createIndex: async () => {},
    distinct: async (_, q) => docs.filter((d) => d.userId === q.userId).map((d) => d.slot),
    find: (q) => ({
      sort: () => ({
        toArray: async () =>
          docs.filter((d) => matches(q, d)).map(({ _id, title }) => ({ _id, title })),
      }),
    }),
    findOne: async (q) =>
      docs.find(
        (d) =>
          matches(q, d) && (!q['turns.id'] || d.turns.some((turn) => turn.id === q['turns.id'])),
      ),
    insertOne: async (doc) => {
      if (docs.some((d) => d.userId === doc.userId && d.slot === doc.slot))
        throw Object.assign(new Error(), { code: 11000 });
      docs.push(doc);
    },
    updateOne: async (q, change) => {
      const row = docs.find((d) => matches(q, d));
      row.turns.push(change.$push.turns);
      return { modifiedCount: 1 };
    },
    deleteOne: async (q) => {
      const i = docs.findIndex((d) => matches(q, d));
      if (i >= 0) docs.splice(i, 1);
      return { deletedCount: Number(i >= 0) };
    },
  };
  const db = {
    collection: (name) => (name === 'users' ? { findOne: async () => ({ isBot: true }) } : chats),
  };
  const app = express();
  app.use(express.json());
  register(
    app,
    db,
    (req, _res, next) => {
      req.user = { userId: req.headers.rider };
      next();
    },
    {
      getStatus: async (id) => ({ tier: id === 'plus' ? 'premium' : 'free' }),
      getDeviceKey: () => '',
      reserveText: async () => {
        if (state.exhausted) return { ok: false, status: 402, code: 'ALLOWANCE_EXHAUSTED' };
        state.used++;
        return { ok: true };
      },
      settle: async () => {},
      refund: async () => {
        state.used--;
      },
    },
    async (_message, _db, _conversation, _user, options) => {
      state.context = options.threadHistory;
      if (state.fail) throw new Error();
      return 'Try this';
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/threads/69c15e55c7ebe2c6884f1267`;
  state.call = async (rider, method = 'GET', path = '', body) => {
    const response = await fetch(base + path, {
      method,
      headers: { rider, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  state.ask = (rider = 'a', threadId, turnId = randomUUID()) =>
    state.call(rider, 'POST', '', { threadId, turnId, message: 'What next?' });
  return state;
}
test('five free threads, two devices racing for last slot, continuation and deletion', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) assert.equal((await f.ask()).status, 200);
  const race = await Promise.all([f.ask(), f.ask()]);
  assert.equal(race.filter((r) => r.status === 200).length, 1);
  const { data } = await f.call('a');
  assert.equal(data.threads.length, 5);
  assert.equal((await f.ask()).data.code, 'CHAT_LIMIT');
  assert.equal(f.used, 5);
  const id = data.threads[0]._id;
  assert.equal((await f.ask('a', id)).status, 200);
  assert.equal(f.context.length, 2);
  assert.equal((await f.call('a', 'DELETE', `/${id}`)).status, 200);
  assert.equal((await f.ask()).status, 200);
  assert.deepEqual(f.context, []);
  for (let i = 0; i < 6; i++) assert.equal((await f.ask('plus')).status, 200);
});
test('owner checks on read, write, delete; retries and failures do not double charge', async (t) => {
  const f = await fixture(t);
  const key = randomUUID();
  const { data } = await f.ask('a', undefined, key);
  const id = data.threadId;
  assert.deepEqual((await f.ask('a', undefined, key)).data, data);
  assert.equal(f.used, 1);
  assert.equal((await f.call('b')).data.threads.length, 0);
  for (const method of ['GET', 'DELETE'])
    assert.equal((await f.call('b', method, `/${id}`)).status, 404);
  assert.equal((await f.ask('b', id)).status, 404);
  f.fail = true;
  assert.equal((await f.ask('a', id)).status, 503);
  assert.equal(f.used, 1);
  f.exhausted = true;
  assert.equal((await f.ask('a', id)).status, 402);
  assert.equal((await f.call('a', 'GET', `/${id}`)).data.length, 2);
});
