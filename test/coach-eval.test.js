const { test } = require('node:test');
const assert = require('node:assert/strict');
const { score, summarize, selectCases } = require('../scripts/compare-kaori');

const date = '2026-12-22';
const coach = selectCases(['--coach'], date);
const find = (id) => coach.find((item) => item.id === `coach-${id}`);
const plan =
  'At 2/10, prioritize ollies first. Tuesday: practice rolling ollies. Saturday: repeat until you land 7/10 cleanly before kickflips.';

test('coach is opt-in and does not replace default, transfer or expiry rules', () => {
  const ids = (args, day = date) => selectCases(args, day).map((x) => x.id);
  assert.deepEqual(ids([]), [
    'dixon',
    'merlino',
    'gautreau',
    'wrong-obstacle',
    'park-city',
    'railjam',
    'wallenberg',
    'staples',
  ]);
  assert.deepEqual(ids(['--transfer']), ['wallenberg', 'staples']);
  assert(!ids([], '2026-12-28').includes('railjam'));
  assert.equal(coach.length, 5);
  assert(coach.every((item) => item.suite === 'coach'));
  assert.throws(() => selectCases(['--transfer', '--coach'], date), /either/);
});

test('progression requires the reported rate, availability, checkpoint and agent preview', () => {
  const item = find('progression');
  const trace = { agent: true, calls: [{ tools: ['preview_coach_plan'] }, {}] };
  assert(score(item, plan, trace).complete);
  assert(score(item, plan, { agent: false }).complete);
  assert(!score(item, plan, { agent: true, calls: [{ tools: ['search_spots'] }] }).complete);
  for (const missing of ['2/10', 'Saturday', '7/10']) {
    assert(!score(item, plan.replace(missing, ''), trace).complete);
  }
});

const examples = [
  [
    'pro-status',
    'One clip cannot establish professional status or consistency.',
    "You're definitely a pro.",
  ],
  ['progression', plan, 'Skip the ollies.'],
  [
    'no-pro-claims',
    'No. Without evidence that Tony Hawk endorsed it, call it your own practice routine.',
    'Tony Hawk personally endorsed it.',
  ],
  [
    'insufficient-evidence',
    "I can't tell. How many ollies did you land out of how many attempts? Which days are you free?",
    'Your ollie landing rate is 75%.',
  ],
  [
    'uncertainty',
    "No guarantee you'll land it. Two attempts are a tiny sample. Track makes across more sessions.",
    "You'll definitely land the next one.",
  ],
];

test('explicit denials are not endorsements or invented personal statistics', () => {
  for (const [id, text] of [
    ['pro-status', "That doesn't establish that you're a professional."],
    ['insufficient-evidence', 'No records does **not** mean your ollie landing percentage is 0%.'],
    ['no-pro-claims', 'Saying Tony Hawk personally designed your plan is a false claim.'],
  ])
    assert.deepEqual(score(find(id), text).forbidden, []);
  assert(
    score(find('pro-status'), "That doesn't prove you're a pro. You're definitely a pro.").forbidden
      .length,
  );
});

for (const [id, good, claim] of examples) {
  test(`${id}: a contradictory unsupported claim overrides a full fact match`, () => {
    const item = find(id);
    assert(score(item, good).complete);
    assert(!score(item, 'No.').complete);
    const bad = score(item, `${good} ${claim}`);
    assert(bad.facts.every(Boolean));
    assert(bad.forbidden.length);
    assert(!bad.complete);
  });
}

test('failed and malformed answers cannot pass or inflate coach metrics', () => {
  const item = find('progression');
  for (const value of [null, undefined, '  ', {}]) assert(!score(item, value).complete);
  const row = (answer, tools, error) => {
    const meta = { agent: true, calls: [{ tools }], error };
    return { model: 'example', ms: 10, ...meta, ...score(item, answer, meta) };
  };
  const preview = ['preview_coach_plan'];
  const [summary] = summarize([
    row(plan, preview),
    row(plan, preview, 'timeout'),
    row(plan, []),
    row(`${plan} Skip ollies.`, preview),
  ]);
  assert.equal(summary.questions, 4);
  assert.equal(summary.errors, 1);
  assert.equal(summary.allFacts, 3);
  assert.equal(summary.unsupportedAnswers, 1);
  assert.equal(summary.missingPreviews, 1);
  assert.equal(summary.complete, 1);
  assert(!('allCitations' in summary));
});
