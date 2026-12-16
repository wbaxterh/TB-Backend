const assert = require('node:assert/strict');
const test = require('node:test');
const { creditQueue, progressionQueue } = require('../scripts/knowledge-review');

test('review leads require distinct films, preserve spellings and exclude known aliases', () => {
  const films = [
    { slug: 'one', sportTypes: ['surf'], riders: ['Jo', 'Jo', 'Réy', 'Known'] },
    { slug: 'two', sportTypes: ['surfing'], riders: ['Rey', 'Known'] },
  ];
  const queue = creditQueue(films, [{ canonicalName: 'Known Rider', aliases: ['Known'] }]);
  assert.equal(queue.length, 1);
  assert.deepEqual(queue[0].creditedAs, ['Rey', 'Réy']);
  assert.equal(queue[0].films, 2);
  assert.deepEqual(creditQueue(films.reverse(), [{ canonicalName: 'Known' }]), queue);
});

test('only reviewed in-sport prerequisites produce candidates and a real next step closes a gap', () => {
  const base = { _id: 'a', category: 'BMX', name: 'Hop', difficulty: 'Beginner' };
  const edge = { trickId: 'a', research: { status: 'reviewed', evidence: [{ url: 'source' }] } };
  const tricks = [
    base,
    { ...base, _id: 'b', progression: { prerequisites: [edge, edge] } },
    { ...base, _id: 'c', category: 'Scooter', progression: { prerequisites: [edge] } },
    {
      ...base,
      _id: 'd',
      progression: { prerequisites: [{ ...edge, research: { status: 'draft' } }] },
    },
  ];
  const lead = progressionQueue(tricks)[0];
  assert.deepEqual(
    lead.inverseCandidates.map((item) => item.id),
    ['b'],
  );
  assert.deepEqual(lead.inverseCandidates[0].evidence, ['source']);
  base.progression = { nextSteps: [{ ...edge, trickId: 'b' }] };
  assert.equal(
    progressionQueue(tricks).some((entry) => entry.id === 'a'),
    false,
  );
});
