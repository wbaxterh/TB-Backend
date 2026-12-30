const { test } = require('node:test');
const assert = require('node:assert/strict');
const { review } = require('../scripts/review-video-sources');
const registry = require('../knowledge/video-sources.json');

const publisher = registry.publishers[0];
async function fixture(url) {
  if (url.includes('/oembed')) {
    const channel = registry.publishers.find((p) =>
      p.videos.some((v) => decodeURIComponent(url).endsWith(v.videoId)),
    );
    const video = channel.videos.find((v) => decodeURIComponent(url).endsWith(v.videoId));
    return { author_name: channel.name, author_url: channel.channelUrl, title: video.title };
  }
  const spot = Object.values(registry.spots).find((s) => url.endsWith(s.id));
  return { _id: spot.id, name: spot.name, isPublic: true, approvalStatus: 'approved' };
}

test('chapter links keep distinct obstacles, stable IDs and revision hashes', async () => {
  const { leads } = await review(registry, fixture);
  const interview = leads.find((x) => x.label === 'Clive Dixon Interview');
  assert.equal(interview.sourceUrl, 'https://www.youtube.com/watch?v=HkQeMZ08Rzs&t=389s');
  assert.equal(interview.candidateSpot.name, 'El Toro High School 20 Stair');
  assert.equal(
    leads.find((x) => x.chapterSeconds === 3026).candidateSpot.name,
    'El Toro Tennis Courts 22 Stair Rail',
  );
  const changed = structuredClone(registry);
  changed.publishers[0].videos[0].chapters[0].label = 'Corrected chapter';
  const replay = await review(changed, fixture);
  assert.equal(replay.leads[0].id, leads[0].id);
  assert.notEqual(replay.leads[0].contentHash, leads[0].contentHash);
  assert.deepEqual(replay.leads.slice(1), leads.slice(1));
});

test('changed channel, missing uploads and withdrawn spots are isolated and counted', async () => {
  for (const change of [
    { isPublic: false },
    { approvalStatus: 'pending' },
    { name: 'El Toro Park - Ledge' },
  ]) {
    const report = await review(registry, async (url) => {
      const row = await fixture(url);
      if (row.title === publisher.videos[0].title)
        return { ...row, author_url: 'https://www.youtube.com/@other' };
      return row._id === registry.spots['el-toro-20'].id ? { ...row, ...change } : row;
    });
    assert.equal(report.status, 'incomplete');
    assert.deepEqual(
      report.leads.map((x) => x.chapterSeconds),
      [3026],
    );
    assert.equal(
      report.held.reduce((n, x) => n + x.chapters, 0),
      registry.publishers
        .flatMap((p) => p.videos)
        .reduce((n, video) => n + video.chapters.length, 0) - 1,
    );
  }
  const failed = await review(registry, async () => {
    throw new Error('HTTP 404');
  });
  assert.equal(failed.leads.length, 0);
  assert.equal(failed.status, 'incomplete');
});

test('archive cues retain the source and do not change older revisions', async () => {
  const report = await review(registry, fixture);
  assert.deepEqual(report.held, []);
  const archive = report.leads.filter((row) => row.chapterSource === 'archive-link');
  assert.deepEqual(
    archive.map((row) => row.chapterSeconds),
    [1816, 2656],
  );
  assert.equal(archive[0].nextMarker, 2656);
  assert.match(archive[0].referenceUrl, /abdarchives-el-toro/);
  assert.equal(report.leads.find((row) => row.videoId === 'tVOsnyo5ZUM').sport, 'bmx');
  for (const note of require('../knowledge/video-evidence.json')) {
    assert.equal(report.leads.find((row) => row.id === note.lead)?.contentHash, note.revision);
  }
});

test('reject duplicate anchors before any fetch', async () => {
  const changed = structuredClone(registry);
  const chapters = changed.publishers[0].videos[0].chapters;
  chapters.push(chapters.at(-1));
  await assert.rejects(review(changed, fixture), /Invalid chapter order/);
});
