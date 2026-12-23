const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validate, compare, digest } = require('../scripts/rider-batch/policy');
const { submission } = require('../scripts/rider-batch/dispatch');
const { checkPreview } = require('../scripts/rider-batch/server');
const { enrichEditorialRiderBatch } = require('../services/riders/editorialRiderEnricher');

const row = {
  contest: "X Games Aspen: Women's Snowboard Street Style",
  year: 2025,
  placementNumber: 1,
  publisher: 'X Games',
  sourceUrl: 'https://www.xgames.com/events/aspen-2025/',
};
const spec = {
  slug: 'iris-pham-snowboarding',
  canonicalName: 'Iris Pham',
  primarySport: 'snowboarding',
  contestHistory: [row],
};
const batch = { batchId: 'dot-aspen', riders: [spec] };
const profile = {
  ...spec,
  _id: 'abc',
  reviewStatus: 'published',
  profileType: 'editorial',
  claimStatus: 'unclaimed',
  contestHistory: [],
};
test('PR reader pins one newly added JSON blob and rejects changed head, code or a replacement file', async () => {
  const head = 'a'.repeat(40);
  const files = [{ status: 'added', sha: 'blob', filename: 'rider-batches/dot-aspen.json' }];
  const responses = {
    'pulls/3': { head: { sha: head }, base: { ref: 'staging' }, state: 'open', changed_files: 1 },
    'pulls/3/files': files,
    [`contents/${files[0].filename}?ref=${head}`]: {
      type: 'file',
      sha: 'blob',
      size: 500,
      encoding: 'base64',
      content: Buffer.from(JSON.stringify(batch)).toString('base64'),
    },
  };
  const run = (sha) => submission('3', sha, false, async (path) => responses[path]);
  assert.deepEqual((await run(head)).payload, batch);
  await assert.rejects(run('b'.repeat(40)));
  files[0].status = 'modified';
  await assert.rejects(run(head));
  files[0].status = 'added';
  files[0].filename = 'scripts/enrich-editorial-riders.js';
  await assert.rejects(run(head));
});
test('rejects film IDs, overrides, disguised hosts and unsourced or duplicate results', () => {
  assert.equal(validate(batch), batch);
  for (const change of [
    { overrides: {} },
    { couchCredits: [] },
    { contestHistory: [row, row] },
    { contestHistory: [{ ...row, sourceUrl: 'https://xgames.com.example.org/event' }] },
    { contestHistory: [{ ...row, placementNumber: 99 }] },
    { contestHistory: [{ ...row, publisher: '' }] },
  ]) {
    assert.throws(() => validate({ ...batch, riders: [{ ...spec, ...change }] }));
  }
  const trick = {
    ...batch,
    riders: [{ ...spec, contestHistory: [{ ...row, contest: 'Street Best Trick' }] }],
  };
  assert.throws(() => validate(trick));
  assert.equal(validate(trick, true), trick);
});
test('replay is empty; conflicting labels, claims and cross-sport matches fail closed', () => {
  assert.deepEqual(compare(spec, profile).additions, [row]);
  assert.deepEqual(compare(spec, { ...profile, contestHistory: [row] }).additions, []);
  for (const change of [
    { claimStatus: 'claimed' },
    { primarySport: 'skiing' },
    { contestHistory: [{ ...row, contest: "X Games Aspen 2025 Women's Snowboard Street Style" }] },
    { contestHistory: [{ ...row, placementNumber: 2 }] },
  ])
    assert.throws(() => compare(spec, { ...profile, ...change }));
});
test('strict importer rejects partial batches, stale previews and concurrent profile changes', async () => {
  const rider = structuredClone(profile);
  let writes = 0;
  const db = {
    collection: () => ({
      find: () => ({ toArray: async () => [rider] }),
      updateOne: async (filter) => {
        writes++;
        assert.equal(filter.claimStatus, 'unclaimed');
        assert.deepEqual(filter.contestHistory, []);
        return { matchedCount: 0 };
      },
    }),
  };
  const opts = {
    db,
    payload: batch,
    databaseName: 'TrickList2Staging',
    strictContestBatch: true,
    client: { startSession: () => ({ withTransaction: (fn) => fn(), endSession: async () => {} }) },
  };
  const preview = await enrichEditorialRiderBatch(opts);
  assert.equal(preview.payloadHash, digest(batch));
  checkPreview(preview, [compare(spec, profile)]);
  assert.throws(() => checkPreview(preview, [{ slug: spec.slug, identity: 'abc', additions: [] }]));
  const apply = { ...opts, apply: true, dryRunEvidence: preview };
  rider.contestHistory = [{ ...row, year: 2024 }];
  await assert.rejects(enrichEditorialRiderBatch(apply), /preview changed/);
  rider.contestHistory = [];
  await assert.rejects(
    enrichEditorialRiderBatch({
      ...opts,
      payload: { ...batch, riders: [spec, { ...spec, slug: 'missing' }] },
    }),
    /Unexpected rider/,
  );
  assert.equal(writes, 0);
  await assert.rejects(enrichEditorialRiderBatch(apply), /changed during import/);
  assert.equal(writes, 1);
});
