const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse, disciplines } = require('../scripts/squid/finals');
const { intake, candidate, batchFor } = require('../scripts/squid/intake');
const { benchmarkGaps, graphIssues } = require('../scripts/squid/health');
const url = 'https://www.xgames.com/results/?event_id=1201&discipline=1886';
const today = '2025-04-01';
const html = `<h2>X Games Aspen 2025</h2><h3>Men's Ski Big Air Podium</h3><h4>Final Results</h4>
<table><tr><th>Rank</th><th>Athlete</th></tr><tr><td>1</td><td>Test Rider</td></tr><tr><td>2</td><td>Other</td><td>DNS</td></tr></table>`;
const profile = {
  canonicalName: 'Test Rider',
  slug: 'test-rider-skiing',
  primarySport: 'skiing',
  profileType: 'editorial',
  claimStatus: 'unclaimed',
};
const row = parse(html, url, today)[0];
row.result.slug = profile.slug;
test('only exact official discipline links and single unambiguous final tables qualify', () => {
  assert.deepEqual(
    disciplines(
      `<a href="${url}"></a><a href="${url.replace('www.', 'mirror.')}"></a><a href="${url}"></a>`,
    ),
    [url],
  );
  assert.equal(parse(html, url, today).length, 1);
  for (const text of [
    html + html,
    html.replace('2025', '2024'),
    html.replace('Final Results', 'Qualifying'),
    html.replace('Big Air', 'Big Air Semifinals'),
  ])
    assert.throws(() => parse(text, url, today));
});
test('repeated candidate files yield one batch; retain disagreement and malformed rows', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'squid-inbox-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, 'xgames'));
  function save(n, rows) {
    fs.writeFileSync(
      path.join(root, `xgames/${today}-${n}.json`),
      JSON.stringify({ lane: 'xgames', candidates: rows }),
    );
  }
  save(1, [row, { ...row, status: 'approved' }]);
  save(2, [row]);
  const run = () => intake(root, today, async () => profile);
  const first = await run();
  assert.equal(first.batches.length, 1);
  assert.equal(first.problems.length, 1);
  assert.deepEqual(await run(), first);
  save(3, [{ ...row, conflicts: ['Conflicting event recap'] }]);
  assert.equal((await run()).batches.length, 0);
  save(4, [{ ...row, result: { ...row.result, placementNumber: 2 } }]);
  assert.equal((await run()).blocked.length, 2);
});
test('unresolved, claimed, existing, qualifying and mismatched profiles stay out of batches', async () => {
  for (const patch of [
    { slug: 'other' },
    { claimStatus: 'claimed' },
    { contestHistory: [{ contest: row.result.contest, year: 2025, placementNumber: 2 }] },
  ])
    await assert.rejects(
      batchFor(row, async (_, staging) => (staging ? profile : { ...profile, ...patch })),
    );
  for (const patch of [
    { stage: 'heat' },
    { contest: 'Street Quarterfinals' },
    { placementNumber: 0 },
  ]) {
    await assert.rejects(
      batchFor({ ...row, result: { ...row.result, ...patch } }, async () => profile),
    );
  }
  assert.throws(() => candidate({ ...row, sourceUrl: 'file:///a' }, 'results', today));
  assert.throws(() => candidate({ ...row, checkedDate: '2025-02-30' }, 'results', today));
});
test('gaps exclude controls, errors, coaching and expired cases and never copy prompts', () => {
  const miss = {
    id: 'dixon',
    agent: true,
    complete: false,
    answer: 'private',
    question: 'private',
  };
  const gaps = benchmarkGaps(
    {
      results: [
        miss,
        miss,
        { ...miss, id: 'park-city' },
        { ...miss, id: 'merlino', agent: false },
        { ...miss, id: 'coach-uncertainty' },
        { ...miss, id: 'gautreau', error: true },
      ],
    },
    '2027-01-21',
  );
  assert.deepEqual(
    gaps.map((g) => g.id),
    ['dixon'],
  );
  assert(!JSON.stringify(gaps).includes('private'));
});
test('fresh partial graph rebuild cannot mask stale or absent relationships', () => {
  const now = new Date();
  const rows = [
    'FEATURES_RIDER',
    'APPEARS_IN',
    'PERFORMED_AT',
    'SIMILAR_TO',
    'PREREQUISITE_OF',
    'MENTIONS_TRICK',
  ].map((relation) => ({ _id: { relation, build: 'new' }, count: 2, oldest: now }));
  assert.deepEqual(graphIssues(rows, now), []);
  rows[0]._id.build = 'old';
  rows[0].oldest = new Date(now - 31 * 3600000);
  rows.pop();
  assert.deepEqual(graphIssues(rows, now), [
    'incomplete build',
    'FEATURES_RIDER',
    'MENTIONS_TRICK',
  ]);
});
