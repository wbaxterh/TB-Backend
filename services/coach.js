const { sessionDetails } = require('./coachDrills');

const DAY = 86400000;
const PHASES = ['Baseline', 'Repeat', 'Vary', 'Recheck'];
const DAYS = PHASES.length * 7;

function text(value, field, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
    throw new TypeError(`${field} must be a nonempty string up to ${limit} characters`);
  }
  return value.trim();
}

function list(value, field, limit) {
  if (!Array.isArray(value) || value.length > limit) {
    throw new TypeError(`${field} must be an array of at most ${limit} entries`);
  }
  return value;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dateAt(start, offset) {
  return new Date(start + offset * DAY).toISOString().slice(0, 10);
}

function weekdays(input) {
  const days = new Set(list(input, 'availability', 7));
  for (const day of days) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new TypeError('availability must contain weekday numbers from 0 to 6');
    }
  }
  return [...days].sort((a, b) => a - b);
}

// Coaching thresholds describe logged reps only. A short streak needs a larger sample.
function consistency(landed, attempts) {
  if (attempts < 10) return 'insufficient-data';
  if (landed / attempts >= 0.8) return 'consistent';
  if (landed / attempts >= 0.5) return 'building';
  return 'developing';
}

function words(value) {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function prioritize(skill, target, guides, foundations) {
  const key = skill.name.toLowerCase();
  const name = words(skill.name);
  const matches = target.includes(` ${name} `) || target.includes(` ${name}s `);
  const foundationFor = guides.get(key)?.foundationFor;
  const foundation = (foundationFor || foundations.has(key)) && skill.consistency !== 'consistent';
  const reasons = [];
  if (foundation)
    reasons.push(`Practice this foundation${foundationFor ? ` for ${foundationFor}` : ''} first.`);
  if (matches) reasons.push('You named this in your goal.');
  const evidenceReason = {
    'insufficient-data': skill.attempts
      ? 'Too few attempts to judge consistency.'
      : 'Start a baseline.',
    developing: 'Below half landed. Isolate one movement.',
    building: 'Repeat the same setup to build control.',
    consistent: 'At least 80% landed. Test one small variation.',
  };
  reasons.push(`${skill.landed}/${skill.attempts} logged. ${evidenceReason[skill.consistency]}`);
  skill.reason = reasons.join(' ');
  return foundation ? 0 : matches ? 1 : 2;
}

function assess(skills, goal, guides, foundations) {
  const names = new Set();
  let landed = 0;
  let attempts = 0;
  const evidence = [];
  for (const skill of list(skills, 'skills', 200)) {
    const name = text(skill?.name, 'skills.name', 120);
    const key = name.toLowerCase();
    if (names.has(key)) throw new TypeError(`Duplicate skill: ${name}`);
    names.add(key);
    const { landed: hits, attempts: tries } = skill;
    if (!Number.isSafeInteger(hits) || !Number.isSafeInteger(tries) || hits < 0 || hits > tries) {
      throw new TypeError(`${name}: expected integer counts with 0 <= landed <= attempts`);
    }
    attempts += tries;
    landed += hits;
    if (!Number.isSafeInteger(attempts)) throw new TypeError('Too many total attempts');
    evidence.push({
      name,
      landed: hits,
      attempts: tries,
      rate: tries ? hits / tries : null,
      consistency: consistency(hits, tries),
    });
  }
  const target = ` ${words(goal)} `;
  const priority = new Map(evidence.map((s) => [s, prioritize(s, target, guides, foundations)]));
  evidence.sort((a, b) => priority.get(a) - priority.get(b) || (a.rate ?? -1) - (b.rate ?? -1));
  const summary = attempts
    ? `You landed ${landed} of ${attempts} logged attempts. ${attempts < 10 ? 'Log at least 10 attempts per skill before judging consistency.' : 'Compare each skill against its own baseline.'}`
    : 'No attempts logged yet. Start with a comfortable movement and record your first set.';
  return {
    summary,
    landed,
    attempts,
    rate: attempts ? landed / attempts : null,
    consistency: consistency(landed, attempts),
    skills: evidence,
  };
}

function eventDate(startAt, timezone) {
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone ?? 'UTC' });
  if (validDate(startAt)) return startAt;
  if (!(startAt instanceof Date)) {
    if (typeof startAt !== 'string' || !validDate(startAt.slice(0, 10))) return null;
    if (
      !/^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(
        startAt.slice(10),
      )
    )
      return null;
  }
  const instant = new Date(startAt);
  if (!Number.isFinite(instant.getTime())) return null;
  return formatter.format(instant);
}

function eventDetails(event) {
  const { timeTba, location, webUrl } = event;
  const status = event.registrationStatus ?? event.participation?.registrationStatus;
  return {
    timeTba: typeof timeTba === 'boolean' ? timeTba : null,
    registrationStatus: typeof status === 'string' ? status : 'unknown',
    location:
      typeof location === 'string' || (location && typeof location === 'object')
        ? JSON.parse(JSON.stringify(location))
        : null,
    webUrl: typeof webUrl === 'string' && /^https?:\/\//i.test(webUrl) ? webUrl : null,
    eligibility: 'unknown',
  };
}

function calendarEntry(event) {
  const title = text(event.title, 'events.title', 300);
  const slug = text(event.slug, 'events.slug', 300);
  const timezone = event.timezone ? text(event.timezone, 'events.timezone', 100) : null;
  const date = eventDate(event.startAt, timezone);
  if (!date) return null;
  const startAt = event.startAt instanceof Date ? event.startAt.toISOString() : event.startAt;
  return { title, slug, startAt, timezone, date, ...eventDetails(event) };
}

// Treat the event feed as optional context. Never infer enrollment from a calendar entry.
function calendar(events, startDate, endDate) {
  const result = [];
  for (const event of list(events, 'events', 1000)) {
    if (!event?.startAt) continue;
    try {
      const entry = calendarEntry(event);
      if (entry && entry.date >= startDate && entry.date <= endDate) result.push(entry);
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
    }
  }
  return result.sort((a, b) => a.date.localeCompare(b.date));
}

function schedule(start, availability, skills, sport, goal, guides) {
  const sessions = [];
  const visits = new Map();
  const available = (offset) => availability.includes(new Date(start + offset * DAY).getUTCDay());
  let practice = 0;
  let lastPractice = -2;
  for (let offset = 0; offset < DAYS; offset++) {
    if (!available(offset)) continue;
    const week = Math.floor(offset / 7);
    const date = dateAt(start, offset);
    // Alternate which day leads an isolated pair, even across a plan-week boundary.
    const defer =
      week % 2 === 1 &&
      offset + 1 < DAYS &&
      !available(offset - 1) &&
      available(offset + 1) &&
      !available(offset + 2);
    const review = offset === lastPractice + 1 || defer;
    const skill = skills.length ? skills[(review ? practice - 1 : practice) % skills.length] : null;
    const focus = skill?.name ?? `${sport} fundamentals for ${goal}`;
    const guide = guides.get(skill?.name.toLowerCase());
    const prerequisite = skills.find(
      (s) =>
        s.consistency !== 'consistent' &&
        guides.get(s.name.toLowerCase())?.foundationFor?.toLowerCase() ===
          skill?.name.toLowerCase(),
    );
    sessions.push({
      date,
      week: week + 1,
      phase: PHASES[week],
      focus,
      ...sessionDetails({
        sport,
        goal,
        skill,
        guide,
        prerequisite,
        week,
        visits: visits.get(focus) ?? 0,
        review,
      }),
    });
    if (!review) {
      lastPractice = offset;
      visits.set(focus, (visits.get(focus) ?? 0) + 1);
      practice++;
    }
  }
  const unscheduledSkills = skills.filter((s) => !visits.has(s.name)).map((s) => s.name);
  return { sessions, unscheduledSkills };
}

function nextStep(availability, skills, unscheduledSkills) {
  if (!availability.length) return 'Choose at least one available weekday to schedule practice.';
  const short = skills.find((s) => s.attempts < 10 && !unscheduledSkills.includes(s.name));
  const action = !skills.length
    ? 'Pick one comfortable movement. Record makes and attempts for your first set and build toward 10 across sessions.'
    : short
      ? `${short.name}: log ${10 - short.attempts} more attempts across short sets to reach 10 before judging consistency.`
      : 'Review the last 10 attempts per skill. Below 5 landings, simplify. At 5 to 7, repeat. At 8 or more, vary one cue. Rebuild with updated counts.';
  return unscheduledSkills.length
    ? `${action} Practice slots ran out. Start the next block with the unscheduled skills.`
    : action;
}

// Calendar dates are inclusive. Rebuild with updated totals to adapt the next block.
function buildCoachPlan(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Expected a coach plan input');
  const sport = text(input.sport, 'sport', 80);
  const goal = text(input.goal, 'goal', 500);
  const availability = weekdays(input.availability);
  const { startDate } = input;
  if (!validDate(startDate) || startDate > '9999-12-04') {
    throw new TypeError('startDate must be a real YYYY-MM-DD date with room for four weeks');
  }
  const start = Date.parse(startDate);
  const endDate = dateAt(start, DAYS - 1);
  const guides = new Map((input.guides ?? []).map((g) => [g.name.toLowerCase(), g]));
  const foundations = new Set((input.foundations ?? []).map((name) => name.toLowerCase()));
  const assessment = assess(input.skills, goal, guides, foundations);
  const { sessions, unscheduledSkills } = schedule(
    start,
    availability,
    assessment.skills,
    sport,
    goal,
    guides,
  );
  return {
    sport,
    goal,
    startDate,
    endDate,
    availability,
    assessment,
    sessions,
    unscheduledSkills,
    events: calendar(input.events, startDate, endDate),
    nextStep: nextStep(availability, assessment.skills, unscheduledSkills),
  };
}

module.exports = { buildCoachPlan };
