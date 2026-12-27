// Offline only. Score one primary view per attempt, never upload footage or print rider IDs.
const { readFileSync } = require('node:fs');
const { sports } = require('../services/coachPreview');

function check(condition, message) {
  if (!condition) throw Error(message);
}
const id = (value) => typeof value === 'string' && /^[a-z0-9_-]{1,80}$/i.test(value);
const validTime = (value, duration) =>
  Number.isSafeInteger(value) && value >= 0 && value < duration;
const outcomes = ['landed', 'missed', 'unclear'];

function activeUntil(value, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value))
    return false;
  const expires = Date.parse(value);
  const normalized = value.includes('.') ? value : value.replace('Z', '.000Z');
  return expires > now && new Date(expires).toISOString() === normalized;
}

function validateManifest(rows, now) {
  check(Array.isArray(rows) && rows.length, 'Expected a nonempty manifest');
  const riders = new Map(),
    attempts = new Set(),
    clips = new Set();
  for (const row of rows) {
    const { attempt, rider, split, sport, sha256, durationMs, consent } = row;
    check(
      id(attempt) && id(rider) && sports.includes(sport) && ['train', 'test'].includes(split),
      'Invalid attempt metadata',
    );
    check(
      typeof sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(sha256) &&
        Number.isSafeInteger(durationMs) &&
        durationMs > 0,
      'Invalid clip digest or duration',
    );
    check(
      id(consent?.receipt) &&
        consent.active === true &&
        consent.scope === 'coach-evaluation' &&
        activeUntil(consent.expiresAt, now),
      'Missing, expired or withdrawn evaluation consent',
    );
    check(!attempts.has(attempt) && !clips.has(sha256), 'Duplicate attempt or clip');
    check(!riders.has(rider) || riders.get(rider) === split, 'Rider appears in both splits');
    riders.set(rider, split);
    attempts.add(attempt);
    clips.add(sha256);
  }
}

function truth(row) {
  const { reviews, durationMs } = row;
  check(Array.isArray(reviews) && reviews.length === 2, 'Two independent reviews required');
  const [a, b] = reviews;
  check(a.reviewer !== b.reviewer, 'Reviewers must be distinct');
  for (const r of reviews) {
    check(
      id(r.reviewer) && r.reviewer !== row.rider && outcomes.includes(r.outcome),
      'Invalid reviewer or outcome',
    );
    if (r.outcome === 'unclear') continue;
    check(id(r.trick) && validTime(r.timeMs, durationMs), 'Invalid reference trick or timestamp');
    check(
      ['approach', 'execution', 'landing', 'exit'].every((key) => r.visible?.[key] === true),
      'Incomplete view must be unclear',
    );
  }
  check(a.outcome === b.outcome, 'Resolve outcome disagreement before scoring');
  if (a.outcome === 'unclear') return { outcome: 'unclear' };
  check(
    a.trick === b.trick && Math.abs(a.timeMs - b.timeMs) <= 250,
    'Resolve trick or timing disagreement before scoring',
  );
  return { outcome: a.outcome, trick: a.trick, timeMs: (a.timeMs + b.timeMs) / 2 };
}

function metrics(pairs) {
  let clear = 0,
    correct = 0,
    tricks = 0,
    abstained = 0,
    falseLandings = 0,
    unsupportedCalls = 0,
    misses = 0,
    timed = 0,
    error = 0;
  for (const { reference, prediction } of pairs) {
    if (prediction.outcome === 'unclear') abstained++;
    if (reference.outcome === 'unclear') {
      if (prediction.outcome !== 'unclear') unsupportedCalls++;
      continue;
    }
    clear++;
    if (reference.outcome === 'missed') {
      misses++;
      if (prediction.outcome === 'landed') falseLandings++;
    }
    if (prediction.outcome === 'unclear') continue;
    if (prediction.outcome === reference.outcome) correct++;
    if (prediction.trick === reference.trick) tricks++;
    timed++;
    error += Math.abs(prediction.timeMs - reference.timeMs);
  }
  return {
    attempts: pairs.length,
    clear,
    misses,
    falseLandings,
    unclear: pairs.length - clear,
    unsupportedCalls,
    abstained,
    outcomeAccuracy: clear ? correct / clear : null,
    trickAccuracy: clear ? tricks / clear : null,
    timed,
    meanAbsoluteErrorMs: timed ? error / timed : null,
  };
}

function score(rows, predictions, now = Date.now()) {
  validateManifest(rows, now);
  const test = rows.filter((row) => row.split === 'test');
  check(
    test.length && Array.isArray(predictions) && predictions.length === test.length,
    'Require one prediction per test attempt',
  );
  const byId = new Map(predictions.map((p) => [p.attempt, p]));
  const pairs = test.map((row) => {
    const prediction = byId.get(row.attempt);
    check(
      prediction?.sha256 === row.sha256 && outcomes.includes(prediction.outcome),
      'Missing prediction or wrong clip',
    );
    if (prediction.outcome !== 'unclear') {
      check(
        id(prediction.trick) && validTime(prediction.timeMs, row.durationMs),
        'Invalid predicted trick or timestamp',
      );
    }
    return { sport: row.sport, reference: truth(row), prediction };
  });
  const bySport = {};
  for (const sport of new Set(pairs.map((p) => p.sport)))
    bySport[sport] = metrics(pairs.filter((p) => p.sport === sport));
  return { overall: metrics(pairs), bySport };
}

if (require.main === module) {
  try {
    check(
      process.argv.length === 4,
      'Usage: npm run kaori:footage -- manifest.json predictions.json',
    );
    const [manifest, predictions] = process.argv
      .slice(2)
      .map((path) => JSON.parse(readFileSync(path, 'utf8')));
    console.log(JSON.stringify(score(manifest, predictions), null, 2));
  } catch (error) {
    console.error(
      error instanceof SyntaxError || error.code || error instanceof TypeError
        ? 'Unreadable or malformed evaluation inputs'
        : error.message,
    );
    process.exitCode = 1;
  }
}
module.exports = { score };
