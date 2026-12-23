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

function assess(skills, goal) {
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
  // Prefer a named goal, then rotate through lower rates and missing baselines.
  const target = ` ${goal.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  const matches = ({ name }) =>
    target.includes(` ${name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `);
  evidence.sort(
    (a, b) => Number(matches(b)) - Number(matches(a)) || (a.rate ?? -1) - (b.rate ?? -1),
  );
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

function drill(level, week) {
  if (week === 3) return 'Repeat the baseline setup and compare equal sets of attempts.';
  if (level === 'insufficient-data')
    return 'Use one comfortable setup. Build a log of 10 attempts across sessions.';
  if (level === 'developing') return 'Simplify the movement and practice one component at a time.';
  if (week === 0) return 'Record a baseline using the same approach and landing target.';
  if (level === 'building')
    return 'Keep the setup fixed and test one cue for a controlled landing.';
  return week === 1
    ? 'Repeat clean landings after a break without changing the setup.'
    : 'Alternate the baseline with one small change to the approach. Log each setup separately.';
}

function sessionDetails(review, level, week) {
  if (review) {
    return {
      type: 'review',
      minutes: 10,
      steps: ['Review the last session log or clip.', 'Pick one cue for next time. Rest today.'],
    };
  }
  return {
    type: 'practice',
    minutes: 30,
    steps: [
      'Warm up with comfortable movements. Stop if tired or in pain.',
      drill(level, week),
      'Try up to two sets of five with a break. Log landed and attempted reps plus one cue.',
    ],
  };
}

function schedule(start, availability, skills, sport, goal) {
  const sessions = [];
  let practice = 0;
  let lastPractice = -2;
  for (let offset = 0; offset < DAYS; offset++) {
    if (!availability.includes(new Date(start + offset * DAY).getUTCDay())) continue;
    const week = Math.floor(offset / 7);
    const date = dateAt(start, offset);
    const review = offset === lastPractice + 1;
    const skill = skills.length ? skills[(review ? practice - 1 : practice) % skills.length] : null;
    const focus = skill?.name ?? `${sport} fundamentals for ${goal}`;
    sessions.push({
      date,
      week: week + 1,
      phase: PHASES[week],
      focus,
      ...sessionDetails(review, skill?.consistency ?? 'insufficient-data', week),
    });
    if (!review) {
      lastPractice = offset;
      practice++;
    }
  }
  return sessions;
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
  const assessment = assess(input.skills, goal);
  if (input.foundations?.length) {
    const needsWork = (s) =>
      input.foundations.includes(s.name.toLowerCase()) && s.consistency !== 'consistent';
    assessment.skills.sort((a, b) => Number(needsWork(b)) - Number(needsWork(a)));
  }
  return {
    sport,
    goal,
    startDate,
    endDate,
    availability,
    assessment,
    sessions: schedule(start, availability, assessment.skills, sport, goal),
    events: calendar(input.events, startDate, endDate),
    nextStep: availability.length
      ? 'Review the last 10 attempts per skill. Below 5 landings, simplify. At 5 to 7, repeat. At 8 or more, vary one cue. Rebuild with updated counts.'
      : 'Choose at least one available weekday to schedule practice.',
  };
}

module.exports = { buildCoachPlan };
