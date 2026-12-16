const assert = require('node:assert/strict');
const test = require('node:test');

const { DIMENSIONS, embed, embedMany } = require('../kaori-rag/embedding');
const { SOURCES, makeDocument } = require('../kaori-rag/documents');
const { querySourceTypes, queryTerms } = require('../kaori-rag/kaori-query');

test('knowledge documents have stable identity, content, and hashes', () => {
  const first = makeDocument(
    'trick',
    { _id: 'abc', category: 'snowboarding' },
    'Backside 360',
    ['Intermediate', ['wind up', 'pop', 'spot landing']],
    'https://thetrickbook.com/trickipedia/snowboarding/backside-360',
  );
  const second = makeDocument(
    'trick',
    { _id: 'abc', category: 'snowboarding' },
    'Backside 360',
    ['Intermediate', ['wind up', 'pop', 'spot landing']],
    'https://thetrickbook.com/trickipedia/snowboarding/backside-360',
  );

  assert.equal(first.sourceId, 'abc');
  assert.match(first.content, /Backside 360/);
  assert.equal(first.contentHash, second.contentHash);
  assert.equal(first.contentHash.length, 64);
});

test('all Phase 2 knowledge sources are configured', () => {
  assert.deepEqual(
    SOURCES.map((source) => source.sourceType),
    ['trick', 'film', 'spot', 'event', 'rider', 'external_article'],
  );
});

test('external knowledge uses approved articles and keeps attribution', () => {
  const source = SOURCES.find((entry) => entry.sourceType === 'external_article');
  assert.deepEqual(source.query, { reviewStatus: 'approved' });
  const article = source.transform({
    _id: 'a',
    title: 'New park',
    sourceName: 'Park District',
    canonicalUrl: 'https://example.org/news',
    sports: ['skateboarding'],
  });
  assert.equal(article.webUrl, 'https://example.org/news');
  assert.match(article.content, /Park District/);
});

test('hybrid retrieval keeps meaningful platform search terms', () => {
  assert.deepEqual(queryTerms('What snowboard films feature Forest Bailey?'), [
    'snowboard',
    'films',
    'feature',
    'forest',
    'bailey',
  ]);
});

test('retrieval infers source intent before ranking broad lexical matches', () => {
  assert.deepEqual(querySourceTypes('What TrickBook films feature Forest Bailey?'), ['film']);
  assert.deepEqual(querySourceTypes('Find a skate spot in Brooklyn'), ['spot']);
  assert.deepEqual(querySourceTypes('Show me an upcoming contest'), ['event']);
  assert.deepEqual(querySourceTypes('Tell me about Forest Bailey'), []);
});

test('embedding model returns normalized Atlas-compatible vectors', async () => {
  const vector = await embed('snowboard films featuring Forest Bailey');
  assert.equal(vector.length, DIMENSIONS);
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  assert.ok(Math.abs(magnitude - 1) < 0.001);
});

test('embedding model batches documents without changing vector shape', async () => {
  const vectors = await embedMany(['backside boardslide', 'Forest Bailey snowboard film']);
  assert.equal(vectors.length, 2);
  assert.equal(vectors[0].length, DIMENSIONS);
  assert.equal(vectors[1].length, DIMENSIONS);
});
