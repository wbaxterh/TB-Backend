const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const express = require('express');
const performances = require('../routes/performances');

test('all four directions require current visibility, credit and the same reviewed upload', async (t) => {
  const row = {
    _id: new ObjectId(),
    reviewStatus: 'verified',
    verifiedAt: new Date(),
    startSeconds: 10,
    videoId: 'abcdefghijk',
    sourceUrl: 'https://example.org/report',
    notes: 'internal',
  };
  for (const key of ['trick', 'rider', 'film', 'spot']) row[`${key}Id`] = new ObjectId();
  const { validate } = require('../schemas');
  assert.equal(validate('trick_performances', row).valid, true);
  assert.equal(
    validate('trick_performances', { ...row, riderId: String(row.riderId) }).valid,
    false,
  );
  const option = {
    access: 'free',
    isOfficialPublisher: true,
    embedUrl: 'https://www.youtube.com/embed/abcdefghijk',
    url: 'https://www.youtube.com/watch?v=abcdefghijk',
  };
  const credit = { filmId: String(row.filmId), role: 'rider' };
  const docs = {
    trick_performances: row,
    trickipedia: { _id: row.trickId, category: 'Skateboarding', url: 'kickflip', name: 'Kickflip' },
    spots: { _id: row.spotId, approvalStatus: 'approved', isPublic: true, name: 'Steps' },
    riders: {
      _id: row.riderId,
      reviewStatus: 'published',
      primarySport: 'skateboarding',
      couchCredits: [credit],
    },
    couch_videos: {
      _id: row.filmId,
      isPublished: true,
      type: 'film',
      sportTypes: ['skateboarding'],
      duration: 20,
      watchOptions: [option],
    },
  };
  const db = {
    collection(name) {
      return {
        find(filter, { projection } = {}) {
          const doc = docs[name];
          const ok = Object.entries(filter).every(([k, v]) =>
            v.$in ? v.$in.includes(doc[k]) : String(v) === String(doc[k]),
          );
          return {
            sort() {
              return this;
            },
            limit() {
              return this;
            },
            async toArray() {
              return ok
                ? [
                    Object.fromEntries(
                      Object.entries(doc).filter(
                        ([k]) => !projection || k === '_id' || projection[k],
                      ),
                    ),
                  ]
                : [];
            },
          };
        },
      };
    },
  };
  const app = express();
  app.use(performances(db));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const get = (kind) =>
    fetch(`http://127.0.0.1:${server.address().port}/${kind}/${row[`${kind}Id`]}`);
  for (const kind of ['spot', 'rider', 'film', 'trick']) {
    const response = await get(kind);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const items = await response.json();
    assert.deepEqual(
      items.map((item) => item.id),
      [String(row._id)],
    );
    assert.equal(items[0].notes, undefined);
    assert.equal(items[0].rider.couchCredits, undefined);
  }
  row.stance = 'switch';
  const [switched] = await (await get('film')).json();
  assert.equal(switched.trick.name, 'Switch Kickflip');
  assert.equal(switched.trick.url, 'kickflip');
  for (const [doc, key, value] of [
    [row, 'stance', 'unreviewed'],
    [row, 'reviewStatus', 'draft'],
    [docs.spots, 'isPublic', false],
    [docs.spots, 'approvalStatus', 'pending'],
    [docs.riders, 'reviewStatus', 'draft'],
    [credit, 'role', 'filmer'],
    [docs.couch_videos, 'isPublished', false],
    [option, 'access', 'parts_or_trailer'],
    [row, 'videoId', '12345678901'],
    [row, 'startSeconds', 20],
  ]) {
    const before = doc[key];
    doc[key] = value;
    assert.deepEqual(await (await get('trick')).json(), [], key);
    doc[key] = before;
  }
  const video = docs.couch_videos;
  Object.assign(video, { type: 'edit', slug: 'short-edit', availabilityStatus: 'available' });
  docs.spots.sportTypes = ['bmx'];
  assert.deepEqual(await (await get('spot')).json(), []);
  docs.spots.sportTypes = ['skateboarding'];
  assert.equal((await (await get('spot')).json())[0].trick.name, 'Switch Kickflip');
  for (const [doc, key, value] of [
    [video, 'type', 'trailer'],
    [video, 'slug', null],
    [video, 'availabilityStatus', 'unavailable'],
    [option, 'isOfficialPublisher', false],
    [credit, 'role', 'filmer'],
  ]) {
    const before = doc[key];
    doc[key] = value;
    assert.deepEqual(await (await get('rider')).json(), [], key);
    doc[key] = before;
  }
  video.type = 'film';
  delete docs.spots.sportTypes;
  const landings = async () => {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/film/${row.filmId}?include=landings`,
    );
    return response.json();
  };
  delete row.stance;
  row.entry = 'nollie';
  assert.equal(validate('trick_performances', row).valid, true);
  const [nollie] = await landings();
  assert.equal(nollie.trick.name, 'Nollie Kickflip');
  assert.equal(nollie.trick.url, 'kickflip');
  assert.equal(nollie.trick._id, String(row.trickId));
  row.stance = 'switch';
  assert.deepEqual(await landings(), []);
  delete row.stance;
  row.entry = 'unknown';
  assert.deepEqual(await landings(), []);
  delete row.entry;
  row.trickId = null;
  assert.deepEqual(await landings(), []);
  row.discipline = 'stair-gap';
  assert.deepEqual(await landings(), []);
  docs.spots.sportTypes = ['skateboarding'];
  row.performedOn = '2024-06-23';
  docs.couch_videos.watchOptions.unshift({ access: 'free', url: 'https://example.org/other' });
  assert.equal(validate('trick_performances', row).valid, true);
  assert.deepEqual(await (await get('film')).json(), []);
  const [gap] = await landings();
  assert.equal(gap.trick, null);
  assert.equal(gap.landing, 'Stair gap');
  assert.equal(gap.performedOn, '2024-06-23');
  row.performedOn = '2024-02-30';
  assert.equal((await landings())[0].performedOn, undefined);
  for (const [doc, key, value] of [
    [row, 'stance', 'switch'],
    [row, 'entry', 'nollie'],
    [row, 'trickId', docs.trickipedia._id],
    [docs.spots, 'sportTypes', ['scooter']],
    [docs.spots, 'sportTypes', 'skateboarding'],
    [docs.spots, 'isPublic', false],
    [option, 'isOfficialPublisher', false],
  ]) {
    const before = doc[key];
    doc[key] = value;
    assert.deepEqual(await landings(), [], key);
    if (before === undefined) delete doc[key];
    else doc[key] = before;
  }
  credit.role = 'interviewee';
  assert.deepEqual(await landings(), []);
});
