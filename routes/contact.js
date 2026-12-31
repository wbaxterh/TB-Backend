const express = require('express');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');
const { authMail, requireChallenge } = require('../services/authMail');

module.exports = (db) => {
  const router = express.Router();
  const mail = authMail(db);
  const limited = { error: 'Too many messages. Please try again later.' };
  const limit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: limited,
  });
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASSWORD,
    },
  });

  router.post('/send-email', limit, requireChallenge('contact'), async (req, res) => {
    const { name, email, message } = req.body;
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 120 ||
      /[\r\n]/.test(name) ||
      typeof message !== 'string' ||
      !message.trim() ||
      message.length > 5000
    ) {
      return res
        .status(400)
        .json({ error: 'Enter a name and a message of up to 5,000 characters.' });
    }
    try {
      if (!(await mail.allowSend(email, 'contact'))) return res.status(429).json(limited);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: 'admin@thetrickbook.com',
        replyTo: email,
        subject: 'New TrickBook support message',
        text: `From: ${name.trim()} <${email}>\n\n${message.trim()}`,
      });
      console.info('auth_mail sent contact');
      return res.json({ success: true });
    } catch {
      console.error('auth_mail failed contact');
      return res
        .status(503)
        .json({ error: 'Could not send your message. Please try again later.' });
    }
  });
  return router;
};
