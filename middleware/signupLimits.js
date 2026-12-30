const rateLimit = require('express-rate-limit');

module.exports = function signupLimits() {
  const limit = (max, windowMs) =>
    rateLimit({
      windowMs,
      max,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many requests. Please try again later.' },
    });
  return {
    registration: limit(3, 3600000),
    recovery: limit(10, 900000),
  };
};
