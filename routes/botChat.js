const express = require('express');
const auth = require('../middleware/auth');
const axios = require('axios');
const { createKaoriUsageService } = require('../services/kaoriUsage');
const { hasCompanion } = require('../companion-registry');
require('dotenv').config();

module.exports = (db) => {
  const router = express.Router();
  const kaoriUsage = createKaoriUsageService(db);
  require('./kaoriThreads')(router, db, auth, kaoriUsage);

  // History reads run on every message send — keep them indexed
  // (fire-and-forget, mirrors routes/companionProfile.js)
  db.collection('bot_chats')
    .createIndex({ fromUserId: 1, toUserId: 1, createdAt: -1 })
    .catch(() => {});
  db.collection('bot_chats')
    .createIndex({ toUserId: 1, fromUserId: 1, createdAt: -1 })
    .catch(() => {});
  db.collection('conversations')
    .createIndex({ participants: 1 })
    .catch(() => {});
  db.collection('dm_messages')
    .createIndex({ conversationId: 1, createdAt: -1 })
    .catch(() => {});

  // GET /api/bot-chat/bots - List all available bots
  router.get('/bots', async (_req, res) => {
    try {
      const bots = await db
        .collection('users')
        .find({
          isBot: true,
        })
        .project({
          _id: 1,
          name: 1,
          bio: 1,
          botCharacter: 1,
          imageUri: 1,
        })
        .toArray();

      res.json(bots);
    } catch (error) {
      console.error('Error fetching bots:', error);
      res.status(500).json({ error: 'Failed to fetch bots' });
    }
  });

  // GET /api/bot-chat/history/:botId - Get chat history with a specific bot
  router.get('/history/:botId', auth, async (req, res) => {
    try {
      const { botId } = req.params;
      const userId = req.user.userId;

      // Verify bot exists
      const bot = await db
        .collection('users')
        .findOne({ _id: new (require('mongodb').ObjectId)(botId), isBot: true });
      if (!bot) {
        return res.status(404).json({ error: 'Bot not found' });
      }

      // Get chat history
      const chatHistory = await db
        .collection('bot_chats')
        .find({
          $or: [
            { fromUserId: userId, toUserId: botId },
            { fromUserId: botId, toUserId: userId },
          ],
        })
        .sort({ createdAt: 1 })
        .toArray();

      res.json(chatHistory);
    } catch (error) {
      console.error('Error fetching chat history:', error);
      res.status(500).json({ error: 'Failed to fetch chat history' });
    }
  });

  // POST /api/bot-chat/message - Send message to bot and get response
  router.post('/message', auth, async (req, res) => {
    let usageReservation = null;
    let voiceAllowed = false;
    try {
      const { botId, message } = req.body;
      const userId = req.user.userId;
      // Kith voice session ID (sent by the mobile Kaori 3D stage) — same
      // contract as the web Kaori Live client (see dm.js).
      const kithSessionId = req.headers['x-kith-session'] || '';

      if (!botId || !message) {
        return res.status(400).json({ error: 'botId and message are required' });
      }
      if (typeof message !== 'string' || !message.trim() || message.trim().length > 4000) {
        return res.status(400).json({ error: 'Message must be 1-4000 characters' });
      }

      // Verify bot exists
      const bot = await db
        .collection('users')
        .findOne({ _id: new (require('mongodb').ObjectId)(botId), isBot: true });
      if (!bot) {
        return res.status(404).json({ error: 'Bot not found' });
      }

      const characterId = bot.botCharacter || 'kaori';
      const isRegisteredCompanion = hasCompanion(characterId);
      const isKaori = characterId === 'kaori';
      if (isKaori) {
        usageReservation = await kaoriUsage.reserveText({
          userId,
          deviceKey: kaoriUsage.getDeviceKey(req),
          surface: kithSessionId ? 'mobile_live' : 'mobile_chat',
        });
        if (!usageReservation.ok) {
          return res.status(usageReservation.status).json({
            error: usageReservation.code,
            code: usageReservation.code,
            retryAfter: usageReservation.retryAfter,
            allowance: usageReservation.remaining,
            limit: usageReservation.limit,
            resetsAt: usageReservation.resetsAt,
            upgradeRequired: usageReservation.upgradeRequired || false,
          });
        }
      }

      // Save user message
      const userMessage = {
        fromUserId: userId,
        toUserId: botId,
        userId: userId,
        message: message,
        type: 'user',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const userMessageResult = await db.collection('bot_chats').insertOne(userMessage);
      userMessage._id = userMessageResult.insertedId;

      // Generate the reply. Kaori goes straight to her own brain (the
      // ElizaOS hop always 401s and only added a wasted roundtrip + long
      // timeout); other bot characters keep the Eliza path so they aren't
      // silently rerouted through the Kaori persona + Kaori's history.
      let botResponse;
      if (!isRegisteredCompanion || process.env.BOTCHAT_USE_ELIZA === 'true') {
        try {
          const elizaResponse = await axios.post(
            'http://localhost:3001/api/chat',
            {
              userId: userId,
              message: message,
              character: characterId,
            },
            {
              timeout: 10000,
            },
          );
          botResponse = elizaResponse.data.response;
        } catch (elizaError) {
          console.error('ElizaOS API error:', elizaError.message);
        }
      }
      // Collects in-app cards (film/trick/spot previews) built from Kaori's
      // tool results, so the reply deep-links into the app instead of showing
      // raw website URLs. Populated inside generateCompanionResponse.
      const richContent = [];
      if (!botResponse && isRegisteredCompanion) {
        try {
          const { generateCompanionResponse } = require('../kaori-ai-response');
          // A kith session means the user is on the live 3D stage — Kaori
          // structures demo replies so her body can act them out.
          botResponse = await generateCompanionResponse(message, db, null, userId, {
            botId,
            characterId,
            onStage: isKaori && Boolean(kithSessionId),
            richContentOut: richContent,
          });
        } catch (fallbackErr) {
          console.error('Kaori fallback error:', fallbackErr.message);
        }
      }
      if (!botResponse) {
        botResponse =
          "Hey! I'm having some technical difficulties right now. Can you try again in a moment? 🤖✨";
      }

      // Save bot response
      const botMessage = {
        fromUserId: botId,
        toUserId: userId,
        message: botResponse,
        type: 'bot',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      if (richContent.length > 0) botMessage.richContent = richContent;

      const botMessageResult = await db.collection('bot_chats').insertOne(botMessage);
      botMessage._id = botMessageResult.insertedId;

      if (usageReservation?.ok) {
        if (kithSessionId) {
          const voiceUsage = await kaoriUsage.consumeVoice({
            userId,
            requestId: usageReservation.requestId,
            responseChars: botResponse.length,
            surface: 'mobile_live',
          });
          voiceAllowed = voiceUsage.ok;
        }
        await kaoriUsage.settle(usageReservation, {
          responseChars: botResponse.length,
          voiceRequested: Boolean(kithSessionId),
        });
        usageReservation = null;
      }

      // Return both messages
      res.json({
        userMessage,
        botMessage,
      });

      // Fire-and-forget: stream Kaori's reply as voice through the Kith
      // sidecar (mirrors dm.js). Session ids are UUIDs minted by Kith —
      // validate the client-supplied header before putting it in a URL.
      // axios (unlike http.request) also handles https and path-prefixed
      // KITH_VOICE_URL values. Runs after res.json, so it must never throw
      // into the outer catch (headers already sent).
      const isValidKithSession = /^[0-9a-f-]{36}$/i.test(kithSessionId);
      if (isValidKithSession && voiceAllowed && process.env.KITH_VOICE_URL) {
        const base = process.env.KITH_VOICE_URL.replace(/\/$/, '');
        axios
          .post(
            `${base}/speak/${kithSessionId}`,
            { text: botResponse },
            {
              timeout: 5000,
              headers: { 'x-kith-secret': process.env.KITH_INTERNAL_SECRET || '' },
            },
          )
          .catch((e) => console.error('[BotChat] Kith voice request error:', e.message));
      }
    } catch (error) {
      console.error('Error in bot chat:', error);
      if (usageReservation?.ok) {
        await kaoriUsage.refund(usageReservation, 'bot_chat_failed').catch(() => {});
      }
      res.status(500).json({ error: 'Failed to process bot chat' });
    }
  });

  return router;
};
