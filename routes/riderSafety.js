const express = require('express');
const bcrypt = require('bcrypt');
const { ObjectId } = require('mongodb');
const auth = require('../middleware/auth');
const nodemailer = require('nodemailer');

function notifyReviewers(queue, key) {
  const { EMAIL_USER, EMAIL_PASSWORD } = process.env;
  const recipient = process.env.RIDER_REVIEW_EMAIL?.trim() || 'admin@thetrickbook.com';
  if (!EMAIL_USER || !EMAIL_PASSWORD) {
    console.warn(`Review required in ${queue}; email notifications not configured`);
    return;
  }
  const mail = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: EMAIL_USER, pass: EMAIL_PASSWORD },
  });
  mail
    .sendMail({
      from: EMAIL_USER,
      to: recipient,
      subject: `TrickBook: ${queue} review required`,
      text: `Review the pending record ${key} in ${queue}. Verify identity before fulfilling any privacy request.`,
    })
    .catch(() => console.error(`Check ${queue}: review alert failed`));
}

const validId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
const privacy = (user) => ({
  discoverable: user.privacy?.discoverable !== false,
  showActivity: user.privacy?.showActivity !== false,
});

// Keep block edges separate from profiles and public projections.
async function blockedPeers(db, id) {
  const rows = await db
    .collection('rider_blocks')
    .find({ $or: [{ owner: id }, { target: id }] })
    .toArray();
  return rows.map((edge) => (edge.owner === id ? edge.target : edge.owner));
}
async function blockedPair(db, ids) {
  return !!(await db
    .collection('rider_blocks')
    .findOne({ owner: { $in: ids }, target: { $in: ids } }));
}

function routes(db) {
  const router = express.Router();
  const users = db.collection('users');
  const blocks = db.collection('rider_blocks');
  router.use(auth);
  function handle(fn) {
    return async (req, res) => {
      try {
        const id = req.user.userId;
        if (!validId(id)) return res.sendStatus(401);
        const user = await users.findOne(
          { _id: new ObjectId(id) },
          { projection: { password: 1, privacy: 1 } },
        );
        if (!user) return res.sendStatus(401);
        res.set('Cache-Control', 'no-store');
        await fn(req, res, user, String(user._id));
      } catch (_) {
        res.status(503).json({ error: 'Could not confirm this change. Please try again.' });
      }
    };
  }
  router.post(
    '/password',
    handle(async (req, res, user) => {
      const { currentPassword, newPassword } = req.body;
      if (
        typeof currentPassword !== 'string' ||
        typeof newPassword !== 'string' ||
        !currentPassword ||
        newPassword.trim().length < 8 ||
        Buffer.byteLength(newPassword) > 72 ||
        currentPassword === newPassword
      ) {
        return res.status(400).json({ error: 'Choose a different password of 8–72 bytes.' });
      }
      if (!user.password || !(await bcrypt.compare(currentPassword, user.password))) {
        return res
          .status(403)
          .json({ error: 'Check your current password or use password recovery.' });
      }
      const result = await users.updateOne(
        { _id: user._id, password: user.password },
        {
          $set: { password: await bcrypt.hash(newPassword, 12), passwordChangedAt: new Date() },
          $unset: { resetToken: '', resetTokenExpiry: '' },
        },
      );
      if (result.modifiedCount !== 1) return res.sendStatus(409);
      res.json({ changed: true });
    }),
  );
  router.post(
    '/requests',
    handle(async (req, res, user, id) => {
      const { kind } = req.body;
      if (!['deletion', 'export'].includes(kind)) return res.sendStatus(400);
      // A request is not an erasure. Verify ownership before fulfillment, including SSO accounts.
      const result = await db.collection('account_requests').updateOne(
        { _id: `${id}:${kind}` },
        {
          $setOnInsert: { userId: id, kind, requestedAt: new Date(), status: 'pending' },
        },
        { upsert: true },
      );
      if (!result.acknowledged) return res.sendStatus(503);
      if (result.upsertedCount) notifyReviewers('account_requests', `${id}:${kind}`);
      res.status(202).json({ received: true });
    }),
  );
  router.get(
    '/privacy',
    handle(async (_, res, user, id) => {
      const edges = await blocks.find({ owner: id }).toArray();
      const profiles = await users
        .find({ _id: { $in: edges.map((e) => new ObjectId(e.target)) } })
        .project({ name: 1 })
        .toArray();
      res.json({
        ...privacy(user),
        blocked: profiles.map((u) => ({ id: String(u._id), name: u.name })),
      });
    }),
  );
  router.put(
    '/privacy',
    handle(async (req, res, user) => {
      const { key, value } = req.body;
      if (!['discoverable', 'showActivity'].includes(key) || typeof value !== 'boolean')
        return res.sendStatus(400);
      const result = await users.updateOne(
        { _id: user._id },
        { $set: { [`privacy.${key}`]: value }, ...(!value ? { $unset: { portfolio: '' } } : {}) },
      );
      if (result.matchedCount !== 1) return res.sendStatus(409);
      res.json({ key, value });
    }),
  );
  router.post(
    '/block',
    handle(async (req, res, user, id) => {
      const { target, blocked } = req.body;
      if (!validId(target) || target.toLowerCase() === id || typeof blocked !== 'boolean')
        return res.sendStatus(400);
      const peer = target.toLowerCase();
      const edge = { _id: `${id}:${peer}` };
      if (!blocked) await blocks.deleteOne(edge);
      else {
        if (
          !(await users.findOne(
            { _id: new ObjectId(peer), isBot: { $ne: true } },
            { projection: { _id: 1 } },
          ))
        )
          return res.sendStatus(404);
        await blocks.updateOne(
          edge,
          { $setOnInsert: { owner: id, target: peer, createdAt: new Date() } },
          { upsert: true },
        );
        for (const [a, b] of [
          [id, peer],
          [peer, id],
        ]) {
          await users.updateOne(
            { _id: new ObjectId(a) },
            {
              $pull: {
                homies: { $in: [b, new ObjectId(b)] },
                'homieRequests.sent': b,
                'homieRequests.received': { from: b },
              },
            },
          );
        }
      }
      res.json({ blocked });
    }),
  );
  router.post(
    '/report',
    handle(async (req, res, user, id) => {
      const { kind, reference, reason, excerpt } = req.body;
      if (
        !['rider', 'message', 'post', 'comment', 'ai'].includes(kind) ||
        !['abuse', 'unsafe', 'spam', 'other'].includes(reason) ||
        typeof reference !== 'string' ||
        !reference.trim() ||
        reference.length > 128 ||
        (excerpt !== undefined && (typeof excerpt !== 'string' || excerpt.length > 2000))
      )
        return res.sendStatus(400);
      const result = await db.collection('safety_reports').insertOne({
        reporter: id,
        kind,
        reference,
        reason,
        excerpt,
        createdAt: new Date(),
        status: 'pending',
      });
      if (!result.acknowledged) return res.sendStatus(503);
      notifyReviewers('safety_reports', result.insertedId);
      res.status(201).json({ received: true });
    }),
  );
  return router;
}
module.exports = { routes, blockedPeers, blockedPair };
