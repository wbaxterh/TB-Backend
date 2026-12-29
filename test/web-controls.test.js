const { test } = require('node:test');
const assert = require('node:assert/strict');
const { controlRequest, searchEvidence, score, summarize } = require('../scripts/compare-kaori');

const item = {
  facts: ['tailwhip'],
  links: ['https://www.youtube.com/watch?v=hpOFOVA-eaQ&t=180s'],
};

test('search and raw controls get identical questions and separate summaries', () => {
  const messages = [{ role: 'user', content: 'What landed?' }];
  const { plugins, ...request } = controlRequest('model', messages, true);
  assert.deepEqual(request, controlRequest('model', messages, false));
  assert.deepEqual(plugins, [{ id: 'web', engine: 'exa', max_results: 5 }]);
  const row = { model: 'model', calls: [], ms: 1, ...score(item, 'Tailwhip') };
  const [raw, web] = summarize([row, { ...row, web: searchEvidence({}) }]);
  assert.equal(raw.arm, 'raw:model');
  assert.equal(web.arm, 'web:model');
  assert.equal(web.searchEvidence, 0);
});

test('credit equivalent timestamp annotations only within the answer', () => {
  const annotation = {
    type: 'url_citation',
    url_citation: { url: 'https://youtu.be/hpOFOVA-eaQ?t=3m', start_index: 0, end_index: 8 },
  };
  const web = searchEvidence({ choices: [{ message: { annotations: [annotation] } }] });
  assert(web.observed);
  assert(score(item, 'Tailwhip', web).complete);
  web.citations[0].end = 99;
  assert(!score(item, 'Tailwhip', web).complete);
  assert(!score(item, 'Tailwhip https://youtu.be/hpOFOVA-eaQ?t=181').complete);
  assert(!score(item, `${item.links[0]}&utm_source=tailwhip`).complete);
});
