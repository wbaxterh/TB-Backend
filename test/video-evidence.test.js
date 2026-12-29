const { test } = require('node:test');
const assert = require('node:assert/strict');
const { evidence, resolve } = require('../scripts/review-video-evidence');
const note = require('../knowledge/video-evidence.json').find(
  (item) => item.id === 'merlino-el-toro-switch-ollie',
);
const lead = {
  id: note.lead,
  contentHash: note.revision,
  videoId: 'HkQeMZ08Rzs',
  chapterSeconds: 802,
  nextMarker: 878,
  sport: 'skateboarding',
  candidateSpot: { id: 'spot', name: '20 Stair' },
};
const spot = {
  _id: 'spot',
  name: '20 Stair',
  isPublic: true,
  approvalStatus: 'approved',
  sportTypes: ['skateboarding'],
};
const rider = {
  _id: 'r',
  primarySport: 'skateboarding',
  canonicalName: 'Nick Merlino',
  couchCredits: [{ filmId: 'f', role: 'rider' }],
};
const trick = { _id: 't', category: 'Skateboarding', name: 'Ollie' };
const option = {
  url: `https://www.youtube.com/watch?v=${note.clip.videoId}`,
  embedUrl: `https://www.youtube.com/embed/${note.clip.videoId}`,
  access: 'free',
  isOfficialPublisher: true,
};
const film = {
  _id: 'f',
  sportTypes: ['skateboarding'],
  isPublished: true,
  duration: 85,
  watchOptions: [option],
};
const data = { riders: [rider], tricks: [trick], films: [film] };
async function request(url) {
  if (url.includes('/oembed'))
    return {
      title: note.clip.title,
      author_name: note.clip.name,
      author_url: note.clip.channelUrl,
    };
  if (url.includes('/trickipedia')) return [trick];
  if (url.includes('/spots/')) return spot;
  if (url.includes('/films')) return { films: [film], page: 1, pages: 1, total: 1 };
  if (url.includes('/videos?type=edit')) return [];
  if (url.includes('/riders/')) return { items: [rider], page: 1, pages: 1, total: 1 };
  throw new Error('Unexpected request');
}
test('even a fully matched clip stays in review and never inherits the interview time', async () => {
  const report = await evidence({ leads: [lead], held: [] }, [note], request);
  assert.deepEqual(report.failures, []);
  const [row] = report.rows;
  assert.equal(row.decision, 'needs_editorial_review');
  assert.equal(row.stance, 'switch');
  assert.equal(row.trickId, 't');
  assert.match(row.citation, /HkQeMZ08Rzs&t=842s$/);
  assert.match(row.clipUrl, /dUEjtGv2jz0&t=55s$/);
  assert.deepEqual(report, await evidence({ leads: [lead], held: [] }, [note], request));
});
test('archive links resolve the upload but cannot certify a landing or supply a second source', async () => {
  const source = {
    ...lead,
    videoId: note.clip.videoId,
    chapterSource: 'archive-link',
    chapterSeconds: 55,
    sourceUrl: option.url + '&t=55s',
    referenceUrl: 'https://example.org/history',
  };
  const cue = { ...note, kind: 'archive-link', seconds: 55, clip: undefined };
  const {
    rows: [row],
  } = await evidence({ leads: [source], held: [] }, [cue], request);
  assert.equal(row.filmId, film._id);
  assert.equal(row.clipUrl, null);
  assert.equal(row.archiveUrl, source.referenceUrl);
  assert.equal(row.reviewCue, source.sourceUrl);
  assert.deepEqual(row.holds, ['continuous_playback_required']);
  assert.equal(row.decision, 'hold');
  assert.equal(row.reportedPerformedOn, undefined);
});

test('alternate chapters stay attached to one claim and fail closed on an obstacle change', async () => {
  const alternate = {
    ...lead,
    id: 'other',
    videoId: 'tVOsnyo5ZUM',
    sourceUrl: 'https://www.youtube.com/watch?v=tVOsnyo5ZUM&t=513s',
  };
  const input = { leads: [lead, alternate], held: [] };
  const notes = [{ ...note, alternate: { lead: alternate.id, revision: alternate.contentHash } }];
  const report = await evidence(input, notes, request);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].decision, 'hold');
  assert.equal(report.rows[0].alternateCue, alternate.sourceUrl);
  assert.deepEqual(report.remaining, []);
  alternate.candidateSpot = { id: 'other-obstacle' };
  assert.equal((await evidence(input, notes, request)).rows.length, 0);
});

test('two sessions on one upload keep independent date citations and entries', async () => {
  const run = (date, seconds, entry) => ({
    ...note,
    id: `session-${seconds}`,
    stance: undefined,
    entry,
    clip: { ...note.clip, seconds, dateCard: { seconds: seconds - 2, performedOn: date } },
  });
  const first = run('2017-08-16', 17);
  const second = run('2018-03-18', 70, 'nollie');
  const result = await evidence({ leads: [lead], held: [] }, [first, second], request);
  assert.deepEqual(
    result.rows.map((x) => [
      x.filmId,
      x.entry,
      x.reportedPerformedOn,
      x.dateCitation.split('&t=')[1],
    ]),
    [
      ['f', undefined, '2017-08-16', '15s'],
      ['f', 'nollie', '2018-03-18', '68s'],
    ],
  );
  first.clip.dateCard.seconds = 17;
  second.clip.dateCard.performedOn = '2018-02-30';
  const invalid = await evidence(
    { leads: [lead], held: [] },
    [first, second, { ...note, entry: 'nollie' }],
    request,
  );
  assert.equal(invalid.failures.length, 3);
  assert.deepEqual(invalid.rows, []);
});
test('official edits resolve separately from full films and cannot be substituted by trailers', async () => {
  const edit = { ...film, type: 'edit', slug: 'magnified', availabilityStatus: 'available' };
  const run = () =>
    evidence({ leads: [lead], held: [] }, [note], async (url) => {
      if (url.includes('/films')) return { films: [], page: 1, pages: 0, total: 0 };
      if (url.includes('/videos?type=edit')) return [edit];
      return request(url);
    });
  assert.equal((await run()).rows[0].filmId, film._id);
  edit.watchOptions = [{ ...option, access: 'parts_or_trailer' }];
  assert.deepEqual((await run()).rows[0].holds, ['missing_official_cut']);
});
test('roster-only evidence can suggest an identity but cannot resolve a performance', () => {
  const roster = { ...film, riders: [note.rider], watchOptions: [] };
  const row = resolve(
    note,
    lead,
    { ...data, riders: [], films: [roster, { ...roster, _id: 'other', sportTypes: ['bmx'] }] },
    spot,
  );
  assert.deepEqual(
    row.rosterLeads.map((x) => x.filmId),
    ['f'],
  );
  assert.equal(row.filmId, null);
  assert.equal(row.riderId, null);
  assert.deepEqual(row.holds, ['missing_rider', 'missing_official_cut']);
});
test('hold same-sport ambiguity, wrong sports, unofficial copies and missing credit', () => {
  const check = (changes) => resolve(note, lead, { ...data, ...changes }, spot).holds;
  assert(
    check({
      riders: [rider, { ...rider, _id: 'r2', canonicalName: 'Other', aliases: [note.rider] }],
    }).includes('ambiguous_rider'),
  );
  assert(check({ tricks: [{ ...trick, category: 'BMX' }] }).includes('missing_trick'));
  assert(check({ riders: [{ ...rider, couchCredits: [] }] }).includes('missing_rider_credit'));
  for (const change of [
    { isOfficialPublisher: false },
    { url: 'https://www.youtube.com/watch?v=other' },
  ]) {
    assert(
      check({ films: [{ ...film, watchOptions: [{ ...option, ...change }] }] }).includes(
        'missing_official_cut',
      ),
    );
  }
  assert.throws(() => resolve(note, lead, data, { ...spot, isPublic: false }));
  assert(
    resolve(note, lead, data, { ...spot, sportTypes: ['bmx'] }).holds.includes('spot_sport_review'),
  );
});
test('stale citations, boundary crossings and failed lookups cannot produce evidence rows', async () => {
  for (const change of [{ revision: 'old' }, { seconds: 878 }, { seconds: 801 }, {}]) {
    const result = await evidence(
      { leads: [lead], held: [] },
      [{ ...note, ...change }],
      async () => {
        throw new Error('Unavailable');
      },
    );
    assert.equal(result.status, 'incomplete');
    assert.equal(result.rows.length, 0);
    assert.deepEqual(result.remaining, [lead]);
    if (Object.keys(change).length) assert.notEqual(result.failures[0].reason, 'Unavailable');
  }
  await assert.rejects(evidence({ leads: [lead], held: [] }, [note, note], request), /Repeated/);
});
