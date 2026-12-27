const { test } = require('node:test');
const assert = require('node:assert/strict');
const { score } = require('../scripts/score-coach-footage');

function sample(i, outcome, guess, sport = 'skateboarding') {
  const attempt = `try-${i}`,
    sha256 = String(i).repeat(64);
  const row = {
    attempt,
    rider: `rider-${i}`,
    sha256,
    split: 'test',
    sport,
    durationMs: 4000,
    consent: {
      receipt: `release-${i}`,
      active: true,
      scope: 'coach-evaluation',
      expiresAt: '2030-01-01T00:00:00Z',
    },
    reviews: ['a', 'b'].map((reviewer) => ({
      reviewer,
      outcome,
      trick: 'ollie',
      timeMs: 2000,
      visible: { approach: true, execution: true, landing: true, exit: true },
    })),
  };
  return [row, { attempt, sha256, outcome: guess, trick: 'ollie', timeMs: 2100 }];
}
const run = (...samples) =>
  score(
    samples.map((s) => s[0]),
    samples.map((s) => s[1]).reverse(),
    Date.UTC(2026, 11, 27),
  );
test('counts false makes, unsupported calls and abstentions separately by sport', () => {
  const report = run(
    sample(1, 'missed', 'landed'),
    sample(2, 'landed', 'unclear'),
    sample(3, 'unclear', 'landed', 'snowboarding'),
    sample(4, 'landed', 'landed'),
  );
  assert.equal(report.overall.falseLandings, 1);
  assert.equal(report.overall.abstained, 1);
  assert.equal(report.overall.outcomeAccuracy, 1 / 3);
  assert.equal(report.overall.trickAccuracy, 2 / 3);
  assert.equal(report.overall.meanAbsoluteErrorMs, 100);
  assert.equal(report.bySport.snowboarding.unsupportedCalls, 1);
  assert.equal(report.bySport.snowboarding.outcomeAccuracy, null);
  assert(!JSON.stringify(report).includes('rider-'));
});
test('rejects invalid consent, weak labels and predictions from another clip', () => {
  for (const change of [
    (r) => {
      r.consent.active = false;
    },
    (r) => {
      r.consent.expiresAt = '2025-01-01T00:00:00Z';
    },
    (r) => {
      r.consent.expiresAt = '2030-02-31T00:00:00Z';
    },
    (r) => {
      r.consent.scope = 'public-post';
    },
    (r) => {
      r.reviews[1].reviewer = 'a';
    },
    (r) => {
      r.reviews[1].visible.exit = false;
    },
    (r) => {
      r.reviews[1].outcome = 'missed';
    },
    (r) => {
      r.reviews[1].timeMs = 3000;
    },
    (_, p) => {
      p.sha256 = 'f'.repeat(64);
    },
    (_, p) => {
      p.timeMs = 4000;
    },
  ]) {
    const pair = sample(1, 'landed', 'landed');
    change(...pair);
    assert.throws(() => run(pair));
  }
});
test('alternate views, duplicate footage and rider leakage cannot inflate scores', () => {
  const one = sample(1, 'landed', 'landed'),
    two = sample(2, 'landed', 'landed');
  assert.throws(() => run(one, one), /Duplicate/);
  assert.throws(() => run(one, [{ ...two[0], attempt: one[0].attempt }, two[1]]), /Duplicate/);
  const train = { ...two[0], split: 'train', rider: one[0].rider };
  assert.throws(() => score([one[0], train], [one[1]], Date.UTC(2026, 11, 27)), /both splits/);
});
