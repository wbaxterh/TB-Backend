const express = require('express');
const { previewCoachPlan } = require('../services/coachPreview');
const auth = require('../middleware/auth');
const { owner, baseline, recall } = require('../services/coachMemory');

module.exports = (db) => {
  const router = express.Router();
  router.use(
    '/memory',
    (req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      next();
    },
    auth,
    (req, res, next) => {
      res.locals.owner = owner(req.user.userId);
      if (!res.locals.owner) return res.sendStatus(401);
      next();
    },
  );
  router.get('/memory', async (req, res) => {
    try {
      return res.json({ baseline: await recall(db, req.user.userId) });
    } catch {
      return res.sendStatus(503);
    }
  });
  router.put('/memory', async (req, res) => {
    if (!req.is('application/json') || req.body?.remember !== true) return res.sendStatus(400);
    if (JSON.stringify(req.body).length > 8192) return res.sendStatus(413);
    let value;
    try {
      value = { ...baseline(req.body), savedAt: new Date() };
    } catch {
      return res.sendStatus(400);
    }
    const _id = res.locals.owner;
    try {
      if (!(await db.collection('users').findOne({ _id }, { projection: { _id: 1 } })))
        return res.sendStatus(401);
      await db.collection('coach_baselines').replaceOne({ _id }, value, { upsert: true });
      return res.json({ baseline: value });
    } catch {
      return res.sendStatus(503);
    }
  });
  router.delete('/memory', async (_req, res) => {
    try {
      await db.collection('coach_baselines').deleteOne({ _id: res.locals.owner });
      return res.sendStatus(204);
    } catch {
      return res.sendStatus(503);
    }
  });
  router.post('/preview', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/json')) return res.status(415).json({ error: 'Send JSON.' });
    if (JSON.stringify(req.body || {}).length > 8192)
      return res.status(413).json({ error: 'Plan inputs too large.' });
    try {
      const plan = await previewCoachPlan(req.body, db);
      return res.status(plan.error ? 400 : 200).json(plan);
    } catch {
      return res.status(500).json({ error: 'Unable to build a practice plan right now.' });
    }
  });
  return router;
};
