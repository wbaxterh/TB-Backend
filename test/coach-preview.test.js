const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { executeToolCall } = require('../kaori-tools');
const { previewCoachPlan } = require('../services/coachPreview');
const input = {
  sport: 'skateboarding',
  goal: 'Kickflip',
  region: 'CA',
  availability: [2, 6],
  startDate: '2027-01-01',
  skills: [
    { name: 'Kickflip', landed: 0, attempts: 10 },
    { name: 'Ollie', landed: 2, attempts: 10 },
  ],
};

function database() {
  const filters = {};
  const event = {
    title: 'Jam',
    slug: 'jam',
    startAt: new Date('2027-01-29T03:00Z'),
    timezone: 'America/Los_Angeles',
    participation: { registrationStatus: 'invite_only' },
  };
  const db = {
    collection: (name) => ({
      find: (q) => {
        filters[name] = q;
        const rows =
          name === 'events'
            ? [event, { ...event, slug: 'outside', startAt: new Date('2027-01-29T10:00Z') }]
            : [
                { _id: 'a', name: 'Ollie', url: 'ollie' },
                {
                  _id: 'b',
                  name: 'Kickflip',
                  url: 'kickflip',
                  progression: {
                    prerequisites: [{ trickId: 'a', research: { status: 'reviewed' } }],
                  },
                },
              ];
        return {
          sort() {
            return this;
          },
          limit() {
            return this;
          },
          async toArray() {
            return rows;
          },
        };
      },
    }),
  };
  return { db, filters };
}
test('coach schedules a struggling prerequisite first and uses venue dates for the last practice day', async () => {
  const { db, filters } = database();
  const plan = await previewCoachPlan(
    { ...input, events: [{ title: 'Bogus' }] },
    db,
    new Date('2026-12-29'),
  );
  assert.equal(plan.sessions[0].focus, 'Ollie');
  assert.equal(plan.guides.find((g) => g.name === 'Ollie').foundationFor, 'Kickflip');
  assert(filters.trickipedia.category.test('Skateboarding'));
  assert(!filters.trickipedia.category.test('Snowboarding'));
  assert.equal(filters.events.status, 'scheduled');
  assert(filters.events['venue.region'].test('ca'));
  assert(!filters.events['venue.region'].test('Canada'));
  assert.deepEqual(
    plan.events.map((e) => e.date),
    ['2027-01-28'],
  );
  assert.equal(plan.events[0].registrationStatus, 'invite_only');
  assert.equal(plan.events[0].eligibility, 'unknown');
});
test('chat tool and web preview agree even if calendar and guides are unavailable', async (t) => {
  const app = express();
  const db = {
    collection() {
      throw Error('offline');
    },
  };
  app.use(express.json(), require('../routes/coach')(db));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const post = (body) =>
    fetch(`http://127.0.0.1:${server.address().port}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const response = await post(input);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const plan = await response.json();
  assert.deepEqual(plan, await executeToolCall('preview_coach_plan', input, db, null));
  assert(plan.calendarUnavailable);
  assert.equal(plan.sessions.length, 8);
  for (const changes of [
    { region: { $ne: null } },
    { sport: 'invalid' },
    { skills: [{ name: 'Ollie', landed: 2, attempts: 1 }] },
    { startDate: '2027-02-30' },
  ]) {
    assert.equal((await post({ ...input, ...changes })).status, 400);
  }
});
