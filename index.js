require('dotenv').config();

// Error tracking is opt-in: with no SENTRY_DSN the SDK is never loaded.
const Sentry = process.env.SENTRY_DSN ? require('@sentry/node') : null;
if (Sentry) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'production',
    release: process.env.APP_VERSION || undefined,
    tracesSampleRate: 0,
    sendDefaultPii: false,
  });
}

const express = require('express');
const http = require('http');
const app = express();

// Trust the first proxy hop (AWS LB / nginx / Cloudflare). Required for
// express-rate-limit v7+ to correctly identify clients via X-Forwarded-For,
// otherwise it throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every limited
// endpoint (registration, login, etc.).
app.set('trust proxy', 1);

const { connectToDatabase, closeDatabase } = require('./db');
const { initializeSocket } = require('./socket/index');
const notificationSender = require('./services/notificationSender');
const reminderPlanner = require('./services/reminderPlanner');
const receiptsPoller = require('./workers/receiptsPoller');
const reminderSender = require('./workers/reminderSender');
const graphProjector = require('./workers/graphProjector');
const { applyCollectionSchemas, describeSummary } = require('./schemas/apply');

const helmet = require('helmet');
const compression = require('compression');
const config = require('config');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const path = require('path');
const bodyParser = require('body-parser');

// Create HTTP server for Socket.IO
const server = http.createServer(app);

// Initialize Socket.IO and attach to app for use in routes
const io = initializeSocket(server);
app.set('io', io);

// CORS whitelist — mobile apps bypass CORS (no browser), so this only affects web
const allowedOrigins = [
  'https://thetrickbook.com',
  'https://www.thetrickbook.com',
  'https://api.thetrickbook.com',
  'http://localhost:3000',
  'http://localhost:3002',
  'http://localhost:8081',
  ...(process.env.CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
];
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, server-to-server)
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  }),
);
app.use(express.static(path.join(__dirname, 'public')));
// Stripe signs the raw request body. The webhook must see bytes, not a parsed
// object, so it gets its own body parser ahead of the JSON parser below.
app.use('/api/payments/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '10mb' }));
app.use(helmet());
app.use(compression());
app.use(bodyParser.json());

// One-line request logger — keeps lock-screen/push debugging visible.
// Health probes are skipped so uptime checks do not flood the log.
const HEALTH_PATHS = new Set(['/health', '/api/health']);
app.use((req, res, next) => {
  if (HEALTH_PATHS.has(req.path)) return next();
  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    const loggedUrl = req.path.startsWith('/api/newsletter/')
      ? req.path.replace(/\/(unsubscribe|click|open)\/[^/]+$/, '/$1/[redacted]')
      : req.originalUrl;
    console.log(`[req] ${req.method} ${loggedUrl} → ${res.statusCode} (${ms}ms)`);
  });
  next();
});

async function startServer() {
  // Connect to MongoDB FIRST — single shared connection
  const db = await connectToDatabase();
  io.riderDatabase = db;

  // Liveness/readiness probe: no auth, no rate limit, nothing sensitive in the body.
  app.use(['/health', '/api/health'], require('./routes/health')(db));

  // Rate limiting for auth endpoints
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 20, // 20 attempts per window
    message: { error: 'Too many login attempts, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
  });
  const registrationLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 3, // 3 registrations per hour per IP
    message: { error: 'Too many accounts created, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Mount routes — pass db to factory functions
  app.use('/api/auth', authLimiter);
  app.use('/api/safety/password', authLimiter);
  app.use('/api/safety/report', authLimiter);
  app.use('/api/safety', require('./routes/riderSafety').routes(db));
  app.use(
    ['/api/users/request-verification', '/api/users/forgot-password', '/api/users/reset-password'],
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 10,
      message: { error: 'Too many requests. Try again in 15 minutes.' },
      standardHeaders: true,
      legacyHeaders: false,
    }),
  );
  // Only rate-limit account creation (POST /api/users), not every /api/users/* read
  app.use('/api/users', (req, res, next) => {
    if (req.method === 'POST' && (req.path === '/' || req.path === '')) {
      return registrationLimiter(req, res, next);
    }
    next();
  });
  app.use('/api/categories', require('./routes/categories')(db));
  app.use('/api/listing', require('./routes/listing')(db));
  app.use('/api/listings', require('./routes/listings')(db));
  app.use('/api/user', require('./routes/user')(db));
  app.use('/api/portfolios', require('./routes/portfolios')(db));
  app.use('/api/users', require('./routes/users')(db));
  app.use('/api/riders', require('./routes/riders')(db));
  app.use('/api/sitemap', require('./routes/sitemap')(db));
  app.use('/api/auth', require('./routes/auth')(db));
  app.use('/api/blog', require('./routes/blog')(db));
  app.use('/api/my', require('./routes/my'));
  app.use('/api/push-tokens', require('./routes/pushTokens')(db));
  app.use(
    '/api/users/me/notification-preferences',
    require('./routes/notificationPreferences')(db),
  );
  app.use('/api/users/me/reminder-cadence', require('./routes/reminderCadence')(db));
  app.use('/api/image', require('./routes/image')(db));
  app.use('/api/blogImage', require('./routes/blogImage'));
  app.use('/api/contact', require('./routes/contact')(db));
  app.use('/api/trickipedia', require('./routes/trickipedia')(db));
  app.use('/api/trickImage', require('./routes/trickImage'));
  app.use('/api/spots', require('./routes/spots')(db));
  app.use('/api/spotlists', require('./routes/spotlists')(db));
  app.use('/api/events', require('./routes/events')(db));
  app.use(
    '/api/coach',
    rateLimit({
      windowMs: 60000,
      max: 30,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Please wait a minute before previewing another plan.' },
    }),
    require('./routes/coach')(db),
  );
  app.use('/api/shops', require('./routes/shops')(db));
  app.use('/api/payments', require('./routes/payments')(db));
  app.use('/api/mobile-billing', require('./routes/mobileBilling')(db));
  app.use('/api/media', require('./routes/media')(db));
  app.use('/api/feed', require('./routes/feed')(db));
  app.use('/api/upload', require('./routes/upload'));
  app.use('/api/dm', require('./routes/dm')(db));
  app.use('/api/companion', require('./routes/companionProfile')(db));
  app.use('/api/couch', require('./routes/couch')(db));
  app.use('/api/spot-reviews', require('./routes/spotReviews')(db));
  app.use('/api/newsletter', require('./routes/newsletter')(db));
  app.use('/api/bot-chat', require('./routes/botChat')(db));
  app.use('/api/spot-tricks', require('./routes/spotTrickHistory')(db));
  app.use('/api/performances', require('./routes/performances')(db));
  app.use('/api/stats', require('./routes/stats')(db));
  app.use('/api/analytics', require('./routes/analytics')(db));
  app.use('/api/client', require('./routes/clientSystem')(db));
  app.use('/api/recommendations', require('./routes/recommendations')(db));
  // Public, read-only Streamable HTTP MCP endpoint for ChatGPT, Claude, and other agents.
  app.use('/mcp', require('./mcp/public-router')(db));

  // Notification subsystem — initialize sender/planner (creates indexes) and
  // start the receipts poller + reminder sender workers.
  notificationSender.init(db);
  reminderPlanner.init(db);
  receiptsPoller.start(db);
  reminderSender.start(db);
  await graphProjector.start(db);

  // Final error handler: report to Sentry when configured, never leak a stack
  // trace, and turn the CORS callback's rejection into a 403 instead of a 500.
  if (Sentry) Sentry.setupExpressErrorHandler(app);
  app.use((error, req, res, _next) => {
    const corsRejected = error?.message === 'Not allowed by CORS';
    const status = corsRejected ? 403 : error?.status || error?.statusCode || 500;
    if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}:`, error);
    if (res.headersSent) return;
    res.status(status).json({
      error: status >= 500 ? 'Internal server error' : error?.message || 'Request failed',
    });
  });

  const port = process.env.PORT || config.get('port');
  server.listen(port, () => {
    console.log(`Server started on port ${port}...`);
    console.log(`Socket.IO listening for connections`);
  });

  // Collection validators live in schemas/ and are pushed on every boot. The default
  // action is warn (server-side log only); SCHEMA_VALIDATION_ACTION=error rejects writes.
  applyCollectionSchemas(db)
    .then((summary) => console.log(`[schema] ${describeSummary(summary)}`))
    .catch((error) => console.error('[schema] validators not applied:', error.message));
}

// Graceful shutdown
function gracefulShutdown(signal) {
  console.log(`${signal} received. Shutting down gracefully...`);
  receiptsPoller.stop();
  reminderSender.stop();
  graphProjector.stop();
  server.close(async () => {
    await closeDatabase();
    process.exit(0);
  });
  setTimeout(() => {
    console.error('Could not close connections in time, forcefully shutting down');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
