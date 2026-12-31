const assert = require('node:assert/strict');
const test = require('node:test');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const express = require('express');
const { ObjectId } = require('mongodb');
process.env.JWT_SECRET = 'isolated-portfolio-test';
process.env.BUNNY_CDN_HOSTNAME = 'media.example.org';
process.env.BUNNY_STREAM_TOKEN_KEY = 'test-signing-fixture';
const routes = require('../routes/portfolios');

async function fixture(t) {
  const owner = { _id: new ObjectId(), network: true, privacy: {}, riderProfile: { age: '22' } };
  const peer = { _id: new ObjectId() };
  const post = {
    _id: new ObjectId(),
    userId: String(owner._id),
    status: 'published',
    visibility: 'public',
    mediaType: 'image',
    imageUrls: ['https://trickbook.s3.amazonaws.com/feed/photo.jpg'],
    location: 'private location',
    caption: 'unrelated caption',
  };
  const item = { id: String(post._id), role: 'Photography' };
  const body = { items: [item], adultConfirmed: true };
  const state = { block: null };
  const tables = {
    users: {
      async findOne(q) {
        const user = [owner, peer].find((u) => u._id.equals(q._id));
        if (
          q.network &&
          (!user?.network ||
            user.privacy.discoverable === false ||
            user.privacy.showActivity === false)
        )
          return null;
        return user;
      },
      async updateOne(q, update) {
        const user = await this.findOne(q);
        if (!user) return { matchedCount: 0 };
        if (update.$set) Object.assign(user, update.$set);
        if (update.$unset) delete user.portfolio;
        return { matchedCount: 1 };
      },
    },
    rider_blocks: {
      findOne: async (q) =>
        state.block &&
        q.owner.$in.includes(state.block.owner) &&
        q.target.$in.includes(state.block.target),
    },
    feed_posts: {
      find(q) {
        const cursor = {
          sort: () => cursor,
          limit: () => cursor,
          toArray: async () =>
            q.userId === post.userId && post.visibility === q.visibility && post.status === q.status
              ? [post]
              : [],
        };
        return cursor;
      },
    },
  };
  const app = express();
  app.use(express.json(), routes({ collection: (name) => tables[name] }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const request = (method, path, user, content) =>
    fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(user
          ? { 'x-auth-token': jwt.sign({ userId: String(user._id) }, process.env.JWT_SECRET) }
          : {}),
      },
      body: JSON.stringify(content),
    });
  return {
    owner,
    peer,
    post,
    item,
    body,
    state,
    request,
    publish: (value = body) => request('PUT', 'me', owner, value),
    view: () => request('GET', owner._id, peer),
  };
}

test('member portfolios are opt-in, projected and removable without deleting media', async (t) => {
  const { request, owner, view, publish, item, post } = await fixture(t);
  assert.equal((await request('GET', owner._id)).status, 401);
  assert.equal((await view()).status, 404);
  assert.equal(
    (await publish({ items: [{ ...item, verified: true }], adultConfirmed: true })).status,
    200,
  );
  assert.deepEqual(owner.portfolio.items, [item]);
  const response = await view();
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await response.json(), {
    samples: [{ _id: item.id, role: item.role, mediaType: 'image', image: post.imageUrls[0] }],
  });
  assert.equal((await request('DELETE', 'me', owner)).status, 204);
  assert.equal((await view()).status, 404);
  assert.equal((await (await request('GET', 'me', owner)).json()).available.length, 1);
});

test('reject forged roles, duplicate posts, missing consent, minors and other owners', async (t) => {
  const { owner, peer, post, item, publish, body } = await fixture(t);
  for (const items of [
    [],
    [item, item],
    [{ ...item, role: 'Verified' }],
    Array.from({ length: 4 }, () => ({ ...item, id: String(new ObjectId()) })),
  ]) {
    assert.equal((await publish({ ...body, items })).status, 400);
  }
  assert.equal((await publish({ items: [item] })).status, 400);
  owner.riderProfile.age = '17';
  assert.equal((await publish()).status, 403);
  owner.riderProfile.age = '23';
  post.userId = String(peer._id);
  assert.equal((await publish()).status, 409);
  assert.equal(owner.portfolio, undefined);
});

test('only issue fresh signed media for an eligible clip', async (t) => {
  const { post, publish, view } = await fixture(t);
  Object.assign(post, {
    mediaType: 'video',
    bunnyVideoId: '11111111-2222-3333-4444-555555555555',
    hlsUrl: 'https://unrelated.example.org/clip',
  });
  assert.equal((await publish()).status, 200);
  const {
    samples: [clip],
  } = await (await view()).json();
  assert.equal(new URL(clip.signedHlsUrl).hostname, 'media.example.org');
  assert.ok(new URL(clip.signedHlsUrl).searchParams.has('token'));
  assert.equal(clip.hlsUrl, undefined);
  post.bunnyVideoId = 'invalid';
  assert.equal((await view()).status, 404);
});

test('recheck post, viewer and owner eligibility on every read', async (t) => {
  const { owner, peer, state, post, publish, view } = await fixture(t);
  assert.equal((await publish()).status, 200);
  for (const [target, key, value] of [
    [post, 'visibility', 'homies'],
    [post, 'status', 'processing'],
    [post, 'imageUrls', ['https://example.com/tracker']],
    [owner, 'network', false],
    [owner.privacy, 'showActivity', false],
    [owner.privacy, 'discoverable', false],
    [owner.riderProfile, 'age', 16],
  ]) {
    const before = target[key];
    target[key] = value;
    assert.equal((await view()).status, 404);
    target[key] = before;
  }
  for (const [a, b] of [
    [peer, owner],
    [owner, peer],
  ]) {
    state.block = { owner: String(a._id), target: String(b._id) };
    assert.equal((await view()).status, 404);
  }
});
