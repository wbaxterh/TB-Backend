const assert = require('node:assert/strict');
const test = require('node:test');
const { ObjectId } = require('mongodb');
const { SOURCES } = require('../kaori-rag/documents');
const { canReadSpot, visibleResults } = require('../services/publicKnowledge');
const {
  isComplete,
  completedQuery,
  catalogResolver,
  findCanonical,
} = require('../services/graph/progression');
const { mongoRecommendations } = require('../services/graph/recommendations');

const source = (type) => SOURCES.find((entry) => entry.sourceType === type);

test('reindex updates changed destinations without embedding again and purges withdrawn IDs', async () => {
  const { indexSource } = require('../scripts/index-kaori-rag');
  const { MODEL } = require('../kaori-rag/embedding');
  const film = { _id: new ObjectId(), title: 'Test film', slug: 'new-title' };
  const config = source('film');
  const document = config.transform(film);
  const existing = { ...document, embeddingModel: MODEL, webUrl: 'old' };
  const target = {
    find: () => ({ project: () => ({ toArray: async () => [existing] }) }),
    async bulkWrite(ops) {
      assert.equal(ops.length, 1);
      const fields = ops[0].updateOne.update.$set;
      assert.equal(fields.webUrl, document.webUrl);
      assert.ok(!('embedding' in fields));
      Object.assign(existing, fields);
    },
    async deleteMany(query) {
      assert.deepEqual(query, { sourceType: 'film', sourceId: { $nin: [String(film._id)] } });
      return { deletedCount: 0 };
    },
  };
  const db = { collection: () => ({ find: () => [film] }) };
  assert.deepEqual(await indexSource(db, target, config), {
    indexed: 0,
    metadataUpdates: 1,
    deleted: 0,
  });
  assert.deepEqual(await indexSource(db, target, config), {
    indexed: 0,
    metadataUpdates: 0,
    deleted: 0,
  });
});

test('owner and admin can still inspect a private spot', () => {
  const spot = { userId: new ObjectId(), approvalStatus: 'private', isPublic: false };
  assert.equal(canReadSpot(spot, { userId: String(spot.userId) }), true);
  assert.equal(canReadSpot(spot, { role: 'admin' }), true);
  assert.equal(canReadSpot(spot, { userId: 'other' }), false);
});

test('cached results lose withdrawn spots and unpublished riders before the next rebuild', async () => {
  const spot = { _id: new ObjectId(), approvalStatus: 'approved', isPublic: false };
  const draft = { _id: new ObjectId(), reviewStatus: 'draft' };
  const rider = { _id: new ObjectId(), reviewStatus: 'published' };
  const db = {
    collection(name) {
      const rows = name === 'spots' ? [spot] : [draft, rider];
      return {
        find(query) {
          return {
            project: () => ({
              toArray: async () =>
                rows.filter((row) =>
                  Object.entries(query).every(([k, v]) =>
                    k === '_id' ? v.$in.some((id) => id.equals(row._id)) : row[k] === v,
                  ),
                ),
            }),
          };
        },
      };
    },
  };
  const hits = [spot, draft, rider].map((row) => ({
    sourceType: row === spot ? 'spot' : 'rider',
    sourceId: String(row._id),
  }));
  assert.deepEqual(await visibleResults(db, hits), [hits[2]]);
  assert.deepEqual(source('spot').query, { approvalStatus: 'approved', isPublic: true });
  assert.deepEqual(source('rider').query, { reviewStatus: 'published' });
});

test('editorial rider, calendar and spot documents preserve identity and usable links', () => {
  const rider = source('rider').transform({
    canonicalName: 'Rey',
    biography: 'Local coach',
    primarySport: 'surfing',
  });
  assert.equal(rider.title, 'Rey');
  assert.equal(rider.sport, 'surfing');
  assert.match(rider.content, /Local coach/);
  const event = source('event').transform({
    title: 'Jam',
    sports: ['bmx'],
    startAt: '2026-12-20',
    venue: { city: 'Austin' },
  });
  assert.equal(event.sport, 'bmx');
  assert.match(event.content, /Austin.*2026-12-20/);
  const spot = source('spot').transform({ _id: '42', state: 'CA', slug: 'city-park' });
  assert.match(spot.webUrl, /\/spots\/ca\/city-park\?id=42$/);
});

test('client and historical completion values agree with the projection; undo clears it', () => {
  for (const value of [
    'Complete',
    'Completed',
    'Landed',
    'Mastered',
    true,
    'landed',
    'Learning',
    'To Do',
    false,
  ]) {
    const expected = !['Learning', 'To Do', false].includes(value);
    assert.equal(isComplete(value), expected);
    assert.equal(
      completedQuery.$in.some((v) => (v instanceof RegExp ? v.test(value) : value === v)),
      expected,
    );
  }
});

test('matching names never transfer completion between sports', async () => {
  const next = { _id: new ObjectId(), name: 'Next', category: 'Snowboarding' };
  const snow = {
    _id: new ObjectId(),
    name: 'Method Grab',
    category: 'Snowboarding',
    progression: { nextSteps: [{ trickId: next._id, research: { status: 'reviewed' } }] },
  };
  const skate = { _id: new ObjectId(), name: 'Method Grab', category: 'Skateboarding' };
  const catalog = [skate, snow, next];
  const resolve = catalogResolver(catalog);
  assert.equal(resolve({ name: 'Method Grab' }), null);
  const personal = {
    _id: new ObjectId(),
    name: 'Renamed',
    trickipediaId: String(snow._id),
    checked: 'Completed',
  };
  const db = {
    collection(name) {
      return {
        findOne: async ({ _id }) => catalog.find((x) => x._id.equals(_id)),
        find(query) {
          const items =
            name === 'tricklists'
              ? [{ tricks: [personal] }]
              : name === 'tricks'
                ? [personal]
                : query.name
                  ? catalog.filter((x) => query.name.test(x.name))
                  : catalog;
          return {
            project() {
              return this;
            },
            limit() {
              return this;
            },
            toArray: async () => items,
          };
        },
      };
    },
  };
  assert.equal(await findCanonical(db, { name: 'Method Grab' }), null);
  assert.equal(await findCanonical(db, personal), snow);
  assert.equal((await mongoRecommendations(db, 'user', 'snowboarding', 5))[0].name, 'Next');
  personal.trickipediaId = String(skate._id);
  assert.deepEqual(await mongoRecommendations(db, 'user', 'snowboarding', 5), []);
});
