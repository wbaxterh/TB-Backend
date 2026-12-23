const { buildCoachPlan } = require('./coach');
const escapeRegex = require('../utils/escapeRegex');

const sports = [
  'skateboarding',
  'snowboarding',
  'skiing',
  'bmx',
  'surfing',
  'wakeboarding',
  'scooter',
  'longboarding',
  'inline skating',
];
const tool = {
  type: 'function',
  function: {
    name: 'preview_coach_plan',
    description:
      'Preview a practice schedule using only rider-reported attempts. Ask for missing sport, goal, days and counts. Never invent counts, professional status, footage analysis or eligibility. No saves or bookings.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sport', 'goal', 'availability', 'skills'],
      properties: {
        sport: { type: 'string', enum: sports },
        goal: { type: 'string' },
        availability: {
          type: 'array',
          description: 'Available weekdays, Sunday 0 through Saturday 6',
          items: { type: 'integer', minimum: 0, maximum: 6 },
        },
        skills: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name', 'landed', 'attempts'],
            properties: {
              name: { type: 'string' },
              landed: { type: 'integer' },
              attempts: { type: 'integer' },
            },
          },
        },
        startDate: { type: 'string', description: 'YYYY-MM-DD if requested, otherwise omit' },
        region: {
          type: 'string',
          description: 'Optional state or province name as listed on the calendar',
        },
      },
    },
  },
};

// Use only unique, sport-specific names and reviewed edges between logged skills.
async function skillGuides(db, plan) {
  const skills = plan.assessment.skills;
  if (!skills.length) return [];
  const rows = await db
    .collection('trickipedia')
    .find(
      {
        category: new RegExp(`^${escapeRegex(plan.sport)}$`, 'i'),
        name: { $in: skills.map((s) => new RegExp(`^${escapeRegex(s.name)}$`, 'i')) },
      },
      { projection: { name: 1, url: 1, 'progression.prerequisites': 1 }, maxTimeMS: 1500 },
    )
    .limit(41)
    .toArray();
  if (rows.length > 40) return [];
  const unique = rows.filter(
    (r) => rows.filter((x) => x.name.toLowerCase() === r.name.toLowerCase()).length === 1,
  );
  const guides = [];
  for (const skill of skills) {
    const row = unique.find((r) => r.name.toLowerCase() === skill.name.toLowerCase());
    if (!row || !row.url || !/^[a-z0-9_-]+$/i.test(row.url)) continue;
    const target = unique.find(
      (t) =>
        t !== row &&
        t.progression?.prerequisites?.some(
          (edge) =>
            String(edge.trickId) === String(row._id) && edge.research?.status === 'reviewed',
        ),
    );
    guides.push({
      name: row.name,
      webUrl: `https://thetrickbook.com/trickipedia/${plan.sport.replaceAll(' ', '-')}/${row.url}`,
      ...(target ? { foundationFor: target.name } : {}),
    });
  }
  return guides;
}

async function previewCoachPlan(input, db, now = new Date()) {
  const {
    sport,
    goal,
    availability,
    skills,
    startDate = now.toISOString().slice(0, 10),
    region = '',
  } = input || {};
  if (
    !sports.includes(sport) ||
    typeof region !== 'string' ||
    region.length > 64 ||
    typeof startDate !== 'string' ||
    !/^\d{4}-\d\d-\d\d$/.test(startDate)
  )
    return { error: 'Check your sport, region and start date (YYYY-MM-DD).' };
  const params = { sport, goal, availability, skills, startDate };
  if (!Array.isArray(skills) || skills.length > 20) return { error: 'Provide up to 20 skills.' };
  // Validate before a database read. Never pass user-provided events to the planner.
  let plan;
  try {
    plan = buildCoachPlan({ ...params, events: [] });
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) return { error: err.message };
    throw err;
  }
  const start = Date.parse(startDate);
  const filter = {
    sports: sport === 'inline skating' ? { $in: ['inline skating', 'rollerblading'] } : sport,
    status: 'scheduled',
    eventKinds: /\b(competition|contest|rail[- ]?jam|clinic|jam|race)\b/i,
    startAt: {
      $gte: new Date(Math.max(now.getTime(), start - 86400000)),
      $lt: new Date(Date.parse(plan.endDate) + 2 * 86400000),
    },
  };
  if (region.trim()) filter['venue.region'] = new RegExp(`^${escapeRegex(region.trim())}$`, 'i');
  const guides = await skillGuides(db, plan).catch(() => []);
  const foundations = guides.filter((g) => g.foundationFor).map((g) => g.name.toLowerCase());
  let rows;
  let calendarUnavailable = false;
  try {
    rows = await db
      .collection('events')
      .find(filter, {
        projection: {
          title: 1,
          slug: 1,
          startAt: 1,
          timezone: 1,
          timeTba: 1,
          'venue.city': 1,
          'venue.region': 1,
          'participation.registrationStatus': 1,
        },
        maxTimeMS: 2000,
      })
      .sort({ startAt: 1, _id: 1 })
      .limit(30)
      .toArray();
  } catch {
    rows = [];
    calendarUnavailable = true;
  }
  const events = [];
  for (const e of rows) {
    if (!e.title || !e.timezone || !e.slug || !/^[a-z0-9_-]+$/i.test(e.slug)) continue;
    events.push({
      title: e.title,
      slug: e.slug,
      startAt: e.startAt,
      timezone: e.timezone,
      timeTba: e.timeTba !== false,
      registrationStatus: e.participation?.registrationStatus || 'unknown',
      location: [e.venue?.city, e.venue?.region].filter(Boolean).join(', '),
      webUrl: `https://thetrickbook.com/events/${e.slug}`,
    });
  }
  if (events.length || foundations.length)
    plan = buildCoachPlan({ ...params, events, foundations });
  return { ...plan, events: plan.events.slice(0, 6), guides, calendarUnavailable };
}
module.exports = { previewCoachPlan, tool };
