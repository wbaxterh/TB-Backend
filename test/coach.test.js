const assert = require('node:assert/strict');
const test = require('node:test');
const { buildCoachPlan } = require('../services/coach');

const base = {
  sport: 'skateboarding',
  goal: 'Improve my kickflip',
  startDate: '2024-02-29',
  availability: [4, 0, 4],
  skills: [],
  events: [],
};
const plan = (changes) => buildCoachPlan({ ...base, ...changes });

test('four inclusive weeks honor weekdays through leap day and DST without mutating inputs', () => {
  const original = structuredClone(base);
  const result = plan();
  assert.deepEqual(
    result.sessions.map((s) => s.date),
    [
      '2024-02-29',
      '2024-03-03',
      '2024-03-07',
      '2024-03-10',
      '2024-03-14',
      '2024-03-17',
      '2024-03-21',
      '2024-03-24',
    ],
  );
  assert.equal(result.endDate, '2024-03-27');
  assert.deepEqual(base, original);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), plan());
  assert.deepEqual(plan({ availability: [] }).sessions, []);
});

test('no evidence yields a baseline for any sport, never a rating from an empty log', () => {
  for (const sport of [
    'skateboarding',
    'snowboarding',
    'skiing',
    'bmx',
    'surfing',
    'wakeboarding',
    'mtb',
    'scooter',
    'rollerblading',
  ]) {
    const { assessment, sessions } = plan({ sport });
    assert.equal(assessment.rate, null);
    assert.equal(assessment.consistency, 'insufficient-data');
    assert.match(assessment.summary, /No attempts/);
    assert.ok(sessions.every((s) => s.focus.includes(sport)));
  }
});

test('goal match leads, counts are weighted and a short streak stays provisional', () => {
  const skills = [
    { name: 'Ollie', landed: 2, attempts: 10 },
    { name: 'Kickflip', landed: 2, attempts: 2 },
    { name: 'Manual', landed: 0, attempts: 0 },
  ];
  const { assessment, sessions } = plan({ skills });
  assert.equal(assessment.rate, 4 / 12);
  assert.match(assessment.summary, /4 of 12/);
  assert.equal(assessment.skills[0].consistency, 'insufficient-data');
  assert.equal(assessment.skills[1].rate, null);
  assert.deepEqual(
    sessions.slice(0, 3).map((s) => s.focus),
    ['Kickflip', 'Manual', 'Ollie'],
  );
});

test('updated evidence changes practice while consecutive days include recovery', () => {
  for (const [landed, level, cue] of [
    [4, 'developing', /Simplify/],
    [5, 'building', /fixed/],
    [8, 'consistent', /Alternate/],
  ]) {
    const { sessions, assessment } = plan({
      skills: [{ name: 'Kickflip', landed, attempts: 10 }],
      availability: [4, 5],
    });
    assert.equal(assessment.consistency, level);
    assert.equal(sessions[1].type, 'review');
    assert.match(sessions[4].steps[1], cue);
    assert.match(sessions[6].steps[1], /baseline/);
  }
});

test('events preserve display fields, filter on local date, and never infer eligibility', () => {
  const event = {
    title: 'Jam',
    slug: 'jam',
    startAt: '2024-03-28T01:00:00Z',
    timezone: 'America/Los_Angeles',
    timeTba: false,
    registrationStatus: 'open',
    location: 'Long Beach',
    webUrl: 'https://example.org/jam',
  };
  const { events } = plan({
    events: [
      event,
      { ...event, startAt: '2024-03-28' },
      { ...event, startAt: '2024-02-29T01:00:00Z' },
      { ...event, startAt: '2024-02-30' },
      { ...event, timezone: 'Invalid/Zone' },
      null,
      { title: 'Early', slug: 'early', startAt: new Date('2024-02-29T09:00:00Z'), timeTba: true },
    ],
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].startAt, '2024-02-29T09:00:00.000Z');
  assert.equal(events[0].registrationStatus, 'unknown');
  assert.equal(events[0].timeTba, true);
  assert.deepEqual(events[1], { ...event, date: '2024-03-27', eligibility: 'unknown' });
});

test('rejects ambiguous dates, invalid weekdays, invalid counts and duplicate evidence', () => {
  const skill = { name: 'Ollie', attempts: 2, landed: 1 };
  for (const changes of [
    { sport: ' ' },
    { goal: 'x'.repeat(501) },
    { startDate: '2023-02-29' },
    { startDate: '2024-03-01T00:00:00Z' },
    { availability: ['0'] },
    { availability: [7] },
    { skills: null },
    { events: {} },
    { skills: [null] },
    { skills: [skill, { ...skill, name: ' ollie ' }] },
    ...[-1, 3, 1.5, '1', NaN].map((landed) => ({ skills: [{ ...skill, landed }] })),
    { skills: [{ ...skill, attempts: Infinity }] },
  ])
    assert.throws(() => plan(changes), TypeError);
});
