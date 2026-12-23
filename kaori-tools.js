const { ObjectId, DBRef } = require('mongodb');
const { PUBLIC_SPOT } = require('./services/publicKnowledge');
const { isComplete } = require('./services/graph/progression');
const { regionFilter } = require('./services/eventRegion');
const KNOWLEDGE = require('./kaori-knowledge.json');
const companionGraph = require('./companion-graph/graph');

// Canonical public URLs so every recommendation links back INTO TrickBook
// instead of the open web. Verified against the frontend routes + llms.txt:
//   trick  -> /trickipedia/<category-lowercased>/<url-slug>
//   film   -> /media/couch/<slug>
const WEB_BASE = 'https://thetrickbook.com';
const trickUrl = (t) =>
  t?.url ? `${WEB_BASE}/trickipedia/${(t.category || '').toLowerCase()}/${t.url}` : null;
const filmUrl = (f) => (f?.slug ? `${WEB_BASE}/media/couch/${f.slug}` : null);
const eventUrl = (event) => (event?.slug ? `${WEB_BASE}/events/${event.slug}` : null);

// ============================================
// TOOL DEFINITIONS (OpenAI-compatible format)
// ============================================

const TOOL_DEFINITIONS = [
  require('./services/coachPreview').tool,
  {
    type: 'function',
    function: {
      name: 'search_spots',
      description:
        "Search for skateparks, snowboard resorts, surf breaks, and other action sport spots in TrickBook's database. Use when a user asks about places to ride.",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Name or keyword to search for' },
          state: { type: 'string', description: 'US state abbreviation (e.g. "CA", "CO")' },
          city: { type: 'string', description: 'City name' },
          sport: {
            type: 'string',
            enum: ['skateboarding', 'snowboarding', 'skiing', 'bmx', 'surfing', 'wakeboarding'],
            description: 'Sport type to filter by',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_trickipedia',
      description:
        'Search the trick encyclopedia for tutorials, descriptions, and steps. Use when a user asks how to do a trick or wants to discover tricks.',
      parameters: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Trick name or keyword' },
          category: {
            type: 'string',
            description: 'Sport category, e.g. "Snowboarding" or "Skateboarding"',
          },
          difficulty: { type: 'string', description: 'Difficulty level' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_films',
      description:
        "Search TrickBook's film catalog (full snowboard/skate/surf videos, edits, and parts). Use when a user asks what to watch, wants film recommendations, or asks about a rider's parts or a specific movie. ALWAYS prefer these over recommending videos from the open web.",
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Title, rider name, or producer/filmmaker to search for',
          },
          sport: {
            type: 'string',
            enum: ['snowboarding', 'skateboarding', 'skiing', 'bmx', 'surfing', 'wakeboarding'],
            description: 'Sport type to filter by',
          },
          year: { type: 'number', description: 'Release year to filter by' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recommend_next_trick',
      description:
        "Recommend what trick the user should learn next, using TrickBook's trick-progression graph (prerequisites/next-steps) and the tricks they've already landed. Use when a user asks 'what should I learn next', 'what's after X', or wants a personalized suggestion. This is smarter than a generic guess because it walks the actual relationships in TrickBook's data.",
      parameters: {
        type: 'object',
        properties: {
          trick_name: {
            type: 'string',
            description:
              'Optional: base the recommendation on progressing FROM this specific trick. If omitted, uses the tricks the user has already completed.',
          },
          sport: {
            type: 'string',
            description: 'Optional sport/category hint (e.g. "snowboarding", "flatground")',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'films_featuring_trick',
      description:
        "Find films whose own TrickBook metadata explicitly mentions a trick. Use for questions like 'which films feature this trick?' Never infer a film/trick relationship when this tool returns none.",
      parameters: {
        type: 'object',
        properties: {
          trick_name: { type: 'string', description: 'Canonical or alternate trick name' },
        },
        required: ['trick_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'tricks_at_spot',
      description:
        'Traverse verified and community TrickBook graph records to find tricks performed at a named spot, including the rider and evidence link when available.',
      parameters: {
        type: 'object',
        properties: { spot_name: { type: 'string', description: 'Spot or skatepark name' } },
        required: ['spot_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'similar_tricks',
      description:
        'Find genuinely related tricks using same-sport semantic similarity edges generated from TrickBook knowledge embeddings.',
      parameters: {
        type: 'object',
        properties: {
          trick_name: { type: 'string', description: 'Canonical or alternate trick name' },
          limit: { type: 'number', description: 'Number of related tricks, maximum 10' },
        },
        required: ['trick_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'learning_path',
      description:
        'Build an ordered prerequisite path toward a target trick and mark steps the user has already completed. Use when they ask how to work up to a trick or want a multi-step progression plan.',
      parameters: {
        type: 'object',
        properties: {
          target_trick: { type: 'string', description: 'The trick the user wants to learn' },
          max_depth: { type: 'number', description: 'Maximum prerequisite depth, default 4' },
        },
        required: ['target_trick'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_user_tricklists',
      description:
        "Get the user's trick lists and progress. Use when they ask about their lists or what tricks they're working on.",
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_tricklist',
      description:
        'Create a new trick list for the user. Use when they want to start tracking new tricks.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Name for the new trick list' },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_trick_to_list',
      description: "Add a trick to one of the user's trick lists.",
      parameters: {
        type: 'object',
        properties: {
          trick_name: { type: 'string', description: 'Name of the trick to add' },
          list_id: { type: 'string', description: 'ID of the trick list to add to' },
        },
        required: ['trick_name', 'list_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_trick_status',
      description:
        'Mark a trick as complete or reset to to-do. Use when the user says they landed a trick.',
      parameters: {
        type: 'object',
        properties: {
          trick_id: { type: 'string', description: 'ID of the trick to update' },
          status: {
            type: 'string',
            enum: ['Complete', 'To Do'],
            description: 'New status',
          },
        },
        required: ['trick_id', 'status'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_events',
      description:
        "Search TrickBook's live event calendar. MUST be used whenever a user asks what events, contests, jams, premieres, or action-sports happenings they should attend, especially for relative dates like today, this weekend, or next week. Include the returned TrickBook links in the answer.",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional event, organizer, or series keyword' },
          sport: { type: 'string', description: 'Optional sport, such as skateboarding' },
          city: { type: 'string', description: 'Optional city from the user context' },
          region: { type: 'string', description: 'Optional state, province, or region' },
          country: { type: 'string', description: 'Optional country' },
          date_range: {
            type: 'string',
            enum: ['today', 'weekend', 'next_week', 'upcoming'],
            description: 'Requested time window; default upcoming',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lookup_boardsport_knowledge',
      description:
        'Look up boardsport culture info: magazines, Instagram accounts, events/competitions, key figures, and brands. Use when the user asks about the scene, media, or events.',
      parameters: {
        type: 'object',
        properties: {
          sport: {
            type: 'string',
            enum: ['snowboarding', 'skateboarding', 'surfing', 'bmx', 'skiing'],
            description: 'Which sport',
          },
          topic: {
            type: 'string',
            enum: ['magazines', 'instagram', 'events', 'culture', 'all'],
            description: 'What aspect to look up',
          },
        },
        required: ['sport'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remember_user_info',
      description:
        'Save information about the user for future sessions. ALWAYS call this when a user tells you their name, what sports they do, or notable facts about themselves. This persists across sessions so you can greet them personally next time.',
      parameters: {
        type: 'object',
        properties: {
          user_name: { type: 'string', description: "The user's name (first name or nickname)" },
          sports: {
            type: 'array',
            items: { type: 'string' },
            description: 'Sports the user does (e.g. ["skateboarding", "snowboarding"])',
          },
          fact: { type: 'string', description: 'A notable fact about the user to remember' },
        },
      },
    },
  },
];

// ============================================
// TOOL HANDLERS
// ============================================

async function searchSpots(args, db) {
  try {
    const query = { ...PUBLIC_SPOT };

    if (args.query) {
      query.name = { $regex: args.query, $options: 'i' };
    }
    if (args.state) {
      query.state = { $regex: `^${args.state}$`, $options: 'i' };
    }
    if (args.city) {
      query.city = { $regex: args.city, $options: 'i' };
    }
    if (args.sport) {
      query.sportTypes = args.sport;
    }

    const spots = await db.collection('spots').find(query).sort({ rating: -1 }).limit(5).toArray();

    if (spots.length === 0) {
      return {
        results: [],
        message:
          'No spots found in the TrickBook database for this search. Tell the user there are no spots listed in TrickBook for this yet. You MAY suggest spots from your own knowledge but you MUST clearly say "these aren\'t listed in TrickBook yet but from what I know..." and suggest they add them to the app.',
      };
    }

    return {
      results: spots.map((s) => ({
        id: s._id.toString(),
        name: s.name,
        city: s.city || '',
        state: s.state || '',
        country: s.country || '',
        category: s.category || '',
        sportTypes: s.sportTypes || [],
        rating: s.rating || 0,
        description: s.description ? s.description.substring(0, 150) : '',
      })),
      total: spots.length,
      important:
        'These are from the TrickBook database. Present them as TrickBook spots. If the user asks about spots NOT in these results, you may suggest from your own knowledge but clearly say they are not listed in TrickBook yet.',
    };
  } catch (err) {
    console.error('Tool search_spots error:', err.message);
    return { error: 'Could not search spots right now' };
  }
}

function eventDateRange(kind = 'upcoming', now = new Date()) {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  const end = new Date(today);
  if (kind === 'today') {
    end.setUTCDate(end.getUTCDate() + 1);
  } else if (kind === 'weekend') {
    const day = today.getUTCDay();
    const daysUntilSaturday = day === 0 ? 0 : (6 - day + 7) % 7;
    end.setUTCDate(end.getUTCDate() + daysUntilSaturday + (day === 0 ? 1 : 2));
  } else if (kind === 'next_week') {
    end.setUTCDate(end.getUTCDate() + 7);
  } else {
    end.setUTCDate(end.getUTCDate() + 60);
  }
  return { start: now, end };
}

function safeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function venueDates(event) {
  if (!event.timezone) return {};
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: event.timezone,
      dateStyle: 'long',
      ...(!event.timeTba ? { timeStyle: 'short' } : {}),
    });
    return {
      timezone: event.timezone,
      localStart: format.format(event.startAt),
      localEnd: event.endAt ? format.format(event.endAt) : null,
      timeTba: !!event.timeTba,
    };
  } catch {
    return {};
  }
}

async function searchEvents(args, db) {
  try {
    const { start, end } = eventDateRange(args.date_range);
    const and = [
      { status: { $in: ['scheduled', 'ongoing'] } },
      { startAt: { $gte: start, $lt: end } },
    ];
    if (args.query) {
      const query = String(args.query).trim().slice(0, 100);
      const rx = {
        $regex: safeRegex(query).replace(/rail[- ]?jams?\b/gi, 'rail[- ]?jams?'),
        $options: 'i',
      };
      and.push({
        $or: [
          { title: rx },
          { series: rx },
          { 'organizer.name': rx },
          { eventKinds: rx },
          { disciplines: rx },
          { aliases: rx },
        ],
      });
    }
    if (args.sport) and.push({ sports: String(args.sport).toLowerCase() });
    if (args.region) and.push(regionFilter(String(args.region).slice(0, 64)));
    for (const field of ['city', 'country']) {
      if (args[field]) {
        and.push({ [`venue.${field}`]: { $regex: safeRegex(args[field]), $options: 'i' } });
      }
    }

    const events = await db
      .collection('events')
      .find({ $and: and })
      .sort({ startAt: 1, _id: 1 })
      .limit(6)
      .toArray();
    return {
      results: events.map((event) => ({
        id: event._id.toString(),
        title: event.title,
        startsAt: event.startAt,
        endsAt: event.endAt || null,
        ...venueDates(event),
        sourceUrl: /^https:\/\/[^\s]+$/i.test(event.sourceUrl) ? event.sourceUrl : undefined,
        sports: event.sports || [],
        eventKinds: event.eventKinds || [],
        location: [event.venue?.name, event.venue?.city, event.venue?.region, event.venue?.country]
          .filter(Boolean)
          .join(', '),
        registrationStatus: event.participation?.registrationStatus || 'unknown',
        webUrl: eventUrl(event),
      })),
      total: events.length,
      searchedRange: { start: start.toISOString(), end: end.toISOString() },
      important:
        events.length > 0
          ? 'These are current records from the live TrickBook event calendar. Use localStart and localEnd for venue dates, never the UTC day. If timeTba, give dates only. Do not infer registration from unknown status. Include webUrl and the official sourceUrl if provided.'
          : 'The live TrickBook calendar has no matching events in this exact window. Say that clearly, then ask whether to broaden the location, sport, or date range.',
    };
  } catch (err) {
    console.error('Tool search_events error:', err.message);
    return { error: 'Could not search the TrickBook event calendar right now' };
  }
}

// Pull the curated, still-live tutorials TrickBook has vetted for a trick.
// Prefers the structured tutorials[] (featured/professional-verified) and
// falls back to legacy videos[]/videoUrl. Returns TrickBook-curated links so
// Kaori never has to reach for a random YouTube result (which risks surfacing
// banned content).
function tutorialEntry(tut) {
  if (tut.availability && tut.availability !== 'active') return null;
  if (!tut.canonicalUrl) return null;
  return {
    title: tut.title || tut.instructor?.name || tut.platform || 'Tutorial',
    platform: tut.platform || '',
    url: tut.canonicalUrl,
    featured: tut.featured === true,
    professional: tut.instructor?.isProfessional === true,
  };
}

function legacyVideoEntry(v) {
  const url = typeof v === 'string' ? v : v?.url || v?.canonicalUrl;
  if (!url) return null;
  const obj = typeof v === 'object' && v ? v : {};
  return { title: obj.title || 'Video', platform: obj.platform || '', url };
}

function curatedTutorials(t) {
  const out = [
    ...(t.tutorials || []).map(tutorialEntry),
    ...(t.videos || []).map(legacyVideoEntry),
  ].filter(Boolean);
  if (out.length === 0 && t.videoUrl) out.push({ title: 'Video', platform: '', url: t.videoUrl });
  // Featured first, cap so results stay compact.
  return out.sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0)).slice(0, 4);
}

// Resolve a progression edge list ([{trickId,...}]) into names + deep links.
async function resolveProgression(db, edges) {
  const ids = (edges || [])
    .map((e) => e.trickId)
    .filter((id) => id && ObjectId.isValid(id))
    .map((id) => new ObjectId(id));
  if (ids.length === 0) return [];
  const docs = await db
    .collection('trickipedia')
    .find({ _id: { $in: ids } })
    .project({ name: 1, url: 1, category: 1, difficulty: 1 })
    .toArray();
  const byId = {};
  for (const d of docs) byId[d._id.toString()] = d;
  return (edges || [])
    .map((e) => {
      const d = e.trickId && byId[e.trickId.toString()];
      if (!d) return null;
      return {
        id: d._id.toString(),
        name: d.name,
        difficulty: d.difficulty || '',
        strength: e.strength || undefined,
        url: trickUrl(d),
      };
    })
    .filter(Boolean);
}

async function searchTrickipedia(args, db) {
  try {
    const query = {};

    const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (args.category) {
      query.category = { $regex: `^${escapeRegex(args.category.trim())}$`, $options: 'i' };
    }
    if (args.difficulty) query.difficulty = args.difficulty;
    const search = (args.search || '').trim();
    let searches = [query];
    if (search) {
      // Search text is literal, including parentheses in canonical trick names.
      // Allow rider shorthand such as "fs360" to match the stored alias "FS 360".
      const pattern = search
        .replace(/([a-z])(\d)/gi, '$1 $2')
        .replace(/(\d)([a-z])/gi, '$1 $2')
        .split(/\s+/)
        .map(escapeRegex)
        .join('\\s*');
      const match = (regex) => ({ $regex: regex, $options: 'i' });
      // Exact names/aliases (including sport-qualified names) must be selected
      // before the five-result cap can fill up with incidental descriptions.
      searches = [
        {
          ...query,
          $or: [
            { name: match(`^${pattern}(?:\\s+\\([^)]*\\))?$`) },
            { aliases: match(`^${pattern}$`) },
          ],
        },
        { ...query, $or: [{ name: match(pattern) }, { aliases: match(pattern) }] },
        { ...query, description: match(pattern) },
      ];
    }

    const tricks = [];
    for (const searchQuery of searches) {
      if (tricks.length === 5) break;
      const batch = await db
        .collection('trickipedia')
        .find({
          ...searchQuery,
          ...(tricks.length ? { _id: { $nin: tricks.map((trick) => trick._id) } } : {}),
        })
        .sort({ name: 1, _id: 1 })
        .limit(5 - tricks.length)
        .toArray();
      tricks.push(...batch);
    }

    if (tricks.length === 0) {
      return { results: [], message: 'No tricks found matching that search' };
    }

    const results = [];
    for (const t of tricks) {
      const [prerequisites, nextSteps] = await Promise.all([
        resolveProgression(db, t.progression?.prerequisites),
        resolveProgression(db, t.progression?.nextSteps),
      ]);
      results.push({
        id: t._id.toString(),
        name: t.name,
        aliases: (t.aliases || []).slice(0, 4),
        category: t.category || '',
        difficulty: t.difficulty || '',
        description: t.description ? t.description.substring(0, 200) : '',
        steps: t.steps ? t.steps.slice(0, 3) : [],
        tutorials: curatedTutorials(t),
        prerequisites,
        nextSteps,
        webUrl: trickUrl(t),
      });
    }

    return {
      results,
      total: tricks.length,
      important:
        "These tricks, tutorials, and prerequisite/next-step links are from TrickBook's own database. Recommend the curated tutorials here (with their links) and the trickipedia webUrl — do NOT suggest random tutorials from the open web.",
    };
  } catch (err) {
    console.error('Tool search_trickipedia error:', err.message);
    return { error: 'Could not search tricks right now' };
  }
}

async function searchFilms(args, db) {
  try {
    const query = { isPublished: true, type: 'film' };
    if (args.sport) query.sportTypes = args.sport;
    if (args.year) query.releaseYear = parseInt(args.year, 10);
    if (args.query) {
      const escaped = String(args.query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { title: { $regex: escaped, $options: 'i' } },
        { description: { $regex: escaped, $options: 'i' } },
        { producedBy: { $regex: escaped, $options: 'i' } },
        { riders: { $regex: escaped, $options: 'i' } },
      ];
    }

    const films = await db
      .collection('couch_videos')
      .find(query, { projection: { bunnyVideoId: 0, hlsUrl: 0, driveFileId: 0 } })
      .sort({ releaseYear: -1, title: 1 })
      .limit(5)
      .toArray();

    if (films.length === 0) {
      return {
        results: [],
        message:
          'No films in the TrickBook catalog matched that. Tell the user there is nothing in TrickBook for this yet — you MAY mention a film you know but you MUST say "this one isn\'t on TrickBook yet".',
      };
    }

    return {
      results: films.map((f) => ({
        id: f._id.toString(),
        title: f.title,
        producedBy: f.producedBy || '',
        riders: (f.riders || []).slice(0, 6),
        releaseYear: f.releaseYear || '',
        sportTypes: f.sportTypes || [],
        description: f.description ? f.description.substring(0, 180) : '',
        thumbnailUrl: f.thumbnails?.poster || f.thumbnails?.backdrop || '',
        webUrl: filmUrl(f),
      })),
      total: films.length,
      important:
        "These are TrickBook films — recommend them by title and include the webUrl so the user can watch on TrickBook. Don't point them to the open web when there's a match here.",
    };
  } catch (err) {
    console.error('Tool search_films error:', err.message);
    return { error: 'Could not search films right now' };
  }
}

// Path A: progress FROM a named trick — walk its next-step edges.
async function nextStepsFromTrickName(db, trickName) {
  const base = await db.collection('trickipedia').findOne({
    $or: [
      { name: { $regex: `^${trickName}$`, $options: 'i' } },
      { aliases: { $regex: `^${trickName}$`, $options: 'i' } },
    ],
  });
  if (!base) return null;
  const nextSteps = await resolveProgression(db, base.progression?.nextSteps);
  return nextSteps.length > 0 ? { baseName: base.name, nextSteps } : null;
}

// The lowercased names of tricks this user has marked complete.
async function completedTrickNames(db, senderId) {
  const names = new Set();
  if (!senderId) return names;
  const lists = await db
    .collection('tricklists')
    .find({ 'user.$id': senderId })
    .project({ tricks: 1 })
    .toArray();
  const trickIds = lists.flatMap((tl) => (tl.tricks || []).map((t) => t._id)).filter(Boolean);
  if (trickIds.length === 0) return names;
  const userTricks = await db
    .collection('tricks')
    .find({ _id: { $in: trickIds } })
    .project({ name: 1, checked: 1 })
    .toArray();
  for (const t of userTricks) {
    if (isComplete(t.checked) && t.name) {
      names.add(t.name.toLowerCase());
    }
  }
  return names;
}

// Path B: gather next-steps off the user's landed tricks, minus what they have.
async function personalizedNextSteps(db, completed) {
  const landed = await db
    .collection('trickipedia')
    .find({ $or: [...completed].map((n) => ({ name: { $regex: `^${n}$`, $options: 'i' } })) })
    .project({ name: 1, progression: 1 })
    .toArray();
  const edges = landed.flatMap((t) => t.progression?.nextSteps || []);
  const resolved = await resolveProgression(db, edges);
  const seen = new Set();
  const recs = resolved.filter((r) => {
    const key = r.name.toLowerCase();
    if (completed.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { landedCount: landed.length, recs };
}

// Path C: cold start — beginner-friendly tricks from the catalog.
async function coldStartStarters(db, sport) {
  const query = { difficulty: { $regex: 'beginner|easy|1', $options: 'i' } };
  if (sport) query.category = { $regex: sport, $options: 'i' };
  return db
    .collection('trickipedia')
    .find(query)
    .project({ name: 1, url: 1, category: 1, difficulty: 1 })
    .limit(5)
    .toArray();
}

async function recommendNextTrick(args, db, senderId) {
  try {
    if (args.trick_name) {
      const fromNamed = await nextStepsFromTrickName(db, args.trick_name);
      if (fromNamed) {
        return {
          basis: `next steps after ${fromNamed.baseName}`,
          recommendations: fromNamed.nextSteps.slice(0, 4),
          source: 'trickbook_progression_graph',
        };
      }
    }

    const completed = await completedTrickNames(db, senderId);
    if (completed.size > 0) {
      const { landedCount, recs } = await personalizedNextSteps(db, completed);
      if (recs.length > 0) {
        return {
          basis: `based on ${landedCount} trick(s) you've landed`,
          recommendations: recs.slice(0, 5),
          source: 'trickbook_progression_graph',
        };
      }
    }

    const starters = await coldStartStarters(db, args.sport);
    return {
      basis: 'starter tricks (no landed tricks on record yet)',
      recommendations: starters.map((t) => ({
        id: t._id.toString(),
        name: t.name,
        difficulty: t.difficulty || '',
        url: trickUrl(t),
      })),
      source: 'trickbook_catalog',
      note:
        starters.length === 0
          ? "Nothing matched — ask the user what they can already do so you can use TrickBook's progression graph next time."
          : undefined,
    };
  } catch (err) {
    console.error('Tool recommend_next_trick error:', err.message);
    return { error: 'Could not build a recommendation right now' };
  }
}

async function getUserTricklists(db, senderId) {
  try {
    const trickLists = await db.collection('tricklists').find({ 'user.$id': senderId }).toArray();

    if (trickLists.length === 0) {
      return { lists: [], message: "User doesn't have any trick lists yet" };
    }

    // Get all trick IDs across all lists
    const trickIds = trickLists.flatMap((tl) => tl.tricks.map((t) => t._id));
    const tricks = await db
      .collection('tricks')
      .find({ _id: { $in: trickIds } })
      .toArray();

    const trickMap = {};
    for (const t of tricks) {
      trickMap[t._id.toString()] = t;
    }

    const allLists = trickLists.map((tl) => {
      const resolvedTricks = tl.tricks.map((t) => {
        const found = t._id ? trickMap[t._id.toString()] : null;
        return {
          id: t._id?.toString() || '',
          name: found?.name || t.name || 'Unknown',
          status: found?.checked || t.checked || 'To Do',
        };
      });
      const completed = resolvedTricks.filter((t) => isComplete(t.status)).length;
      return {
        id: tl._id.toString(),
        name: tl.name,
        totalTricks: resolvedTricks.length,
        completed,
        tricks: resolvedTricks.slice(0, 5),
      };
    });

    // Return last 3 + total count — guide the model to be concise
    const recentLists = allLists.slice(-3);
    return {
      totalListCount: allLists.length,
      recentLists,
      responseGuide: `Tell the user: "You have ${allLists.length} trick lists total! Your last 3 are: [names of the 3 lists]. Which one are you looking for?" Do NOT list all ${allLists.length} lists. Keep it short.`,
    };
  } catch (err) {
    console.error('Tool get_user_tricklists error:', err.message);
    return { error: 'Could not fetch trick lists right now' };
  }
}

async function createTricklist(args, db, senderId) {
  try {
    const listing = {
      name: args.title,
      user: new DBRef('users', senderId),
      completed: 0,
      tricks: [],
      isPublic: true,
      createdAt: new Date(),
      createdBy: 'kaori',
    };

    const result = await db.collection('tricklists').insertOne(listing);

    return {
      success: true,
      listId: result.insertedId.toString(),
      name: args.title,
      message: `Created trick list "${args.title}"`,
    };
  } catch (err) {
    console.error('Tool create_tricklist error:', err.message);
    return { error: 'Could not create trick list right now' };
  }
}

async function addTrickToList(args, db, senderId) {
  try {
    if (!ObjectId.isValid(args.list_id)) {
      return { error: 'Invalid list ID' };
    }

    // Verify the list exists AND belongs to this user
    const list = await db.collection('tricklists').findOne({ _id: new ObjectId(args.list_id) });
    if (!list) {
      return { error: 'Trick list not found' };
    }
    if (list.user?.$id && list.user.$id.toString() !== senderId) {
      return { error: 'You can only add tricks to your own lists' };
    }

    // Insert the trick
    const trickDoc = {
      name: args.trick_name,
      list_id: args.list_id,
      checked: 'To Do',
      createdAt: new Date(),
      createdBy: 'kaori',
    };

    const insertResult = await db.collection('tricks').insertOne(trickDoc);
    const trickId = insertResult.insertedId;

    // Push trick reference to the list
    await db
      .collection('tricklists')
      .findOneAndUpdate(
        { _id: new ObjectId(args.list_id) },
        { $push: { tricks: { _id: new ObjectId(trickId) } } },
      );

    return {
      success: true,
      trickId: trickId.toString(),
      trickName: args.trick_name,
      listName: list.name,
      message: `Added "${args.trick_name}" to "${list.name}"`,
    };
  } catch (err) {
    console.error('Tool add_trick_to_list error:', err.message);
    return { error: 'Could not add trick to list right now' };
  }
}

async function updateTrickStatus(args, db, senderId) {
  try {
    if (!ObjectId.isValid(args.trick_id)) {
      return { error: 'Invalid trick ID' };
    }

    // Verify trick exists and belongs to a list the user owns
    const existingTrick = await db
      .collection('tricks')
      .findOne({ _id: new ObjectId(args.trick_id) });
    if (!existingTrick) {
      return { error: 'Trick not found' };
    }
    if (existingTrick.list_id) {
      const list = await db
        .collection('tricklists')
        .findOne({ _id: new ObjectId(existingTrick.list_id) });
      if (list?.user?.$id && list.user.$id.toString() !== senderId) {
        return { error: 'You can only update tricks in your own lists' };
      }
    }

    await db
      .collection('tricks')
      .findOneAndUpdate(
        { _id: new ObjectId(args.trick_id) },
        { $set: { checked: args.status, updatedAt: new Date() } },
      );
    return {
      success: true,
      trickId: args.trick_id,
      trickName: existingTrick.name || 'Unknown',
      newStatus: args.status,
      message: `Marked "${existingTrick.name || 'trick'}" as ${args.status}`,
    };
  } catch (err) {
    console.error('Tool update_trick_status error:', err.message);
    return { error: 'Could not update trick status right now' };
  }
}

function lookupBoardsportKnowledge(args) {
  const sport = args.sport;
  const topic = args.topic || 'all';

  if (!KNOWLEDGE[sport]) {
    return { error: `No knowledge available for "${sport}"` };
  }

  if (topic === 'all') {
    return KNOWLEDGE[sport];
  }

  if (!KNOWLEDGE[sport][topic]) {
    return { error: `No "${topic}" info available for ${sport}` };
  }

  return { sport, topic, data: KNOWLEDGE[sport][topic] };
}

async function rememberUserInfo(args, db, senderId) {
  try {
    const kaoriBotId = '69c15e55c7ebe2c6884f1267';
    const update = {};

    if (args.user_name) {
      update['memory.userName'] = args.user_name;
    }
    if (args.sports && args.sports.length > 0) {
      update['traits.sports'] = args.sports;
    }

    const operations = { $set: update };

    if (args.fact) {
      operations.$addToSet = { 'memory.knownFacts': args.fact };
    }

    if (Object.keys(update).length === 0 && !args.fact) {
      return { error: 'Nothing to remember — provide a name, sports, or fact' };
    }

    await db
      .collection('companion_profiles')
      .updateOne({ userId: senderId, companionId: kaoriBotId }, operations, { upsert: true });

    const saved = [];
    if (args.user_name) saved.push(`name: ${args.user_name}`);
    if (args.sports?.length) saved.push(`sports: ${args.sports.join(', ')}`);
    if (args.fact) saved.push(`fact: ${args.fact}`);

    console.log(`[Kaori] Remembered for user ${senderId}: ${saved.join(', ')}`);
    return { success: true, saved, message: `Remembered: ${saved.join(', ')}` };
  } catch (err) {
    console.error('Tool remember_user_info error:', err.message);
    return { error: 'Could not save user info right now' };
  }
}

// ============================================
// DISPATCHER
// ============================================

async function executeToolCall(toolName, args, db, senderId) {
  switch (toolName) {
    case 'search_spots':
      return await searchSpots(args, db);
    case 'search_events':
      return await searchEvents(args, db);
    case 'preview_coach_plan':
      return require('./services/coachPreview').previewCoachPlan(args, db);
    case 'search_trickipedia':
      return await searchTrickipedia(args, db);
    case 'search_films':
      return await searchFilms(args, db);
    case 'recommend_next_trick':
      return await recommendNextTrick(args, db, senderId);
    case 'films_featuring_trick':
      return await companionGraph.filmsFeaturingTrick(db, args.trick_name);
    case 'tricks_at_spot':
      return await companionGraph.tricksAtSpot(db, args.spot_name);
    case 'similar_tricks':
      return await companionGraph.similarTricks(db, args.trick_name, args.limit);
    case 'learning_path':
      return await companionGraph.learningPath(
        db,
        args.target_trick,
        await completedTrickNames(db, senderId),
        Math.min(Math.max(Number(args.max_depth) || 4, 1), 8),
      );
    case 'get_user_tricklists':
      return await getUserTricklists(db, senderId);
    case 'create_tricklist':
      return await createTricklist(args, db, senderId);
    case 'add_trick_to_list':
      return await addTrickToList(args, db, senderId);
    case 'update_trick_status':
      return await updateTrickStatus(args, db, senderId);
    case 'lookup_boardsport_knowledge':
      return lookupBoardsportKnowledge(args);
    case 'remember_user_info':
      return await rememberUserInfo(args, db, senderId);
    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}

module.exports = { TOOL_DEFINITIONS, eventDateRange, executeToolCall, searchEvents };
