const express = require('express');
const { ObjectId } = require('mongodb');
const { PUBLIC_RIDER, PUBLIC_SPOT, PUBLIC_FILM } = require('../services/publicKnowledge');

const catalogs = {
  trick: ['trickipedia', {}, { name: 1, url: 1, category: 1 }],
  rider: ['riders', PUBLIC_RIDER, { canonicalName: 1, slug: 1, primarySport: 1, couchCredits: 1 }],
  film: [
    'couch_videos',
    { ...PUBLIC_FILM, type: { $in: ['film', 'edit'] } },
    {
      type: 1,
      title: 1,
      slug: 1,
      duration: 1,
      watchOptions: 1,
      availabilityStatus: 1,
      sportTypes: 1,
    },
  ],
  spot: ['spots', PUBLIC_SPOT, { name: 1, state: 1, city: 1, sportTypes: 1 }],
};

// A timestamp belongs to a specific cut. Never transfer it to a replacement or trailer.
function present(row, { trick, rider, film, spot }, includeLandings) {
  if (!rider || !film || !spot) return null;
  if (
    film.type === 'edit' &&
    (!film.slug ||
      film.availabilityStatus !== 'available' ||
      !Array.isArray(spot.sportTypes) ||
      !spot.sportTypes.includes(rider.primarySport))
  )
    return null;
  // A missing trick lookup must never turn a withdrawn trick into a standalone gap.
  const gap = row.discipline === 'stair-gap';
  if (gap) {
    if (
      !includeLandings ||
      row.trickId !== null ||
      row.stance !== undefined ||
      !Array.isArray(spot.sportTypes) ||
      !spot.sportTypes.includes(rider.primarySport)
    )
      return null;
  } else if (
    row.discipline !== undefined ||
    !trick ||
    trick.category?.toLowerCase() !== rider.primarySport
  ) {
    return null;
  }
  if (row.stance !== undefined && row.stance !== 'switch') return null;
  if (
    row.entry !== undefined &&
    (row.entry !== 'nollie' ||
      gap ||
      row.stance !== undefined ||
      rider.primarySport !== 'skateboarding')
  )
    return null;
  const prefix = row.entry === 'nollie' ? 'Nollie' : row.stance === 'switch' ? 'Switch' : null;
  const { videoId, startSeconds, sourceUrl, verifiedAt } = row;
  if (
    !/^[\w-]{11}$/.test(videoId) ||
    !Number.isInteger(startSeconds) ||
    startSeconds < 0 ||
    !(startSeconds < film.duration) ||
    film.availabilityStatus === 'unavailable' ||
    !(verifiedAt instanceof Date) ||
    !/^https:\/\/[a-z0-9.-]+\//i.test(sourceUrl)
  )
    return null;
  if (!film.sportTypes?.includes(rider.primarySport)) return null;
  if (!rider.couchCredits?.some((c) => String(c.filmId) === String(film._id) && c.role === 'rider'))
    return null;
  if (
    !film.watchOptions?.some(
      (option) =>
        option?.access === 'free' &&
        option.isOfficialPublisher === true &&
        option.embedUrl === `https://www.youtube.com/embed/${videoId}` &&
        option.url === `https://www.youtube.com/watch?v=${videoId}`,
    )
  )
    return null;
  return {
    id: row._id,
    startSeconds,
    videoId,
    sourceUrl,
    verifiedAt,
    ...(typeof row.performedOn === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(row.performedOn) &&
    Number.isFinite(Date.parse(row.performedOn)) &&
    new Date(row.performedOn).toISOString().startsWith(row.performedOn)
      ? { performedOn: row.performedOn }
      : {}),
    ...(gap
      ? { trick: null, landing: 'Stair gap', sport: rider.primarySport }
      : { trick: prefix ? { ...trick, name: `${prefix} ${trick.name}` } : trick }),
    spot: { _id: spot._id, name: spot.name, state: spot.state, city: spot.city },
    rider: { slug: rider.slug, name: rider.canonicalName },
    film: { slug: film.slug, title: film.title },
  };
}

async function verifiedPerformances(db, filter, includeLandings) {
  const rows = await db
    .collection('trick_performances')
    .find({ ...filter, reviewStatus: 'verified' })
    .sort({ verifiedAt: -1, _id: 1 })
    .limit(50)
    .toArray();
  if (!rows.length) return [];
  const maps = {};
  await Promise.all(
    Object.entries(catalogs).map(async ([key, [collection, visibility, projection]]) => {
      const ids = rows.map((row) => row[`${key}Id`]).filter((value) => value instanceof ObjectId);
      const docs = await db
        .collection(collection)
        .find({ ...visibility, _id: { $in: ids } }, { projection })
        .toArray();
      maps[key] = new Map(docs.map((doc) => [String(doc._id), doc]));
    }),
  );
  const items = rows.map((row) =>
    present(
      row,
      Object.fromEntries(
        Object.keys(catalogs).map((key) => [key, maps[key].get(String(row[`${key}Id`]))]),
      ),
      includeLandings,
    ),
  );
  return items.filter(Boolean);
}

module.exports = (db) => {
  const router = express.Router();
  router.get('/:kind/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { kind, id } = req.params;
    if (!Object.hasOwn(catalogs, kind) || !/^[a-f0-9]{24}$/i.test(id)) return res.sendStatus(400);
    try {
      return res.json(
        await verifiedPerformances(
          db,
          { [`${kind}Id`]: new ObjectId(id) },
          req.query.include === 'landings',
        ),
      );
    } catch (error) {
      console.error('Performance lookup failed:', error.message);
      return res.sendStatus(503);
    }
  });
  return router;
};
module.exports.verifiedPerformances = verifiedPerformances;
