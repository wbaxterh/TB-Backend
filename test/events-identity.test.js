const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ingestEvents } = require('../services/events/ingest');

test('official replay preserves revised identities without blocking other editions', async () => {
  const rows = [];
  const collection = {
    async createIndex() {},
    find({ $or }) {
      return {
        limit(n) {
          return {
            async toArray() {
              return rows
                .filter((row) =>
                  $or.some((term) =>
                    Object.entries(term).every(([key, value]) => row[key] === value),
                  ),
                )
                .slice(0, n);
            },
          };
        },
      };
    },
    async updateOne({ dedupeKey }, { $set }) {
      const existing = rows.find((row) => row.dedupeKey === dedupeKey);
      if (existing) Object.assign(existing, $set);
      else rows.push({ ...$set });
    },
  };
  const run = () => ingestEvents({ collection: () => collection }, { sources: ['official'] });
  const first = await run();
  assert.ok(first.upserted > 2);
  rows[0].dedupeKey = 'corrected-date-and-venue';
  rows[0].title = 'Reviewed title';
  rows[1].slug = 'preserve-this-link';
  const revised = structuredClone(rows.slice(0, 2));
  for (let i = 0; i < 2; i++) {
    const result = await run();
    assert.equal(result.held.length, 2);
    assert.equal(result.upserted, first.upserted - 2);
    assert.equal(rows.length, first.fetched);
    assert.deepEqual(rows.slice(0, 2), revised);
  }
});
