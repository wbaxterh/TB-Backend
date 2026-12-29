const test = require('node:test');
const assert = require('node:assert/strict');
const { prepare, grade } = require('../scripts/blind-review');
const { selectCases, sampleCount, score, summarize } = require('../scripts/compare-kaori');

test('new credit checks keep an exact upload distinct from a required timestamp', () => {
  const [item] = selectCases(['--crew'], '2026-12-29');
  const answer = 'VEESH and SAUCE https://youtu.be/hpOFOVA-eaQ?si=abc';
  assert(score(item, answer).complete);
  assert(!score({ ...item, links: [`${item.links[0]}&t=180s`] }, answer).complete);
  assert.throws(() => selectCases(['--crew', '--transfer'], '2026-12-29'));
  assert.equal(sampleCount([]), 1);
  assert.equal(sampleCount(['--samples=2']), 2);
  for (const args of [
    ['--samples=10'],
    ['--samples=0'],
    ['--samples=1', '--samples=2'],
    ['--samples'],
  ])
    assert.throws(() => sampleCount(args));
});

test('packet hides model and automated scores, preserves evidence and accounts for failures', () => {
  const row = {
    id: 'clip',
    model: 'private-model',
    answer: 'Example',
    calls: [],
    facts: [true],
    links: [true],
    ms: 100,
    complete: true,
    web: { citations: [{ url: 'https://example.org', start: 0, end: 7 }] },
  };
  const results = [row, { ...row, sample: 2 }, { ...row, sample: 3, error: 'timeout' }];
  const [summary] = summarize(results);
  assert.equal(summary.questions, 1);
  assert.equal(summary.answers, 3);
  const { packet, key } = prepare({
    questions: [{ id: 'clip', question: 'Which clip?' }],
    results,
  });
  assert.equal(packet.length, 2);
  assert(!JSON.stringify(packet).includes('private-model'));
  assert(!Object.hasOwn(packet[0], 'complete'));
  assert.deepEqual(packet[0].links, ['https://example.org']);
  assert.throws(() => grade(packet, key), /Incomplete/);
  for (const answer of packet)
    Object.assign(answer, { factsCorrect: true, sourcesSupport: true, unsupportedClaim: false });
  packet[0].unsupportedClaim = true;
  assert.throws(() => grade([packet[0], packet[0]], key), /duplicate/);
  assert.throws(() => grade(packet.slice(1), key), /Incomplete/);
  assert.deepEqual(grade(packet.reverse(), key), [
    {
      arm: 'web:private-model',
      answers: 3,
      errors: 1,
      correct: 2,
      supported: 2,
      unsupported: 1,
      complete: 1,
    },
  ]);
});
