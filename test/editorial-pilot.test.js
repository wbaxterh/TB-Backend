const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { riderBatches, beginnerReview } = require('../scripts/prepare-editorial-pilot');
const { visibleEdge } = require('../services/graph/projector');

const film = {
  _id: new ObjectId(),
  slug: 'waves',
  title: 'Waves',
  sportTypes: ['surf'],
  type: 'film',
  isPublished: true,
  riders: ['Zoë Example'],
};
const selection = {
  film: film.slug,
  evidence: 'https://example.org/film',
  reference: 'https://example.net/bio',
  riders: { 'Zoë Example': 'Surf film contributor.' },
};

test('withdrawn films, lost credits and conflicting aliases block draft generation', () => {
  assert.throws(
    () => riderBatches([{ ...film, isPublished: false }], [], [selection]),
    /public surf film/,
  );
  assert.throws(() => riderBatches([{ ...film, riders: [] }], [], [selection]), /Missing credit/);
  assert.throws(() => riderBatches([film], [{ aliases: ['Zoe Example'] }], [selection]), /alias/);
  const [batch] = riderBatches([film], [], [selection]);
  assert.equal(batch.riders[0].reviewStatus, 'draft');
  assert.equal(batch.riders[0].couchCredits[0].filmId, String(film._id));
});

const start = { _id: new ObjectId(), category: 'BMX', url: 'start', difficulty: 'Beginner' };
const target = {
  _id: new ObjectId(),
  category: 'BMX',
  url: 'next',
  difficulty: 'Intermediate',
  progression: { prerequisites: [{ trickId: start._id, research: { status: 'published' } }] },
};
const proposal = {
  sport: 'BMX',
  from: 'start',
  to: 'next',
  url: 'https://example.org/lesson',
  claim: 'Source cue',
  reason: 'Practice cue',
};
test('draft steps are invisible and only resolve within the selected sport', () => {
  const other = { ...target, _id: new ObjectId(), category: 'Scooter' };
  const review = beginnerReview([start, other, target], [proposal]);
  const edge = review.proposals[0].edge;
  assert.equal(edge.trickId, String(target._id));
  assert.equal(visibleEdge(edge), false);
  assert.throws(() => beginnerReview([start, other], [proposal]), /Expected one/);
  assert.throws(() => beginnerReview([start, target], []), /Unreviewed/);
  assert.throws(
    () => beginnerReview([start, { ...target, progression: {} }], [proposal]),
    /prerequisite/,
  );
});

test('never replace existing disputed research or treat a hold as coverage', () => {
  const disputed = {
    ...start,
    progression: { nextSteps: [{ trickId: target._id, research: { status: 'disputed' } }] },
  };
  assert.throws(() => beginnerReview([disputed, target], [proposal]), /existing research/);
  const review = beginnerReview([start, target], [{ ...proposal, hold: 'Needs another skill' }]);
  assert.equal(review.remaining.length, 1);
  assert.equal(review.proposals.length, 0);
});
