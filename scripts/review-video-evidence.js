// Rebuild a private review queue from pinned chapter revisions and today's public catalog.
const assert = require('node:assert/strict');
const { review, get, checkUpload } = require('./review-video-sources');

const api = 'https://api.thetrickbook.com/api';
const normalize = (name) => name.normalize('NFC').trim().toLowerCase();

async function catalog(path, key, request) {
  const rows = [];
  for (let page = 1; page <= 100; page++) {
    const data = await request(`${api}/${path}&page=${page}`);
    assert(data.page === page && Number.isInteger(data.pages));
    rows.push(...data[key]);
    if (page >= data.pages) {
      assert.equal(new Set(rows.map((row) => row._id)).size, data.total, 'Incomplete catalog');
      return rows;
    }
  }
  throw new Error('Catalog page limit exceeded');
}

async function loadSport(sport, request) {
  const tricks = [];
  for (let skip = 0; skip < 10000; skip += 250) {
    const page = await request(
      `${api}/trickipedia?category=${encodeURIComponent(sport === 'bmx' ? 'BMX' : 'Skateboarding')}&limit=250&skip=${skip}`,
    );
    tricks.push(...page);
    if (page.length < 250) break;
    assert(skip < 9750, 'Trick page limit exceeded');
  }
  const riders = await catalog(`riders/editorial?sport=${sport}&limit=48`, 'items', request);
  const films = await catalog(`couch/films?sport=${sport}&limit=100`, 'films', request);
  // The video endpoint returns a bare array. Leave the full-film catalog untouched.
  for (let page = 1; page <= 100; page++) {
    const edits = await request(
      `${api}/couch/videos?type=edit&sport=${sport}&limit=100&page=${page}`,
    );
    assert(Array.isArray(edits) && edits.every((edit) => edit.type === 'edit'));
    films.push(...edits);
    if (edits.length < 100) break;
    assert(page < 100, 'Edit page limit exceeded');
  }
  return { tricks, riders, films };
}

function one(rows, kind, holds) {
  if (rows.length === 1) return rows[0];
  holds.push(`${rows.length ? 'ambiguous' : 'missing'}_${kind}`);
  return null;
}

function resolve(note, lead, { riders, tricks, films }, spot) {
  const holds = [];
  const sport = lead.sport;
  assert.equal(spot._id, lead.candidateSpot.id);
  assert(
    spot.name === lead.candidateSpot.name &&
      spot.isPublic === true &&
      spot.approvalStatus === 'approved',
  );
  if (!spot.sportTypes?.includes(sport)) holds.push('spot_sport_review');
  const rider = one(
    riders.filter(
      (row) =>
        row.primarySport === sport &&
        [row.canonicalName, ...(row.aliases || [])].some(
          (name) => normalize(name) === normalize(note.rider),
        ),
    ),
    'rider',
    holds,
  );
  const trick = one(
    tricks.filter(
      (row) => normalize(row.category) === sport && normalize(row.name) === normalize(note.trick),
    ),
    'trick',
    holds,
  );
  let film = null;
  if (note.clip) {
    const { videoId, seconds } = note.clip;
    film = one(
      films.filter(
        (row) =>
          row.sportTypes?.includes(sport) &&
          row.isPublished === true &&
          (row.type !== 'edit' || (row.slug && row.availabilityStatus === 'available')) &&
          row.availabilityStatus !== 'unavailable' &&
          seconds < row.duration &&
          row.watchOptions?.some(
            (opt) =>
              opt.access === 'free' &&
              opt.isOfficialPublisher === true &&
              opt.url === `https://www.youtube.com/watch?v=${videoId}` &&
              opt.embedUrl === `https://www.youtube.com/embed/${videoId}`,
          ),
      ),
      'official_cut',
      holds,
    );
    if (film && !rider?.couchCredits?.some((c) => c.role === 'rider' && c.filmId === film._id))
      holds.push('missing_rider_credit');
  } else holds.push('missing_footage');
  return {
    sport,
    spotId: spot._id,
    riderId: rider?._id ?? null,
    // A name in the film roster helps research an identity, never a landing.
    rosterLeads: rider
      ? []
      : films
          .filter(
            (film) =>
              film.isPublished === true &&
              film.sportTypes?.includes(sport) &&
              film.riders?.some(
                (name) => typeof name === 'string' && normalize(name) === normalize(note.rider),
              ),
          )
          .map(({ _id, title, slug }) => ({ filmId: _id, title, slug })),
    trickId: trick?._id ?? null,
    filmId: film?._id ?? null,
    holds,
  };
}

function validate(note, lead) {
  assert(lead && lead.contentHash === note.revision, 'Missing or changed chapter');
  assert(['skateboarding', 'bmx'].includes(lead.sport));
  assert(
    Number.isSafeInteger(note.seconds) &&
      note.seconds >= lead.chapterSeconds &&
      note.seconds < (lead.nextMarker ?? Infinity),
    'Invalid citation',
  );
  if (note.kind === 'archive-link') {
    assert(
      lead.chapterSource === 'archive-link' &&
        lead.referenceUrl &&
        !note.clip &&
        note.seconds === lead.chapterSeconds,
      'Expected a pinned archive cue, not independent footage',
    );
  } else {
    assert(
      ['interview', 'retrospective'].includes(note.kind) && lead.chapterSource !== 'archive-link',
    );
  }
  if (note.entry !== undefined) {
    assert(
      note.entry === 'nollie' && lead.sport === 'skateboarding' && note.stance === undefined,
      'Unsupported trick entry',
    );
  }
  assert(note.question.trim() && note.rider.trim() && note.trick.trim());
  if (note.clip) {
    assert(
      /^[\w-]{11}$/.test(note.clip.videoId) &&
        Number.isSafeInteger(note.clip.seconds) &&
        note.clip.seconds >= 0,
    );
    assert(note.clip.videoId !== lead.videoId, 'Expected separate supporting upload');
    if (note.clip.dateCard !== undefined) {
      const { seconds, performedOn } = note.clip.dateCard;
      assert(
        Number.isSafeInteger(seconds) && seconds >= 0 && seconds < note.clip.seconds,
        'Date card must precede the performance',
      );
      assert(
        typeof performedOn === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(performedOn) &&
          Number.isFinite(Date.parse(performedOn)) &&
          new Date(performedOn).toISOString().startsWith(performedOn),
        'Invalid date card',
      );
    }
  }
}

async function evidence(report, notes, request = get) {
  const sources = new Map(report.leads.map((lead) => [lead.id, lead]));
  const cache = new Map();
  const rows = [];
  const failures = [...report.held];
  const ids = new Set();
  for (const note of notes) {
    assert(!ids.has(note.id) && /^[a-z0-9-]+$/.test(note.id), 'Repeated or invalid evidence ID');
    ids.add(note.id);
    const lead = sources.get(note.lead);
    try {
      validate(note, lead);
      const alternate = note.alternate && sources.get(note.alternate.lead);
      if (note.alternate) {
        assert(
          alternate &&
            alternate.contentHash === note.alternate.revision &&
            alternate.videoId !== lead.videoId &&
            alternate.sport === lead.sport &&
            alternate.candidateSpot.id === lead.candidateSpot.id,
          'Missing, mismatched or changed alternate',
        );
      }
      let clipUrl = null;
      if (note.clip) {
        const url = `https://www.youtube.com/watch?v=${note.clip.videoId}`;
        await checkUpload(request, url, note.clip, note.clip);
        clipUrl = `${url}&t=${note.clip.seconds}s`;
      }
      if (!cache.has(lead.sport)) cache.set(lead.sport, await loadSport(lead.sport, request));
      const spot = await request(`${api}/spots/${lead.candidateSpot.id}`);
      const archive = note.kind === 'archive-link';
      const candidate = archive
        ? { ...note, clip: { videoId: lead.videoId, seconds: note.seconds } }
        : note;
      const matches = resolve(candidate, lead, cache.get(lead.sport), spot);
      if (archive || alternate) matches.holds.push('continuous_playback_required');
      rows.push({
        ...(archive ? { archiveUrl: lead.referenceUrl, reviewCue: lead.sourceUrl } : {}),
        ...(alternate
          ? {
              alternateLead: alternate.id,
              alternateCue: alternate.sourceUrl,
              alternateReference: alternate.referenceUrl,
            }
          : {}),
        id: note.id,
        lead: lead.id,
        revision: note.revision,
        kind: note.kind,
        citation: `https://www.youtube.com/watch?v=${lead.videoId}&t=${note.seconds}s`,
        rider: note.rider,
        trick: note.trick,
        stance: note.stance,
        entry: note.entry,
        clipUrl,
        clipPublisher: note.clip?.name,
        ...(note.clip?.dateCard
          ? {
              reportedPerformedOn: note.clip.dateCard.performedOn,
              dateCitation: `https://www.youtube.com/watch?v=${note.clip.videoId}&t=${note.clip.dateCard.seconds}s`,
            }
          : {}),
        question: note.question,
        ...matches,
        decision: matches.holds.length ? 'hold' : 'needs_editorial_review',
      });
    } catch (error) {
      failures.push({ id: note.id, reason: error.message });
    }
  }
  const covered = new Set(rows.flatMap((row) => [row.lead, row.alternateLead]));
  return {
    checkedAt: report.checkedAt,
    status: failures.length ? 'incomplete' : 'needs_review',
    rows,
    failures,
    remaining: report.leads.filter((lead) => !covered.has(lead.id)),
  };
}

if (require.main === module) {
  review()
    .then((report) => evidence(report, require('../knowledge/video-evidence.json')))
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (result.failures.length) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
module.exports = { evidence, resolve };
