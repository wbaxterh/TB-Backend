const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { ObjectId } = require('mongodb');
const sitemap = require('../routes/sitemap');

test('sitemap only exposes public catalog fields and resumes after the last returned ID', async (t) => {
  const calls = [];
  const rows = Array.from({ length: 1001 }, () => ({ _id: new ObjectId() }));
  const db = {
    collection(name) {
      const call = { name };
      calls.push(call);
      return {
        find(filter) {
          call.filter = filter;
          return this;
        },
        project(fields) {
          call.fields = fields;
          return this;
        },
        sort(order) {
          call.order = order;
          return this;
        },
        limit(count) {
          call.count = count;
          return this;
        },
        async toArray() {
          return rows
            .filter((row) => !call.filter._id || row._id > call.filter._id.$gt)
            .slice(0, call.count);
        },
      };
    },
  };
  const app = express();
  app.use(sitemap(db));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const get = (path) => fetch(`http://127.0.0.1:${server.address().port}/${path}`);
  assert.equal((await get('users')).status, 404);
  assert.equal((await get('constructor')).status, 404);
  assert.equal((await get('spots?after=bad')).status, 400);
  assert.equal(calls.length, 0);
  const page = await (await get('spots?isPublic=false')).json();
  assert.deepEqual(calls[0], {
    name: 'spots',
    filter: { approvalStatus: 'approved', isPublic: true },
    fields: { name: 1, state: 1, updatedAt: 1 },
    order: { _id: 1 },
    count: 1001,
  });
  assert.equal(page.nextCursor, page.items[999]._id);
  const last = await (await get(`spots?after=${page.nextCursor}`)).json();
  assert.deepEqual(last, { items: [{ _id: String(rows[1000]._id) }], nextCursor: null });
  for (const [catalog, name, filter] of [
    ['films', 'couch_videos', { isPublished: true, type: 'film' }],
    ['shops', 'shops', { status: 'published' }],
    ['riders', 'riders', { reviewStatus: 'published' }],
  ]) {
    await (await get(catalog)).json();
    const call = calls.at(-1);
    assert.equal(call.name, name);
    assert.deepEqual(call.filter, filter);
    assert.deepEqual(call.fields, { slug: 1, updatedAt: 1 });
  }
});
