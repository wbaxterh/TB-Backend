const assert = require('node:assert/strict');
const test = require('node:test');
const { buildCoachPlan } = require('../services/coach');

const skill = (name, landed = 2, attempts = 10) => ({ name, landed, attempts });
const plan = (changes = {}) =>
  buildCoachPlan({
    sport: 'skateboarding',
    goal: 'Land kickflips',
    availability: [6],
    startDate: '2026-12-26',
    skills: [],
    events: [],
    ...changes,
  });
const steps = (session) => session.steps.join(' ');

test('each preview sport has a concrete starting drill without a named trick', () => {
  for (const [sport, cue] of Object.entries({
    skateboarding: /bolts/,
    snowboarding: /bindings/,
    skiing: /outside ski/,
    bmx: /pedals/,
    surfing: /stringer/,
    wakeboarding: /handle/,
    scooter: /bars square/,
    longboarding: /footbrake/,
    'inline skating': /staggered skates/,
  })) {
    const result = plan({ sport, goal: 'Better balance' });
    assert.match(steps(result.sessions[0]), cue, sport);
    assert.match(result.nextStep, /first set.*10/);
  }
});

test('goal alone can select technique; trick names never cross sports', () => {
  assert.match(steps(plan().sessions[0]), /flick.*nose/);
  const skate = plan({ goal: 'Higher ollies' }).sessions;
  assert.match(steps(skate[0]), /snap the tail/);
  assert.match(steps(skate[1]), /back knee sooner/);
  assert.match(steps(skate[2]), /chalk line/);
  assert.match(steps(skate[3]), /original pop mark/);
  const snow = plan({ sport: 'snowboarding', skills: [skill('Ollie')] });
  assert.match(steps(snow.sessions[0]), /tail rebounds/);
  assert.doesNotMatch(steps(snow.sessions[0]), /bolts/);
});

test('snowboard front boards and boardslides teach distinct orientation and flat base', () => {
  for (const [name, cue] of [
    ['Boardslide', /chest faces the exit/],
    ['Front Board', /back leads/],
    ['FS Boardslide', /back leads/],
    ['Frontside Boardslide', /back leads/],
  ]) {
    const { sessions } = plan({ sport: 'snowboarding', skills: [skill(name)] });
    assert.match(steps(sessions[0]), cue);
    assert.match(steps(sessions[0]), /50-50.*base flat/);
    assert.match(steps(sessions[2]), /on-snow pivot/);
  }
});

test('verified foundation comes before a plural goal and guide cues stay skill-specific', () => {
  const guides = [{ name: 'OLLIE', foundationFor: 'Kickflip', cue: 'Brush the nose forward.' }];
  const result = plan({
    skills: [skill('Manual', 0), skill('Kickflip'), skill('Ollie', 2, 3)],
    guides,
  });
  const [first, second] = result.sessions;
  assert.equal(first.focus, 'Ollie');
  assert.match(steps(first), /Brush the nose forward/);
  assert.equal(second.focus, 'Kickflip');
  assert.match(steps(second), /First check Ollie.*8 of the last 10.*flick/);
  assert.doesNotMatch(steps(second), /Brush the nose/);
  assert.match(result.assessment.skills[0].reason, /foundation for Kickflip.*2\/3/);
  assert.match(result.assessment.skills[1].reason, /goal/);
  assert.match(result.nextStep, /Ollie.*7 more/);
  const ready = plan({ skills: [skill('Ollie', 9), skill('Kickflip')], guides });
  assert.equal(ready.sessions[0].focus, 'Kickflip');
  assert.doesNotMatch(steps(ready.sessions[0]), /First check/);
});

test('practice rotates across a weekend, reviews never consume skill slots', () => {
  const skills = ['A', 'B', 'C', 'D', 'E', 'F'].map((name) => skill(name));
  const result = plan({ skills, availability: [6, 0] });
  const practice = result.sessions.filter((s) => s.type === 'practice');
  assert.deepEqual(
    practice.map((s) => s.focus),
    ['A', 'B', 'C', 'D'],
  );
  assert.deepEqual(
    practice.map((s) => new Date(s.date).getUTCDay()),
    [6, 0, 6, 0],
  );
  assert.deepEqual(result.unscheduledSkills, ['E', 'F']);
  assert.match(result.nextStep, /slots ran out/);
  assert.deepEqual(
    plan({ skills, availability: [] }).unscheduledSkills,
    skills.map((s) => s.name),
  );
});

test('the same trick gets different tracking for first makes and consistency', () => {
  const skills = [skill('Ollie', 0, 0)];
  const first = plan({ skills, goal: 'My first ollie' });
  assert.match(first.nextStep, /Ollie.*10 more/);
  assert.match(steps(first.sessions[0]), /first miss/);
  assert.match(steps(plan({ skills, goal: 'Consistent ollies' }).sessions[0]), /clean streak/);
});

test('daily availability still spaces practice across week boundaries', () => {
  const { sessions } = plan({ availability: [0, 1, 2, 3, 4, 5, 6] });
  assert.equal(sessions.length, 28);
  assert.equal(sessions.filter((s) => s.type === 'practice').length, 14);
  assert.ok(sessions.every((s, i) => !i || s.type !== sessions[i - 1].type));
});
