const { ObjectId } = require('mongodb');

const PUBLIC_SPOT = Object.freeze({ approvalStatus: 'approved', isPublic: true });
const PUBLIC_RIDER = Object.freeze({ reviewStatus: 'published' });
const PUBLIC_FILM = Object.freeze({ isPublished: true, type: 'film' });
const PUBLIC_ARTICLE = Object.freeze({ reviewStatus: 'approved' });

function canReadSpot(spot, requester) {
  if (!spot) return false;
  return (
    (spot.approvalStatus === PUBLIC_SPOT.approvalStatus && spot.isPublic === true) ||
    requester?.role === 'admin' ||
    Boolean(requester?.userId && spot.userId && String(spot.userId) === String(requester.userId))
  );
}

// Cached chunks may outlive a withdrawal. Check the current source before returning them.
async function visibleResults(db, results) {
  const sources = {
    spot: ['spots', PUBLIC_SPOT],
    rider: ['riders', PUBLIC_RIDER],
    film: ['couch_videos', PUBLIC_FILM],
    external_article: ['knowledge_source_items', PUBLIC_ARTICLE],
    event: ['events', {}],
    trick: ['trickipedia', {}],
  };
  const allowed = new Set();
  await Promise.all(
    Object.entries(sources).map(async ([type, [collection, query]]) => {
      const ids = results
        .filter((item) => item.sourceType === type && ObjectId.isValid(item.sourceId))
        .map((item) => new ObjectId(item.sourceId));
      if (!ids.length) return;
      const rows = await db
        .collection(collection)
        .find({ ...query, _id: { $in: ids } })
        .project({ _id: 1 })
        .toArray();
      for (const row of rows) allowed.add(`${type}:${row._id}`);
    }),
  );
  return results.filter((item) => allowed.has(`${item.sourceType}:${item.sourceId}`));
}

module.exports = {
  PUBLIC_SPOT,
  PUBLIC_RIDER,
  PUBLIC_FILM,
  PUBLIC_ARTICLE,
  canReadSpot,
  visibleResults,
};
