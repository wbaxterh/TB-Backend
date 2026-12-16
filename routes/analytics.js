const { webFilter, trafficQuality } = require('../services/webTraffic');
const express = require('express');
const { ObjectId } = require('mongodb');
const { getIosDownloads, getAndroidDownloads } = require('../services/appStoreDownloads');
const { verifyTokenWithGrace } = require('../middleware/auth');
const { normalizeEvent } = require('../services/analyticsContracts');
const {
  EXCLUDED_USER_FILTER,
  MEANINGFUL_EVENTS,
  computeRetention,
  computeWeeklyProgressingRiders,
  excludedSummary,
} = require('../services/retentionMetrics');

module.exports = (db) => {
  const router = express.Router();
  const eventsCollection = db.collection('analytics_events');
  const usersCollection = db.collection('users');
  const meaningfulEvents = [...MEANINGFUL_EVENTS];

  // Accounts excluded from every metric: staff, bots, flagged QA. Labelled, never deleted.
  async function excludedUsers() {
    const users = await usersCollection
      .find(EXCLUDED_USER_FILTER, { projection: { role: 1, isBot: 1, analyticsExcluded: 1 } })
      .toArray();
    return { ids: new Set(users.map((user) => String(user._id))), summary: excludedSummary(users) };
  }

  async function meaningfulActionsSince(since, userIds) {
    return eventsCollection
      .find(
        {
          event: { $in: meaningfulEvents },
          timestamp: { $gte: since },
          userId: userIds ? { $in: userIds } : { $ne: null },
        },
        { projection: { userId: 1, event: 1, timestamp: 1 } },
      )
      .sort({ timestamp: 1 })
      .toArray();
  }

  eventsCollection.createIndex({ event: 1, timestamp: -1 });
  eventsCollection.createIndex({ timestamp: -1 });
  eventsCollection.createIndex({ sessionId: 1 });
  eventsCollection.createIndex({ userId: 1 });
  eventsCollection.createIndex({ eventId: 1 }, { unique: true, sparse: true });
  eventsCollection.createIndex({ platform: 1, appVersion: 1, receivedAt: -1 });

  function eventContext(req) {
    return {
      userId: verifyTokenWithGrace(req.header('x-auth-token'))?.userId || null,
      userAgent: req.get('user-agent'),
    };
  }

  // Admin auth using the passed db connection
  async function requireAdmin(req, res, next) {
    const token = req.header('x-auth-token');
    if (!token) return res.status(401).json({ error: 'No token provided' });

    try {
      const payload = verifyTokenWithGrace(token);
      if (!payload) return res.status(400).json({ error: 'Invalid token' });

      const user = await usersCollection.findOne({ _id: new ObjectId(payload.userId) });
      if (!user || user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin access required' });
      }
      req.user = payload;
      next();
    } catch (_err) {
      res.status(400).json({ error: 'Invalid token' });
    }
  }

  // ============================================
  // PUBLIC: Receive events from frontend
  // ============================================
  router.post('/events', async (req, res) => {
    try {
      const doc = normalizeEvent(req.body, eventContext(req));
      const result = await eventsCollection.updateOne(
        { eventId: doc.eventId },
        { $setOnInsert: doc },
        { upsert: true },
      );
      res.status(result.upsertedCount ? 201 : 200).json({
        ok: true,
        accepted: result.upsertedCount,
        duplicate: result.upsertedCount === 0,
      });
    } catch (error) {
      if (/^(invalid|event must|occurredAt)/.test(error.message)) {
        return res.status(400).json({ error: error.message });
      }
      console.error('Analytics insert error:', error.message);
      res.status(500).json({ error: 'Failed to store event' });
    }
  });

  // Batch insert events
  router.post('/events/batch', async (req, res) => {
    try {
      const { events } = req.body;
      if (!Array.isArray(events) || events.length === 0 || events.length > 100) {
        return res.status(400).json({ error: 'events array is required' });
      }
      const context = eventContext(req);
      const docs = events.map((event) => normalizeEvent(event, context));
      const results = await Promise.all(
        docs.map((doc) =>
          eventsCollection.updateOne(
            { eventId: doc.eventId },
            { $setOnInsert: doc },
            { upsert: true },
          ),
        ),
      );
      const accepted = results.reduce((sum, result) => sum + result.upsertedCount, 0);
      res.status(accepted ? 201 : 200).json({
        ok: true,
        accepted,
        duplicates: docs.length - accepted,
      });
    } catch (error) {
      if (/^(invalid|event must|occurredAt)/.test(error.message)) {
        return res.status(400).json({ error: error.message });
      }
      console.error('Analytics batch insert error:', error.message);
      res.status(500).json({ error: 'Failed to store events' });
    }
  });

  // ============================================
  // ADMIN: Dashboard aggregation endpoints
  // ============================================

  router.get('/dashboard/retention', requireAdmin, async (req, res) => {
    try {
      const weeks = Math.min(Number.parseInt(req.query.weeks, 10) || 8, 26);
      const since = new Date(Date.now() - weeks * 7 * 24 * 60 * 60 * 1000);
      const excluded = await excludedUsers();
      const signups = await usersCollection
        .find({ createdAt: { $gte: since } }, { projection: { createdAt: 1 } })
        .toArray();
      const cohortIds = signups
        .map((user) => String(user._id))
        .filter((id) => !excluded.ids.has(id));
      const actions = await meaningfulActionsSince(since, cohortIds);
      const metrics = computeRetention({ signups, actions, excluded: excluded.ids });
      res.json({ since, weeks, ...metrics, meaningfulEvents, excluded: excluded.summary });
    } catch (error) {
      console.error('Retention dashboard error:', error.message);
      res.status(500).json({ error: 'Failed to get retention metrics' });
    }
  });

  // Weekly Progressing Riders: distinct riders with a meaningful action per rolling week.
  router.get('/dashboard/wpr', requireAdmin, async (req, res) => {
    try {
      const weeks = Math.min(Math.max(Number.parseInt(req.query.weeks, 10) || 8, 1), 26);
      const since = new Date(Date.now() - weeks * 7 * 24 * 60 * 60 * 1000);
      const excluded = await excludedUsers();
      const actions = await meaningfulActionsSince(since);
      const metrics = computeWeeklyProgressingRiders({ actions, weeks, excluded: excluded.ids });
      res.json({ ...metrics, meaningfulEvents, excluded: excluded.summary });
    } catch (error) {
      console.error('WPR dashboard error:', error.message);
      res.status(500).json({ error: 'Failed to get weekly progressing riders' });
    }
  });

  router.get('/dashboard/feature-value', requireAdmin, async (req, res) => {
    try {
      const days = Math.min(Number.parseInt(req.query.days, 10) || 30, 180);
      const since = new Date(Date.now() - days * 86400000);
      const excluded = await excludedUsers();
      const rows = await eventsCollection
        .aggregate([
          {
            $match: {
              event: { $in: meaningfulEvents },
              userId: { $ne: null, $nin: [...excluded.ids] },
              timestamp: { $gte: since },
            },
          },
          {
            $group: {
              _id: '$event',
              actions: { $sum: 1 },
              riders: { $addToSet: '$userId' },
              versions: { $addToSet: '$appVersion' },
            },
          },
          {
            $project: {
              _id: 0,
              event: '$_id',
              actions: 1,
              riders: { $size: '$riders' },
              versions: { $setDifference: ['$versions', [null]] },
            },
          },
          { $sort: { riders: -1, actions: -1 } },
        ])
        .toArray();
      res.json({ days, rows });
    } catch (error) {
      console.error('Feature value dashboard error:', error.message);
      res.status(500).json({ error: 'Failed to get feature value metrics' });
    }
  });

  router.get('/dashboard/ltv', requireAdmin, async (_req, res) => {
    try {
      const monthlyPriceCents =
        Number.parseInt(process.env.PREMIUM_MONTHLY_PRICE_CENTS, 10) || 1000;
      const assumedLifetimeMonths =
        Number.parseInt(process.env.LTV_ASSUMED_LIFETIME_MONTHS, 10) || 12;
      const [totalUsers, payingUsers] = await Promise.all([
        usersCollection.countDocuments({ isBot: { $ne: true } }),
        usersCollection.countDocuments({
          isBot: { $ne: true },
          'subscription.plan': 'premium',
          'subscription.status': 'active',
        }),
      ]);
      const estimatedMrrCents = payingUsers * monthlyPriceCents;
      const monthlyArpuCents = totalUsers ? Math.round(estimatedMrrCents / totalUsers) : 0;
      res.json({
        totalUsers,
        payingUsers,
        paidConversionRate: totalUsers ? payingUsers / totalUsers : 0,
        estimatedMrrCents,
        monthlyArpuCents,
        ltvProxyCents: monthlyArpuCents * assumedLifetimeMonths,
        assumptions: {
          monthlyPriceCents,
          assumedLifetimeMonths,
          method: 'active subscriber run-rate; excludes refunds, fees, and recognized revenue',
        },
      });
    } catch (error) {
      console.error('LTV dashboard error:', error.message);
      res.status(500).json({ error: 'Failed to get LTV metrics' });
    }
  });

  // Overview stats for a date range
  router.get('/dashboard/overview', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const [totalEvents, uniqueSessions, uniqueUsers, pageviews, ctaClicks, appStoreClicks] =
        await Promise.all([
          eventsCollection.countDocuments({ ...webFilter(since, req.query.traffic) }),
          eventsCollection
            .distinct('sessionId', {
              ...webFilter(since, req.query.traffic),
              event: '$pageview',
              sessionId: { $nin: [null, ''] },
            })
            .then((s) => s.length),
          eventsCollection
            .distinct('userId', { ...webFilter(since, req.query.traffic), userId: { $ne: null } })
            .then((u) => u.length),
          eventsCollection.countDocuments({
            event: '$pageview',
            ...webFilter(since, req.query.traffic),
          }),
          eventsCollection.countDocuments({
            event: 'cta_clicked',
            ...webFilter(since, req.query.traffic),
          }),
          eventsCollection.countDocuments({
            event: 'app_store_clicked',
            ...webFilter(since, req.query.traffic),
          }),
        ]);

      res.json({
        days,
        quality: await trafficQuality(eventsCollection, since, req.query.traffic),
        totalEvents,
        uniqueSessions,
        uniqueUsers,
        pageviews,
        ctaClicks,
        appStoreClicks,
      });
    } catch (error) {
      console.error('Dashboard overview error:', error.message);
      res.status(500).json({ error: 'Failed to get overview' });
    }
  });

  // Traffic over time (pageviews per day)
  router.get('/dashboard/traffic', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const pipeline = [
        { $match: { event: '$pageview', ...webFilter(since, req.query.traffic) } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } },
            pageviews: { $sum: 1 },
            uniqueSessions: { $addToSet: '$sessionId' },
          },
        },
        {
          $project: {
            _id: 0,
            date: '$_id',
            pageviews: 1,
            uniqueVisitors: { $size: { $setDifference: ['$uniqueSessions', [null, '']] } },
          },
        },
        { $sort: { date: 1 } },
      ];

      const data = await eventsCollection.aggregate(pipeline).toArray();
      res.json(data);
    } catch (error) {
      console.error('Traffic error:', error.message);
      res.status(500).json({ error: 'Failed to get traffic' });
    }
  });

  // Top pages
  router.get('/dashboard/pages', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const pipeline = [
        {
          $match: {
            event: '$pageview',
            ...webFilter(since, req.query.traffic),
            url: { $ne: null },
          },
        },
        {
          $group: {
            _id: '$url',
            views: { $sum: 1 },
            uniqueSessions: { $addToSet: '$sessionId' },
          },
        },
        {
          $project: {
            _id: 0,
            page: '$_id',
            views: 1,
            uniqueVisitors: { $size: { $setDifference: ['$uniqueSessions', [null, '']] } },
          },
        },
        { $sort: { views: -1 } },
        { $limit: 20 },
      ];

      const data = await eventsCollection.aggregate(pipeline).toArray();
      res.json(data);
    } catch (error) {
      console.error('Pages error:', error.message);
      res.status(500).json({ error: 'Failed to get pages' });
    }
  });

  // Landing page section engagement
  router.get('/dashboard/sections', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const pipeline = [
        { $match: { event: 'landing_section_viewed', ...webFilter(since, req.query.traffic) } },
        {
          $group: {
            _id: '$properties.section',
            views: { $sum: 1 },
            uniqueSessions: { $addToSet: '$sessionId' },
          },
        },
        {
          $project: {
            _id: 0,
            section: '$_id',
            views: 1,
            uniqueVisitors: { $size: { $setDifference: ['$uniqueSessions', [null, '']] } },
          },
        },
        { $sort: { views: -1 } },
      ];

      const data = await eventsCollection.aggregate(pipeline).toArray();
      res.json(data);
    } catch (error) {
      console.error('Sections error:', error.message);
      res.status(500).json({ error: 'Failed to get sections' });
    }
  });

  // Scroll depth distribution
  router.get('/dashboard/scroll-depth', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const pipeline = [
        { $match: { event: 'landing_scroll_depth', ...webFilter(since, req.query.traffic) } },
        {
          $group: {
            _id: '$properties.depth_percent',
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            depth: '$_id',
            count: 1,
          },
        },
        { $sort: { depth: 1 } },
      ];

      const data = await eventsCollection.aggregate(pipeline).toArray();
      res.json(data);
    } catch (error) {
      console.error('Scroll depth error:', error.message);
      res.status(500).json({ error: 'Failed to get scroll depth' });
    }
  });

  // CTA performance
  router.get('/dashboard/ctas', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const pipeline = [
        { $match: { event: 'cta_clicked', ...webFilter(since, req.query.traffic) } },
        {
          $group: {
            _id: { name: '$properties.cta_name', location: '$properties.cta_location' },
            clicks: { $sum: 1 },
            uniqueSessions: { $addToSet: '$sessionId' },
          },
        },
        {
          $project: {
            _id: 0,
            ctaName: '$_id.name',
            location: '$_id.location',
            clicks: 1,
            uniqueClickers: { $size: { $setDifference: ['$uniqueSessions', [null, '']] } },
          },
        },
        { $sort: { clicks: -1 } },
      ];

      const data = await eventsCollection.aggregate(pipeline).toArray();
      res.json(data);
    } catch (error) {
      console.error('CTAs error:', error.message);
      res.status(500).json({ error: 'Failed to get CTAs' });
    }
  });

  // App store clicks breakdown
  router.get('/dashboard/app-stores', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const pipeline = [
        { $match: { event: 'app_store_clicked', ...webFilter(since, req.query.traffic) } },
        {
          $group: {
            _id: { store: '$properties.store', location: '$properties.cta_location' },
            clicks: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            store: '$_id.store',
            location: '$_id.location',
            clicks: 1,
          },
        },
        { $sort: { clicks: -1 } },
      ];

      const data = await eventsCollection.aggregate(pipeline).toArray();
      res.json(data);
    } catch (error) {
      console.error('App stores error:', error.message);
      res.status(500).json({ error: 'Failed to get app store data' });
    }
  });

  // Conversion funnel
  router.get('/dashboard/funnel', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const [
        landingViews,
        scrolledPast50,
        ctaClicks,
        appStoreClicks,
        signupStarts,
        signupCompletes,
      ] = await Promise.all([
        eventsCollection.countDocuments({
          event: 'landing_section_viewed',
          'properties.section': 'hero',
          ...webFilter(since, req.query.traffic),
        }),
        eventsCollection.countDocuments({
          event: 'landing_scroll_depth',
          'properties.depth_percent': { $gte: 50 },
          ...webFilter(since, req.query.traffic),
        }),
        eventsCollection.countDocuments({
          event: 'cta_clicked',
          ...webFilter(since, req.query.traffic),
        }),
        eventsCollection.countDocuments({
          event: 'app_store_clicked',
          ...webFilter(since, req.query.traffic),
        }),
        eventsCollection.countDocuments({
          event: 'signup_started',
          ...webFilter(since, req.query.traffic),
        }),
        eventsCollection.countDocuments({
          event: 'signup_completed',
          ...webFilter(since, req.query.traffic),
        }),
      ]);

      res.json({
        steps: [
          { name: 'Landed on page', count: landingViews },
          { name: 'Scrolled 50%+', count: scrolledPast50 },
          { name: 'Clicked a CTA', count: ctaClicks },
          { name: 'Clicked App Store', count: appStoreClicks },
          { name: 'Started signup', count: signupStarts },
          { name: 'Completed signup', count: signupCompletes },
        ],
      });
    } catch (error) {
      console.error('Funnel error:', error.message);
      res.status(500).json({ error: 'Failed to get funnel' });
    }
  });

  // Referrer breakdown
  router.get('/dashboard/referrers', requireAdmin, async (req, res) => {
    try {
      const days = parseInt(req.query.days, 10) || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const pipeline = [
        {
          $match: {
            event: '$pageview',
            ...webFilter(since, req.query.traffic),
            referrer: { $nin: [null, ''] },
          },
        },
        {
          $group: {
            _id: '$referrer',
            visits: { $sum: 1 },
            uniqueSessions: { $addToSet: '$sessionId' },
          },
        },
        {
          $project: {
            _id: 0,
            referrer: '$_id',
            visits: 1,
            uniqueVisitors: { $size: { $setDifference: ['$uniqueSessions', [null, '']] } },
          },
        },
        { $sort: { visits: -1 } },
        { $limit: 15 },
      ];

      const data = await eventsCollection.aggregate(pipeline).toArray();
      res.json(data);
    } catch (error) {
      console.error('Referrers error:', error.message);
      res.status(500).json({ error: 'Failed to get referrers' });
    }
  });

  // ============================================
  // App users: DAU/WAU/MAU, signups, latest activity
  // ============================================

  // A user counts as "active" if they did anything we can attribute to them:
  // posted, commented, reacted, DMed, logged a trick, touched a tricklist,
  // chatted with Kaori, or fired an analytics event while logged in.
  async function activeUserCount(since) {
    const sets = await Promise.all([
      db.collection('feed_posts').distinct('userId', { createdAt: { $gte: since } }),
      db.collection('comments').distinct('userId', { createdAt: { $gte: since } }),
      db.collection('reactions').distinct('userId', { createdAt: { $gte: since } }),
      db.collection('dm_messages').distinct('senderId', { createdAt: { $gte: since } }),
      db.collection('spot_trick_history').distinct('userId', { createdAt: { $gte: since } }),
      db.collection('tricklists').distinct('userId', { updatedAt: { $gte: since } }),
      db.collection('bot_chats').distinct('userId', { updatedAt: { $gte: since } }),
      eventsCollection.distinct('userId', { timestamp: { $gte: since }, userId: { $ne: null } }),
    ]);
    const excluded = await excludedUsers();
    return [...new Set(sets.flat().filter(Boolean).map(String))].filter(
      (id) => !excluded.ids.has(id),
    ).length;
  }

  router.get('/dashboard/app-users', requireAdmin, async (_req, res) => {
    try {
      const day = 24 * 60 * 60 * 1000;
      const now = Date.now();

      const [dau, wau, mau, lastUsers, newUsers7d, newUsers30d, totalUsers] = await Promise.all([
        activeUserCount(new Date(now - day)),
        activeUserCount(new Date(now - 7 * day)),
        activeUserCount(new Date(now - 30 * day)),
        usersCollection
          .find({}, { projection: { name: 1, createdAt: 1 } })
          .sort({ _id: -1 })
          .limit(1)
          .toArray(),
        usersCollection.countDocuments({ createdAt: { $gte: new Date(now - 7 * day) } }),
        usersCollection.countDocuments({ createdAt: { $gte: new Date(now - 30 * day) } }),
        usersCollection.estimatedDocumentCount(),
      ]);

      // Most recent item per content type — timestamps only for private content (DMs)
      const activitySources = [
        { col: 'feed_posts', field: 'createdAt', label: 'Feed post' },
        { col: 'comments', field: 'createdAt', label: 'Comment' },
        { col: 'dm_messages', field: 'createdAt', label: 'Direct message' },
        { col: 'spot_trick_history', field: 'createdAt', label: 'Trick logged at spot' },
        { col: 'tricklists', field: 'updatedAt', label: 'Tricklist update' },
        { col: 'spots', field: 'createdAt', label: 'Spot added' },
        { col: 'bot_chats', field: 'updatedAt', label: 'Kaori chat' },
        { col: 'reactions', field: 'createdAt', label: 'Reaction' },
      ];
      const latestActivity = (
        await Promise.all(
          activitySources.map(async ({ col, field, label }) => {
            const [doc] = await db
              .collection(col)
              .find({ [field]: { $exists: true } }, { projection: { [field]: 1 } })
              .sort({ [field]: -1 })
              .limit(1)
              .toArray();
            return doc ? { type: label, when: doc[field] } : null;
          }),
        )
      )
        .filter(Boolean)
        .sort((a, b) => new Date(b.when) - new Date(a.when));

      res.json({
        dau,
        wau,
        mau,
        totalUsers,
        newUsers7d,
        newUsers30d,
        lastSignup: lastUsers[0]
          ? { name: lastUsers[0].name, createdAt: lastUsers[0].createdAt }
          : null,
        latestActivity,
      });
    } catch (error) {
      console.error('App users error:', error.message);
      res.status(500).json({ error: 'Failed to get app user stats' });
    }
  });

  // Real store downloads (App Store Connect + Play Console exports)
  router.get('/dashboard/downloads', requireAdmin, async (req, res) => {
    try {
      const days = Math.min(parseInt(req.query.days, 10) || 30, 90);
      const [ios, android] = await Promise.all([
        getIosDownloads(days).catch((e) => ({ configured: true, error: e.message })),
        getAndroidDownloads(days).catch((e) => ({ configured: true, error: e.message })),
      ]);
      res.json({ ios, android });
    } catch (error) {
      console.error('Downloads error:', error.message);
      res.status(500).json({ error: 'Failed to get download stats' });
    }
  });

  return router;
};
