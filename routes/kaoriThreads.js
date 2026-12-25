const { ObjectId } = require('mongodb');
const FREE_CHATS = 5;
const generate = (...args) => require('../kaori-ai-response').generateCompanionResponse(...args);

// Each saved chat owns a slot. A unique index protects the last free slot even
// if two devices race past the generation lease. A turn is stored as one pair.
module.exports = function register(router, db, auth, usage, reply = generate) {
  const chats = db.collection('kaori_threads');
  const indexes = Promise.all([
    chats.createIndex({ userId: 1, slot: 1 }, { unique: true }),
    chats.createIndex({ userId: 1, 'turns.id': 1 }, { unique: true }),
  ]).then(
    () => true,
    () => false,
  );
  const base = '/threads/:botId';
  async function scope(req, res, next) {
    try {
      const { botId, id } = req.params;
      if (!req.user.userId) return res.sendStatus(401);
      if (!/^[a-f0-9]{24}$/.test(botId) || (id && !/^[a-f0-9]{24}$/.test(id)))
        return res.sendStatus(400);
      if (!(await indexes)) return res.sendStatus(503);
      const bot = await db
        .collection('users')
        .findOne(
          { _id: new ObjectId(botId), isBot: true, botCharacter: 'kaori' },
          { projection: { _id: 1 } },
        );
      if (!bot) return res.sendStatus(404);
      res.set('Cache-Control', 'private, no-store');
      req.chatScope = {
        userId: String(req.user.userId),
        botId,
        ...(id ? { _id: new ObjectId(id) } : {}),
      };
      next();
    } catch {
      res.sendStatus(503);
    }
  }
  router.get(base, auth, scope, async (req, res) => {
    try {
      const [balance, threads] = await Promise.all([
        usage.getStatus(req.chatScope.userId),
        chats
          .find(req.chatScope, { projection: { title: 1, updatedAt: 1 } })
          .sort({ updatedAt: -1 })
          .toArray(),
      ]);
      if (!balance) return res.sendStatus(404);
      res.json({ threads, limit: balance.tier === 'free' ? FREE_CHATS : null, usage: balance });
    } catch {
      res.sendStatus(503);
    }
  });
  router.get(`${base}/:id`, auth, scope, async (req, res) => {
    try {
      const chat = await chats.findOne(req.chatScope);
      if (!chat) return res.sendStatus(404);
      res.json(chat.turns.flatMap((t) => [t.userMessage, t.botMessage]));
    } catch {
      res.sendStatus(503);
    }
  });
  router.delete(`${base}/:id`, auth, scope, async (req, res) => {
    try {
      const result = await chats.deleteOne(req.chatScope);
      res.status(result.deletedCount ? 200 : 404).json({ deleted: !!result.deletedCount });
    } catch {
      res.sendStatus(503);
    }
  });
  router.post(base, auth, scope, async (req, res) => {
    const { userId, botId } = req.chatScope;
    const { threadId, turnId, message } = req.body || {};
    if (
      typeof message !== 'string' ||
      !message.trim() ||
      message.length > 1000 ||
      typeof turnId !== 'string' ||
      !/^[\da-f-]{36}$/i.test(turnId) ||
      (threadId !== undefined &&
        (typeof threadId !== 'string' || !/^\w{24}$/.test(threadId) || !ObjectId.isValid(threadId)))
    )
      return res.sendStatus(400);
    let reservation;
    try {
      const replay = await chats.findOne(
        { ...req.chatScope, 'turns.id': turnId },
        { projection: { 'turns.$': 1 } },
      );
      if (replay) return res.json({ threadId: replay._id, ...replay.turns[0] });
      const chat = threadId
        ? await chats.findOne(
            { ...req.chatScope, _id: new ObjectId(threadId) },
            { projection: { turns: { $slice: -6 } } },
          )
        : null;
      if (threadId && !chat) return res.sendStatus(404);
      const slots = chat ? [] : await chats.distinct('slot', { userId });
      const balance = await usage.getStatus(userId);
      if (!balance) return res.sendStatus(404);
      if (!chat && balance.tier === 'free' && slots.length >= FREE_CHATS)
        return res.status(409).json({ code: 'CHAT_LIMIT' });
      const quota = await usage.reserveText({
        userId,
        deviceKey: usage.getDeviceKey(req),
        surface: 'mobile_chat',
      });
      if (!quota.ok)
        return res
          .status(quota.status)
          .json({
            code: quota.code,
            retryAfter: quota.retryAfter,
            resetsAt: quota.resetsAt,
            limit: quota.limit,
          });
      reservation = quota;
      const context = (chat?.turns || [])
        .flatMap((t) => [t.userMessage, t.botMessage])
        .map((m) => ({
          role: m.type === 'user' ? 'user' : 'assistant',
          content: m.message,
          createdAt: m.createdAt,
        }));
      const richContent = [];
      const answer = await reply(message.trim(), db, null, userId, {
        botId,
        characterId: 'kaori',
        threadHistory: context,
        richContentOut: richContent,
      });
      if (!answer?.trim()) throw new Error('empty reply');
      const now = new Date();
      const turn = {
        id: turnId,
        userMessage: { _id: new ObjectId(), type: 'user', message: message.trim(), createdAt: now },
        botMessage: {
          _id: new ObjectId(),
          type: 'bot',
          message: answer,
          createdAt: now,
          ...(richContent.length ? { richContent } : {}),
        },
      };
      const _id = chat?._id || new ObjectId();
      if (chat) {
        const result = await chats.updateOne(
          { ...req.chatScope, _id, 'turns.id': { $ne: turnId } },
          { $push: { turns: turn }, $set: { updatedAt: now } },
        );
        if (!result.modifiedCount) throw new Error('chat changed');
      } else {
        let slot = 0;
        while (slots.includes(slot)) slot++;
        await chats.insertOne({
          ...req.chatScope,
          _id,
          slot,
          title: message.trim().replace(/\s+/g, ' ').slice(0, 72),
          updatedAt: now,
          turns: [turn],
        });
      }
      reservation = null;
      await usage
        .settle(quota, { responseChars: answer.length, voiceRequested: false })
        .catch(() => console.error('Chat settlement failed'));
      res.json({ threadId: _id, ...turn });
    } catch (error) {
      if (reservation) await usage.refund(reservation, 'thread_failed').catch(() => {});
      res.status(error.code === 11000 ? 409 : 503).json({ code: 'CHAT_RETRY' });
    }
  });
};
