// Public metadata only. No database connection or public RAG writes.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const registry = require('../knowledge/video-sources.json');

async function get(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function validate(sources) {
  const ids = new Set();
  for (const publisher of sources.publishers) {
    assert.equal(publisher.scope, 'public-metadata-only');
    for (const video of publisher.videos) {
      assert(
        /^[\w-]{11}$/.test(video.videoId) && !ids.has(video.videoId),
        'Invalid or repeated upload',
      );
      ids.add(video.videoId);
      let last = -1;
      assert(video.chapters.length);
      for (const chapter of video.chapters) {
        assert(
          Number.isSafeInteger(chapter.seconds) && chapter.seconds > last,
          'Invalid chapter order',
        );
        last = chapter.seconds;
        assert(
          chapter.label.trim() && /^[a-f\d]{24}$/.test(sources.spots[chapter.spot]?.id),
          'Unknown spot or missing label',
        );
      }
    }
  }
  assert(ids.size, 'Empty registry');
}

async function checkUpload(request, url, publisher, video) {
  const info = await request(
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`,
  );
  if (
    info.author_url !== publisher.channelUrl ||
    info.author_name !== publisher.name ||
    info.title !== video.title
  ) {
    throw new Error('Review changed publisher or title');
  }
}

async function publicSpotName(request, id) {
  try {
    const live = await request(`https://api.thetrickbook.com/api/spots/${id}`);
    return live._id === id && live.isPublic === true && live.approvalStatus === 'approved'
      ? live.name
      : null;
  } catch {
    return null;
  }
}

async function review(sources = registry, request = get) {
  validate(sources);
  const spots = new Map();
  const leads = [];
  const held = [];
  const uploads = sources.publishers.flatMap((publisher) =>
    publisher.videos.map((video) => ({ publisher, video })),
  );
  for (const { publisher, video } of uploads) {
    const url = `https://www.youtube.com/watch?v=${video.videoId}`;
    try {
      await checkUpload(request, url, publisher, video);
    } catch (error) {
      held.push({
        videoId: video.videoId,
        reason: error.message,
        chapters: video.chapters.length,
      });
      continue;
    }
    for (const [index, chapter] of video.chapters.entries()) {
      const spot = sources.spots[chapter.spot];
      if (!spots.has(spot.id)) {
        spots.set(spot.id, await publicSpotName(request, spot.id));
      }
      const id = `youtube:${video.videoId}:${chapter.seconds}`;
      if (!spot.name || spots.get(spot.id) !== spot.name) {
        held.push({ id, reason: 'Spot unavailable, changed or not public', chapters: 1 });
        continue;
      }
      const lead = {
        id,
        publisher: publisher.name,
        channelUrl: publisher.channelUrl,
        series: publisher.series,
        sport: chapter.sport ?? publisher.sport,
        scope: publisher.scope,
        videoId: video.videoId,
        title: video.title,
        publishedOn: video.publishedOn,
        chapterSource: chapter.chapterSource ?? video.chapterSource,
        ...(video.referenceUrl ? { referenceUrl: video.referenceUrl } : {}),
        label: chapter.label,
        chapterSeconds: chapter.seconds,
        sourceUrl: `${url}&t=${chapter.seconds}s`,
        candidateSpot: spot,
      };
      leads.push({
        ...lead,
        nextMarker: video.chapters[index + 1]?.seconds,
        contentHash: createHash('sha256').update(JSON.stringify(lead)).digest('hex'),
      });
    }
  }
  return {
    checkedAt: new Date().toISOString(),
    status: held.length ? 'incomplete' : 'needs_review',
    leads,
    held,
  };
}

if (require.main === module) {
  review()
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (report.held.length) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
module.exports = { review, get, checkUpload };
