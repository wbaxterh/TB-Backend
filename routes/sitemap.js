const express = require('express');
const { ObjectId } = require('mongodb');
const { PUBLIC_FILM, PUBLIC_RIDER, PUBLIC_SPOT } = require('../services/publicKnowledge');

const catalogs = {
  films: ['couch_videos', PUBLIC_FILM],
  riders: ['riders', PUBLIC_RIDER],
  shops: ['shops', { status: 'published' }],
  spots: ['spots', PUBLIC_SPOT],
};
const PAGE_SIZE = 1000;

module.exports = (db) => {
  const router = express.Router();
  router.get('/:catalog', async (req, res) => {
    const { catalog } = req.params;
    const { after } = req.query;
    if (!Object.hasOwn(catalogs, catalog)) return res.sendStatus(404);
    if (after !== undefined && (typeof after !== 'string' || !/^[a-f0-9]{24}$/i.test(after))) {
      return res.status(400).json({ error: 'Invalid cursor' });
    }
    const [collection, visibility] = catalogs[catalog];
    const filter = { ...visibility };
    if (after) filter._id = { $gt: new ObjectId(after) };
    const projection = catalog === 'spots' ? { name: 1, state: 1 } : { slug: 1 };
    try {
      const items = await db
        .collection(collection)
        .find(filter)
        .project({ ...projection, updatedAt: 1 })
        .sort({ _id: 1 })
        .limit(PAGE_SIZE + 1)
        .toArray();
      const more = items.length > PAGE_SIZE;
      if (more) items.pop();
      res.set('Cache-Control', 'no-store');
      return res.json({ items, nextCursor: more ? String(items.at(-1)._id) : null });
    } catch (error) {
      console.error('Sitemap query failed:', catalog, error.message);
      return res.sendStatus(503);
    }
  });
  return router;
};
