#!/usr/bin/env node
// node scripts/prepare-editorial-pilot.js <snapshot directory> <new output directory>
// Inputs: couch.json, riders.json, trickipedia.json (flat arrays of public records).
// Generates draft inputs only. No database access or publication.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { normalizeIdentityPart } = require('../services/riders/editorialRider');
const {
  MAX_BATCH_SIZE,
  validateBatchPayload,
} = require('../services/riders/editorialRiderImporter');
const { progressionQueue } = require('./knowledge-review');
const surf = require('../editorial/surf-2026-12');
const paths = require('../editorial/beginner-2026-12');

function unique(rows, label) {
  assert.equal(rows.length, 1, `Expected one record for ${label}`);
  assert(ObjectId.isValid(rows[0]._id), `Missing ID for ${label}`);
  return rows[0];
}

function riderBatches(films, existing, groups = surf) {
  const names = new Set(
    existing.flatMap((r) => [r.canonicalName, ...(r.aliases || [])]).map(normalizeIdentityPart),
  );
  const drafts = [];
  for (const { film: slug, evidence, reference, role, riders } of groups) {
    const film = unique(
      films.filter((f) => f.slug === slug),
      slug,
    );
    assert(
      film.isPublished === true &&
        film.type === 'film' &&
        film.sportTypes.some((s) => ['surf', 'surfing'].includes(s)),
      `Not a public surf film: ${slug}`,
    );
    assert.notEqual(evidence, reference);
    for (const [canonicalName, biography] of Object.entries(riders)) {
      const key = normalizeIdentityPart(canonicalName);
      assert(!names.has(key), `Resolve existing name or alias: ${canonicalName}`);
      assert(film.riders.includes(canonicalName), `Missing credit: ${canonicalName} in ${slug}`);
      names.add(key);
      drafts.push({
        canonicalName,
        primarySport: 'surfing',
        biography,
        reviewStatus: 'draft',
        sourceEvidence: [evidence, reference].map((url, i) => ({
          url,
          publisher: new URL(url).hostname.replace(/^www\./, ''),
          title: i ? `${canonicalName}: background` : `${film.title}: ${canonicalName}`,
          claimTags: i ? ['identity', 'biography'] : ['film-credit'],
          accessedAt: '2026-12-15',
        })),
        couchCredits: [
          {
            filmId: String(film._id),
            creditedName: canonicalName,
            role: role || 'Featured surfer',
            context: film.title,
            evidenceUrl: evidence,
            confidence: 'medium',
          },
        ],
      });
    }
  }
  const batches = [];
  for (let i = 0; i < drafts.length; i += MAX_BATCH_SIZE) {
    const payload = {
      batchId: `surf-2026-12-${String(batches.length + 1).padStart(2, '0')}`,
      riders: drafts.slice(i, i + MAX_BATCH_SIZE),
    };
    validateBatchPayload(payload);
    batches.push(payload);
  }
  return batches;
}

function beginnerReview(tricks, decisions = paths) {
  const gaps = progressionQueue(tricks).filter((r) => r.level === 'Beginner');
  const pending = new Set(gaps.flatMap((g) => g.inverseCandidates.map((c) => `${g.id}:${c.id}`)));
  const proposals = [],
    holds = [],
    covered = new Set();
  for (const decision of decisions) {
    const { sport, from, to, original, reason, claim, url, hold } = decision;
    const find = (slug) =>
      unique(
        tricks.filter((t) => t.category === sport && t.url === slug),
        `${sport}/${slug}`,
      );
    const source = find(from),
      target = find(to);
    const sourceId = String(source._id),
      trickId = String(target._id);
    const gap = gaps.find((g) => g.id === sourceId);
    assert(gap && sourceId !== trickId, `Not an open beginner gap: ${from}`);
    const inverse = gap.inverseCandidates.find((c) => c.id === trickId);
    if (!original)
      assert(pending.delete(`${sourceId}:${trickId}`), `Missing or repeated prerequisite: ${to}`);
    const context = { sport, from, to, sourceId, prerequisiteSources: inverse?.evidence || [] };
    if (hold) {
      holds.push({ ...context, trickId, hold, url });
      continue;
    }
    assert(!covered.has(sourceId) && ['Beginner', 'Intermediate'].includes(target.difficulty));
    assert(
      !(source.progression?.nextSteps || []).some((e) => String(e.trickId) === trickId),
      `Resolve existing research for ${to}`,
    );
    assert(reason && claim && new URL(url).protocol === 'https:');
    covered.add(sourceId);
    proposals.push({
      ...context,
      edge: {
        trickId,
        reason,
        order: source.progression?.nextSteps?.length || 0,
        research: { status: 'draft', evidence: [{ url, claim, checkedAt: '2026-12-15' }] },
      },
    });
  }
  assert.equal(pending.size, 0, 'Unreviewed beginner prerequisite candidates remain');
  return { proposals, holds, remaining: gaps.filter((g) => !covered.has(g.id)) };
}

if (require.main === module) {
  const [, , input, output] = process.argv;
  assert(input && output, 'Provide a snapshot directory and a new output directory');
  const read = (name) =>
    JSON.parse(fs.readFileSync(path.join(input, `${name}.json`), 'utf8').replace(/^\uFEFF/, ''));
  const batches = riderBatches(read('couch'), read('riders'));
  const review = beginnerReview(read('trickipedia'));
  fs.mkdirSync(output);
  const write = (name, data) =>
    fs.writeFileSync(path.join(output, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`, {
      flag: 'wx',
    });
  for (const batch of batches) write(batch.batchId, batch);
  write('beginner-review', review);
  console.log({
    batches: batches.length,
    riders: batches.flatMap((b) => b.riders).length,
    proposals: review.proposals.length,
    holds: review.holds.length,
    remaining: review.remaining.length,
  });
}
module.exports = { riderBatches, beginnerReview };
