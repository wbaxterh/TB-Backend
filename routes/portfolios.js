const express = require('express');
const { ObjectId } = require('mongodb');
const auth = require('../middleware/auth');
const { blockedPair } = require('./riderSafety');
const { generateSignedUrl, config } = require('../services/bunnyStream');

const roles = ['Riding', 'Filming', 'Photography', 'Editing'];
const validId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
const visible = {
  network: true,
  isBot: { $ne: true },
  'privacy.discoverable': { $ne: false },
  'privacy.showActivity': { $ne: false },
};
const fields = {
  userId: 1,
  status: 1,
  visibility: 1,
  mediaType: 1,
  imageUrls: 1,
  bunnyVideoId: 1,
  aspectRatio: 1,
  createdAt: 1,
};

function ageEligible(user) {
  const age = user.riderProfile?.age;
  if (age == null || age === '') return true;
  return (
    ['string', 'number'].includes(typeof age) &&
    Number.isInteger(Number(age)) &&
    Number(age) >= 18 &&
    Number(age) <= 120
  );
}

function sample(post) {
  const base = { _id: String(post._id), mediaType: post.mediaType, createdAt: post.createdAt };
  const image = post.imageUrls?.[0];
  if (
    post.mediaType === 'image' &&
    typeof image === 'string' &&
    /^https:\/\/trickbook\.s3\.amazonaws\.com\/feed\/[\w-]+\.(jpe?g|png|webp|avif)$/i.test(image)
  ) {
    return { ...base, image };
  }
  if (
    post.mediaType !== 'video' ||
    typeof post.bunnyVideoId !== 'string' ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(post.bunnyVideoId)
  )
    return null;
  if (
    !config.cdnHostname ||
    !(process.env.BUNNY_STREAM_TOKEN_KEY || process.env.BUNNY_LIBRARY_API_KEY)
  )
    return null;
  return {
    ...base,
    aspectRatio: post.aspectRatio,
    signedHlsUrl: generateSignedUrl(post.bunnyVideoId, 'playlist.m3u8'),
    signedThumbnailUrl: generateSignedUrl(post.bunnyVideoId, 'thumbnail.jpg'),
  };
}

function validSelection(items) {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    items.length <= 3 &&
    items.every((item) => validId(item?.id) && roles.includes(item.role)) &&
    new Set(items.map((item) => item.id)).size === items.length
  );
}

module.exports = (db) => {
  const router = express.Router();
  const users = db.collection('users');
  const posts = db.collection('feed_posts');
  async function eligible(owner, items) {
    const filter = {
      userId: owner,
      visibility: 'public',
      status: 'published',
      mediaType: { $in: ['video', 'image'] },
    };
    if (items) filter._id = { $in: items.map((item) => new ObjectId(item.id)) };
    const rows = await posts
      .find(filter, { projection: fields })
      .sort({ createdAt: -1 })
      .limit(items ? 3 : 24)
      .toArray();
    const samples = rows
      .filter(
        (post) =>
          post.userId === owner && post.status === 'published' && post.visibility === 'public',
      )
      .map(sample)
      .filter(Boolean);
    if (!items) return samples;
    return items.flatMap(({ id, role }) => {
      const match = samples.find((row) => row._id === id);
      return match ? [{ ...match, role }] : [];
    });
  }

  router.use(auth);
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const id = req.user.userId;
    if (!validId(id)) return res.sendStatus(401);
    try {
      const viewer = await users.findOne(
        { _id: new ObjectId(id), isBot: { $ne: true } },
        { projection: { portfolio: 1, network: 1, privacy: 1, 'riderProfile.age': 1 } },
      );
      if (!viewer) return res.sendStatus(401);
      res.locals.viewer = viewer;
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', async (req, res, next) => {
    try {
      const user = res.locals.viewer;
      const items = user.portfolio?.items;
      const [recent, selected] = await Promise.all([
        eligible(req.user.userId),
        validSelection(items) ? eligible(req.user.userId, items) : [],
      ]);
      res.json({
        roles,
        published: Boolean(user.portfolio),
        selected,
        available: recent.filter((post) => !selected.some((item) => item._id === post._id)),
        canPublish:
          user.network === true &&
          user.privacy?.showActivity !== false &&
          user.privacy?.discoverable !== false &&
          ageEligible(user),
      });
    } catch (err) {
      next(err);
    }
  });

  router.put('/me', async (req, res, next) => {
    try {
      const { items, adultConfirmed } = req.body || {};
      if (adultConfirmed !== true || !validSelection(items)) return res.sendStatus(400);
      const user = res.locals.viewer;
      if (!ageEligible(user)) return res.sendStatus(403);
      if ((await eligible(req.user.userId, items)).length !== items.length)
        return res.sendStatus(409);
      const portfolio = {
        items: items.map(({ id, role }) => ({ id, role })),
        confirmedAt: new Date(),
      };
      const result = await users.updateOne(
        { _id: user._id, ...visible, 'riderProfile.age': user.riderProfile?.age ?? null },
        { $set: { portfolio } },
      );
      if (!result.matchedCount) return res.sendStatus(409);
      res.json({ published: true });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/me', async (_req, res, next) => {
    try {
      await users.updateOne({ _id: res.locals.viewer._id }, { $unset: { portfolio: '' } });
      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!validId(id) || (await blockedPair(db, [id, req.user.userId])))
        return res.sendStatus(404);
      const owner = await users.findOne(
        { _id: new ObjectId(id), ...visible },
        { projection: { portfolio: 1, 'riderProfile.age': 1 } },
      );
      const items = owner?.portfolio?.items;
      if (!validSelection(items) || !ageEligible(owner)) return res.sendStatus(404);
      const samples = await eligible(id, items);
      if (!samples.length) return res.sendStatus(404);
      res.json({ samples });
    } catch (err) {
      next(err);
    }
  });
  router.use((_err, _req, res, _next) => res.sendStatus(503));
  return router;
};
