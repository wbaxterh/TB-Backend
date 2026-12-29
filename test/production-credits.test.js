const test = require('node:test');
const assert = require('node:assert/strict');
const { publicCredits, creatorWorks, creditContext } = require('../services/productionCredits');
const registry = require('../knowledge/production-credits.json');

const video = {
  _id: '6b254c33fe22cfd6701a7121',
  type: 'edit',
  title: 'Lil Juice',
  slug: 'cult-crew-lil-juice-el-toro',
  isPublished: true,
  watchOptions: [
    {
      isOfficialPublisher: true,
      access: 'free',
      url: 'https://www.youtube.com/watch?v=hpOFOVA-eaQ',
      embedUrl: 'https://www.youtube.com/embed/hpOFOVA-eaQ',
    },
  ],
};
const db = { collection: () => ({ find: () => ({ toArray: async () => [video] }) }) };

test('publisher credits need the exact public cut and never follow a new upload', () => {
  assert.equal(publicCredits(video).length, 4);
  for (const change of [
    { _id: 'other' },
    { isPublished: false },
    { type: 'trailer' },
    { availabilityStatus: 'unavailable' },
    { watchOptions: [] },
  ]) {
    assert.deepEqual(publicCredits({ ...video, ...change }), []);
  }
  for (const change of [
    { access: 'parts_or_trailer' },
    { isOfficialPublisher: false },
    { url: 'replacement' },
    { embedUrl: 'replacement' },
  ]) {
    assert.deepEqual(
      publicCredits({ ...video, watchOptions: [{ ...video.watchOptions[0], ...change }] }),
      [],
    );
  }
});

test('editorial creator pages do not combine aliases or disclose other roles', async () => {
  const rows = await creatorWorks(db, 'chris-eiland-bmx');
  assert.deepEqual(
    rows.map((row) => [row.name, row.role]),
    [['Chris Eiland', 'Photography']],
  );
  assert.deepEqual(await creatorWorks({}, 'chris-eiland'), []);
  assert.equal(await creditContext({}, 'What did Justin Gautreau land?'), '');
  assert.match(await creditContext(db, 'Who filmed Lil Juice at El Toro?'), /VEESH/);
});

test('a stable creator slug always names the same credited person', () => {
  const names = new Map();
  for (const row of registry) {
    assert.match(row.reviewedOn, /^\d{4}-\d{2}-\d{2}$/);
    for (const { name, slug, role } of row.credits) {
      assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
      assert.ok(name && role);
      if (names.has(slug)) assert.equal(names.get(slug), name);
      names.set(slug, name);
    }
  }
});
