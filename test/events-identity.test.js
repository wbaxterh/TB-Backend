const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ingestEvents } = require('../services/events/ingest');

test('official replay preserves revised identities without blocking other editions', async () => {
  const rows = [];
  const collection = {
    async createIndex() {},
    find({ $or }) {
      return {
        project() {
          return {
            async toArray() {
              return rows.filter((row) =>
                $or.some((term) =>
                  Object.entries(term).every(([key, value]) => value.$in.includes(row[key])),
                ),
              );
            },
          };
        },
      };
    },
    async bulkWrite(operations) {
      let matchedCount = 0;
      for (const { updateOne } of operations) {
        const existing = rows.find((row) => row.dedupeKey === updateOne.filter.dedupeKey);
        if (existing) {
          matchedCount++;
          Object.assign(existing, updateOne.update.$set);
        } else rows.push({ ...updateOne.update.$set });
      }
      return { matchedCount, upsertedCount: operations.length - matchedCount };
    },
  };
  const db = { collection: (name) => (name === 'events' ? collection : { async insertOne() {} }) };
  const run = (dryRun = false) => ingestEvents(db, { sources: ['official'], dryRun });
  const first = await run();
  assert.ok(first.upserted > 2);
  rows[0].dedupeKey = 'corrected-date-and-venue';
  rows[0].title = 'Reviewed title';
  rows[1].slug = 'preserve-this-link';
  const revised = structuredClone(rows.slice(0, 2));
  const preview = await run(true);
  assert.equal(preview.health.official.held, 2);
  assert.equal(preview.health.official.inserted, 0);
  for (let i = 0; i < 2; i++) {
    const result = await run();
    assert.equal(result.held.length, 2);
    assert.deepEqual(result.held, preview.held);
    assert.equal(result.upserted, first.upserted - 2);
    assert.equal(rows.length, first.fetched);
    assert.deepEqual(rows.slice(0, 2), revised);
  }
});
