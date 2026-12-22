const { test } = require('node:test');
const assert = require('node:assert/strict');
const { score, summarize } = require('../scripts/compare-kaori');
const cases = require('../kaori-rag/answer-cases.json');
const { searchEvents } = require('../kaori-tools');
const { shouldForceEventSearch } = require('../kaori-ai-response');
const { performanceContext } = require('../services/performanceContext');
const { ObjectId } = require('mongodb');
const { discover, extract, classify, sources } = require('../scripts/discover-contests');

test('a withdrawn landing cannot be cited from a rider or spot match', async () => {
  const riderId = new ObjectId(),
    spotId = new ObjectId();
  const db = {
    collection: (name) => ({
      find: (filter) => {
        let rows = [];
        if (name === 'riders' && filter.$or[0].canonicalName.test('Alex Example'))
          rows = [{ _id: riderId, canonicalName: 'Alex Example' }];
        if (name === 'spots' && filter.name.test('City High School')) rows = [{ _id: spotId }];
        if (name === 'trick_performances') {
          assert.equal(filter.reviewStatus, 'verified');
          assert.equal(filter.riderId, riderId);
          assert.deepEqual(filter.spotId.$in, [spotId]);
        }
        return {
          sort() {
            return this;
          },
          limit() {
            return this;
          },
          async toArray() {
            return rows;
          },
        };
      },
    }),
  };
  const context = await performanceContext(db, 'What did Alex Example land at City High School?');
  assert.match(context, /cannot confirm/);
  assert.doesNotMatch(context, /youtube/);
  assert.equal(
    shouldForceEventSearch([{ role: 'user', content: 'Who won X Games in 2019?' }]),
    false,
  );
});

test('a correct trick without the reviewed timestamp is not a complete answer', () => {
  const item = cases.find((x) => x.id === 'merlino');
  const missed = score(item, `Switch ollie ${item.links[0].replace('55s', '550s')}`);
  assert.deepEqual(missed, { facts: [true], links: [false], complete: false });
  const hit = score(item, `Switch ollie [watch](${item.links[0]})`);
  assert(hit.complete);
  const [summary] = summarize(
    [hit, missed].map((s) => ({ ...s, model: 'example', calls: [], ms: 10 })),
  );
  assert.equal(summary.complete, 1);
  assert.equal(summary.allFacts, 2);
});

test('railjams match structured disciplines and event dates respect the local day', async () => {
  assert(shouldForceEventSearch([{ role: 'user', content: 'Any upcoming railjams?' }]));
  let filter;
  const db = {
    collection: () => ({
      find: (q) => {
        filter = q;
        return {
          sort: () => ({
            limit: () => ({
              toArray: async () => [
                {
                  _id: 'one',
                  startAt: new Date('2027-01-21T07:00Z'),
                  endAt: new Date('2027-01-24T06:59Z'),
                  timezone: 'America/Denver',
                  timeTba: true,
                  sourceUrl: 'https://thesnowleague.com/events/s2-park-city-2027/',
                },
              ],
            }),
          }),
        };
      },
    }),
  };
  const result = await searchEvents({ query: 'railjams' }, db);
  const term = filter.$and[2].$or.find((x) => x.disciplines).disciplines;
  assert(new RegExp(term.$regex, term.$options).test('rail-jam'));
  assert.equal(result.results[0].localEnd, 'January 23, 2027');
  assert.match(result.results[0].sourceUrl, /thesnowleague/);
});

test('discovery follows only same-origin event paths, dedupes tracking links and rejects cancellations', () => {
  const src = sources[0],
    path = '/us-en/events/red-bull-heavy-metal-boston';
  const urls = discover(
    src,
    `<a href="${path}?ref=a"></a><a href="${path}"></a><a href="https://example.org${path}"></a><a href="/us-en/events/gaming"></a>`,
  );
  assert.deepEqual(urls, [`https://www.redbull.com${path}`]);
  const row = extract(
    'redbull',
    urls[0],
    '<h1>Boston</h1><script type="application/ld+json">{"@type":"Event","eventStatus":"https://schema.org/EventCancelled"}</script>',
  );
  assert.equal(classify(row, [], '2026-12-22'), 'hold');
});

test('matched event URLs still require matching venue dates and live status', () => {
  const row = {
    url: 'https://example.org/event',
    start: '2027-01-21',
    end: '2027-01-23',
    title: 'Park City',
  };
  const doc = {
    sourceUrl: row.url,
    timezone: 'America/Denver',
    startAt: '2027-01-21T07:00Z',
    endAt: '2027-01-24T06:59Z',
    status: 'scheduled',
  };
  const run = (changes) => classify(row, [{ ...doc, ...changes }], '2026-12-22');
  assert.equal(run({}), 'listed');
  assert.equal(run({ status: 'cancelled' }), 'reconcile');
  assert.equal(run({ endAt: '2027-01-25T06:59Z' }), 'reconcile');
  assert.equal(classify(row, [], '2027-01-24'), 'past');
});
