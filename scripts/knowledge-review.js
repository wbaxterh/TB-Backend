#!/usr/bin/env node
// Read-only editorial leads. A credit or reversed prerequisite is not a publishable claim.
const { MongoClient } = require('mongodb');
const { PUBLIC_FILM, PUBLIC_RIDER } = require('../services/publicKnowledge');
const { normalizeIdentityPart } = require('../services/riders/editorialRider');
const { visibleEdge } = require('../services/graph/projector');

function progressionQueue(tricks) {
  const byId = new Map(tricks.map((row) => [String(row._id), row]));
  const inverse = new Map();
  const gaps = [];
  for (const trick of tricks) {
    const id = String(trick._id);
    const valid = (edge) =>
      visibleEdge(edge) &&
      String(edge.trickId) !== id &&
      byId.get(String(edge.trickId))?.category === trick.category;
    if (!(trick.progression?.nextSteps || []).some(valid)) gaps.push(trick);
    for (const edge of (trick.progression?.prerequisites || []).filter(valid)) {
      const key = String(edge.trickId);
      if (!inverse.has(key)) inverse.set(key, new Map());
      inverse.get(key).set(id, {
        id,
        name: trick.name,
        reason: edge.reason,
        strength: edge.strength,
        evidence: (edge.research.evidence || []).map((item) => item.url).filter(Boolean),
      });
    }
  }
  return gaps
    .map((trick) => ({
      id: String(trick._id),
      name: trick.name,
      sport: trick.category,
      level: trick.difficulty,
      inverseCandidates: [...(inverse.get(String(trick._id))?.values() || [])].sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    }))
    .sort(
      (a, b) =>
        Number(b.level === 'Beginner') - Number(a.level === 'Beginner') ||
        b.inverseCandidates.length - a.inverseCandidates.length ||
        a.id.localeCompare(b.id),
    );
}

function creditQueue(films, riders) {
  const known = new Set(
    riders
      .flatMap((rider) => [rider.canonicalName, ...(rider.aliases || [])])
      .map(normalizeIdentityPart),
  );
  const groups = new Map();
  for (const film of films) {
    for (const credit of film.riders || []) {
      const name = normalizeIdentityPart(credit);
      if (!name || known.has(name)) continue;
      for (const label of film.sportTypes || []) {
        const sport = label === 'surf' ? 'surfing' : label;
        const key = `${sport}:${name}`;
        if (!groups.has(key))
          groups.set(key, { sport, name, spellings: new Set(), films: new Set() });
        const lead = groups.get(key);
        lead.spellings.add(credit);
        lead.films.add(film.slug || String(film._id));
      }
    }
  }
  const counts = new Map();
  return [...groups.values()]
    .filter((lead) => lead.films.size >= 2)
    .sort(
      (a, b) =>
        a.sport.localeCompare(b.sport) ||
        b.films.size - a.films.size ||
        a.name.localeCompare(b.name),
    )
    .filter(({ sport }) => {
      counts.set(sport, (counts.get(sport) || 0) + 1);
      return counts.get(sport) <= 25;
    })
    .map(({ sport, spellings, films }) => ({
      sport,
      creditedAs: [...spellings].sort(),
      films: films.size,
      filmPages: [...films]
        .sort()
        .map((slug) => `https://thetrickbook.com/media/couch/${encodeURIComponent(slug)}`),
    }));
}

async function main() {
  require('dotenv').config({ quiet: true });
  if (!process.env.ATLAS_URI || !process.env.MONGODB_DATABASE) {
    throw new Error('Set ATLAS_URI and MONGODB_DATABASE for the read-only review.');
  }
  const client = new MongoClient(process.env.ATLAS_URI);
  try {
    const db = client.db(process.env.MONGODB_DATABASE);
    const [tricks, films, riders, ambiguousSpots] = await Promise.all([
      db
        .collection('trickipedia')
        .find({})
        .project({ name: 1, category: 1, difficulty: 1, progression: 1 })
        .toArray(),
      db
        .collection('couch_videos')
        .find(PUBLIC_FILM)
        .project({ slug: 1, riders: 1, sportTypes: 1 })
        .toArray(),
      db
        .collection('riders')
        .find(PUBLIC_RIDER)
        .project({ canonicalName: 1, aliases: 1 })
        .toArray(),
      db
        .collection('spots')
        .countDocuments({ approvalStatus: 'approved', isPublic: { $ne: true } }),
    ]);
    console.log(
      JSON.stringify(
        {
          ambiguousSpots,
          missingNext: progressionQueue(tricks),
          unmatchedCredits: creditQueue(films, riders),
        },
        null,
        2,
      ),
    );
  } finally {
    await client.close();
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
module.exports = { progressionQueue, creditQueue };
