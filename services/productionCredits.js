const { ObjectId } = require('mongodb');
const registry = require('../knowledge/production-credits.json');

function publicCredits(video) {
  if (
    video?.isPublished !== true ||
    !['film', 'edit'].includes(video.type) ||
    video.availabilityStatus === 'unavailable' ||
    !video.slug ||
    !video.title
  )
    return [];
  const row = registry.find((entry) => entry.filmId === String(video._id));
  if (!row) return [];
  const sourceUrl = `https://www.youtube.com/watch?v=${row.videoId}`;
  const eligible = video.watchOptions?.some(
    (option) =>
      option?.isOfficialPublisher === true &&
      option.access === 'free' &&
      option.url === sourceUrl &&
      option.embedUrl === `https://www.youtube.com/embed/${row.videoId}`,
  );
  if (!eligible) return [];
  return row.credits.map((credit) => ({
    ...credit,
    sourceUrl,
    publisher: row.publisher,
    reviewedOn: row.reviewedOn,
  }));
}

async function works(db, entries) {
  if (!entries.length) return [];
  const videos = await db
    .collection('couch_videos')
    .find(
      {
        _id: { $in: entries.map((entry) => new ObjectId(entry.filmId)) },
        isPublished: true,
        type: { $in: ['film', 'edit'] },
      },
      {
        projection: {
          slug: 1,
          title: 1,
          type: 1,
          releaseYear: 1,
          isPublished: 1,
          availabilityStatus: 1,
          watchOptions: 1,
        },
      },
    )
    .toArray();
  return videos.flatMap((video) =>
    publicCredits(video).map((credit) => ({
      ...credit,
      title: video.title,
      filmSlug: video.slug,
      releaseYear: video.releaseYear,
    })),
  );
}

async function creatorWorks(db, slug) {
  const entries = registry.filter((entry) => entry.credits.some((credit) => credit.slug === slug));
  return (await works(db, entries)).filter((credit) => credit.slug === slug);
}

async function creditContext(db, message) {
  if (!db || process.env.KAORI_RAG_ENABLED === 'false') return '';
  const text = ` ${String(message)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')} `;
  if (
    !/\b(filmed|filmer|filming|shot|photography|photographer|photos|credits?|made|directed|camera)\b/.test(
      text,
    )
  )
    return '';
  const entries = registry.filter((entry) =>
    entry.subjects.some((subject) => text.includes(` ${subject} `)),
  );
  if (!entries.length) return '';
  const credits = await works(db, entries);
  if (!credits.length)
    return 'No current production credits available for this work. Do not guess.';
  return `Publisher credits for the listed works only. Cite sourceUrl. Never infer a specific shot, real identity, or camera role from a general film credit. Match the requested work before answering.\n${JSON.stringify(credits)}`;
}

module.exports = { publicCredits, creatorWorks, creditContext };
