const express = require('express');
const auth = require('../middleware/auth');
const { mobileBilling, authorized, billingState } = require('../services/mobileBilling');

module.exports = (db) => {
  const router = express.Router();
  const service = mobileBilling(db);
  router.post('/webhook', async (req, res) => {
    if (
      !service.enabled ||
      !authorized(req.get('authorization'), process.env.REVENUECAT_WEBHOOK_SECRET)
    )
      return res.sendStatus(401);
    const event = req.body?.event;
    if (!event) return res.sendStatus(400);
    if (event.type === 'TEST') return res.sendStatus(200);
    const ids = [
      event.app_user_id,
      event.original_app_user_id,
      event.aliases,
      event.transferred_from,
      event.transferred_to,
    ]
      .flat()
      .filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id));
    try {
      await Promise.all([...new Set(ids)].map(service.sync));
      res.sendStatus(200);
    } catch {
      res.sendStatus(503);
    }
  });
  router.post('/sync', auth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const id = req.user.userId;
      let user = await service.account(id);
      if (!user) return res.sendStatus(404);
      const appUserID = service.enabled ? await service.identity(id) : null;
      if (appUserID) user = await service.sync(appUserID);
      if (!user) return res.sendStatus(404);
      res.json({ ...billingState(user), appUserID, account: id });
    } catch {
      res.status(503).json({ error: 'Could not verify subscription. Try again.' });
    }
  });
  return router;
};
