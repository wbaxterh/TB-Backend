const express = require('express');
const { previewCoachPlan } = require('../services/coachPreview');

module.exports = (db) => {
  const router = express.Router();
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
