const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ingestEvents } = require('../services/events/ingest');

const event = {
  dedupeKey: 'key',
  slug: 'jam',
  title: 'Jam',
  sourceId: 'test:1',
  sourceUrl: 'https://example.org/jam',
  startAt: new Date('2027-02-03'),
};
function fixture() {
  const rows = new Map();
  const runs = [];
  const batches = [];
  const events = {
    createIndex: async () => {},
    find: () => ({ project: () => ({ toArray: async () => [...rows.values()] }) }),
    bulkWrite: async (ops) => {
      batches.push(ops);
      let matchedCount = 0;
      for (const {
        updateOne: { filter, update },
      } of ops) {
        const old = rows.get(filter.dedupeKey);
        if (old) matchedCount++;
        rows.set(filter.dedupeKey, { ...old, ...update.$set });
      }
      return { matchedCount, upsertedCount: ops.length - matchedCount };
    },
  };
  return {
    rows,
    runs,
    batches,
    events,
    collection: (name) =>
      name === 'events' ? events : { insertOne: async (run) => runs.push(run) },
  };
}

test('preview only reads, retries transient failures, distinguishes outage from empty feed', async () => {
  const db = fixture();
  db.events.createIndex = () => assert.fail('preview created indexes');
  const waits = [];
  let attempts = 0;
  const connectors = {
    slow: async () => {
      if (++attempts < 3) throw Object.assign(new Error(), { code: 'ETIMEDOUT' });
      return [event];
    },
    broken: async () => {
      throw new Error('private details');
    },
    empty: async () => [],
    more: async () => [event, { ...event, startAt: new Date('bad') }],
  };
  const result = await ingestEvents(db, {
    sources: Object.keys(connectors),
    connectors,
    dryRun: true,
    wait: (ms) => waits.push(ms),
  });
  assert.deepEqual(waits, [500, 1000]);
  assert.equal(result.health.slow.inserted, 1);
  assert.equal(result.health.broken.status, 'failed');
  assert.equal(result.health.empty.status, 'empty');
  assert.equal(result.health.more.duplicates, 1);
  assert.equal(result.health.more.rejected, 1);
  assert(!JSON.stringify(result).includes('private details'));
  assert.equal(db.runs.length + db.batches.length, 0);
});

test('replays refresh last seen only, edits retain detail URLs and writes are bounded', async () => {
  const db = fixture();
  const feed = Array.from({ length: 101 }, (_, i) => ({ ...event, dedupeKey: `key${i}` }));
  const options = { sources: ['sample'], connectors: { sample: async () => feed } };
  await ingestEvents(db, options);
  const slug = db.rows.get('key0').slug;
  assert.deepEqual(
    db.batches.map((b) => b.length),
    [100, 1],
  );
  feed[0].title = 'New title';
  const { health } = await ingestEvents(db, options);
  assert.equal(health.sample.updated, 1);
  assert.equal(health.sample.unchanged, 100);
  assert.deepEqual(Object.keys(db.batches[2][1].updateOne.update.$set), ['lastSeenAt']);
  assert.equal(db.rows.get('key0').slug, slug);
  assert.equal(db.runs.length, 2);
});

test('partial results count acknowledged writes separately from failed rows', async () => {
  const db = fixture();
  db.events.bulkWrite = async () => {
    throw Object.assign(new Error(), {
      code: 11000,
      writeErrors: [{ index: 1 }],
      result: { matchedCount: 0, upsertedCount: 1 },
    });
  };
  const result = await ingestEvents(db, {
    sources: ['sample'],
    connectors: { sample: async () => [event, { ...event, dedupeKey: 'other' }] },
  });
  assert.equal(result.upserted, 1);
  assert.equal(result.health.sample.failed, 1);
  assert.equal(result.health.sample.status, 'partial');
});
