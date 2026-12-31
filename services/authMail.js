const crypto = require('node:crypto');
const Joi = require('joi');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const emailSchema = Joi.string().max(254).email().required();
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

async function siteVerify(secret, token) {
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: new URLSearchParams({ secret, response: token }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Siteverify unavailable');
  return response.json();
}

function requireChallenge(action) {
  return async (req, res, next) => {
    const { email, turnstileToken } = req.body || {};
    if (typeof email !== 'string' || Joi.validate(email.trim(), emailSchema).error) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    req.body.email = email.trim().toLowerCase();
    const denied = () =>
      res.status(403).json({
        error:
          'Please complete the security check again. If using the app, update it or use thetrickbook.com.',
      });
    if (typeof turnstileToken !== 'string' || !turnstileToken || turnstileToken.length > 2048)
      return denied();
    const secret = process.env.TURNSTILE_SECRET_KEY;
    const hosts = (process.env.TURNSTILE_HOSTNAMES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      if (!secret || !hosts.length) throw new Error('Missing Turnstile configuration');
      const result = await siteVerify(secret, turnstileToken);
      if (result.success !== true || result.action !== action || !hosts.includes(result.hostname)) {
        console.warn('auth_mail challenge_rejected', action);
        return denied();
      }
    } catch {
      console.error('auth_mail challenge_unavailable', action);
      return res.status(503).json({ error: 'Security check unavailable. Try again shortly.' });
    }
    next();
  };
}

// Only collapse aliases for rate limiting, never for identity or delivery.
function recipientKey(email) {
  const [local, domain] = email.split('@');
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return digest(`${local.split('+')[0].replaceAll('.', '')}@gmail.com`);
  }
  return digest(email);
}

function authMail(db) {
  const state = db.collection('auth_mail');
  let index;
  // Atomic upserts across all API processes. A full bucket fails the predicate
  // and cannot be reinserted because Mongo enforces uniqueness of _id.
  async function reserve(filter, update) {
    try {
      await state.updateOne(filter, update, { upsert: true });
      return true;
    } catch (error) {
      if (error.code === 11000) return false;
      throw error;
    }
  }

  async function allowSend(email, action) {
    index ??= state.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((error) => {
      index = null;
      throw error;
    });
    await index;
    const now = Date.now();
    // Contact mail goes to a fixed support inbox. Never let a supplied reply-to
    // address consume a rider's signup or recovery budget.
    const recipient = action === 'contact' ? `contact:${recipientKey(email)}` : recipientKey(email);
    const cooldown = await reserve(
      { _id: `cooldown:${recipient}`, expiresAt: { $lte: new Date(now) } },
      { $set: { expiresAt: new Date(now + MINUTE) } },
    );
    if (!cooldown) return false;
    // Separate global budgets so a flood of new addresses cannot exhaust recovery.
    for (const [key, period, max] of [
      [recipient, HOUR, 3],
      [action, HOUR, 30],
      [action, 24 * HOUR, 150],
    ]) {
      const window = Math.floor(now / period);
      const ok = await reserve(
        { _id: `${key}:${period}:${window}`, count: { $lt: max } },
        { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((window + 1) * period) } },
      );
      if (!ok) {
        console.warn('auth_mail limited', action, key === recipient ? 'recipient' : 'global');
        return false;
      }
    }
    return true;
  }

  function codeHash(email, challengeId, code) {
    return crypto
      .createHmac('sha256', process.env.TURNSTILE_SECRET_KEY)
      .update(JSON.stringify(['signup', email, challengeId, code]))
      .digest('hex');
  }

  async function issueCode(email) {
    const challengeId = crypto.randomBytes(16).toString('hex');
    const code = crypto.randomInt(100_000_000).toString().padStart(8, '0');
    await state.updateOne(
      { _id: `signup:${digest(email)}` },
      {
        $set: {
          challengeId,
          hash: codeHash(email, challengeId, code),
          attempts: 0,
          expiresAt: new Date(Date.now() + 10 * MINUTE),
        },
      },
      { upsert: true },
    );
    return { challengeId, code };
  }

  async function consumeCode(email, challengeId, code) {
    const filter = {
      _id: `signup:${digest(email)}`,
      challengeId,
      attempts: { $lt: 5 },
      expiresAt: { $gt: new Date() },
    };
    const hash = codeHash(email, challengeId, code);
    // Count incorrect guesses atomically before checking for a matching code.
    const wrong = await state.updateOne(
      { ...filter, hash: { $ne: hash } },
      { $inc: { attempts: 1 } },
    );
    if (wrong.matchedCount) return false;
    const result = await state.deleteOne({ ...filter, hash });
    return result.deletedCount === 1;
  }
  return { allowSend, issueCode, consumeCode };
}

module.exports = { authMail, requireChallenge, digest };
