const { embed } = require('./embedding');
const { visibleResults } = require('../services/publicKnowledge');

const COLLECTION = process.env.KAORI_RAG_COLLECTION || 'kaori_knowledge_chunks';
const INDEX = process.env.KAORI_RAG_INDEX || 'kaori_vector_index';
const STOP_WORDS = new Set([
  'about',
  'featuring',
  'from',
  'have',
  'how',
  'that',
  'the',
  'this',
  'what',
  'where',
  'with',
]);

function queryTerms(query) {
  return [
    ...new Set(
      String(query)
        .toLowerCase()
        .match(/[a-z0-9]+/g) || [],
    ),
  ].filter((term) => term.length >= 3 && !STOP_WORDS.has(term));
}

function querySourceTypes(query) {
  const value = String(query).toLowerCase();
  if (/\b(films?|movies?|videos?|parts?)\b/.test(value)) return ['film'];
  if (/\b(spots?|parks?|resorts?|breaks?)\b/.test(value)) return ['spot'];
  if (/\b(events?|contests?|competitions?|jams?)\b/.test(value)) return ['event'];
  if (/\b(tricks?|tutorials?|learn|teach|how to)\b/.test(value)) return ['trick'];
  if (/\b(riders?|athletes?|skaters?|snowboarders?|surfers?)\b/.test(value)) return ['rider'];
  return [];
}

async function keywordSearch(collection, query, limit, sourceTypes = []) {
  const allTerms = queryTerms(query).slice(0, 12);
  const specific = allTerms.filter(
    (term) => !querySourceTypes(term).some((type) => sourceTypes.includes(type)),
  );
  const terms = specific.length ? specific : allTerms;
  if (!terms.length) return [];
  const queryWords = String(query)
    .toLowerCase()
    .match(/[a-z0-9]+/g)
    .join(' ');
  const patterns = terms.map(
    (term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
  );
  // Query each term independently so a common word (for example "snowboard")
  // cannot crowd a rider/title name out of the candidate window.
  const find = (filter, count) =>
    collection
      .find({ ...(sourceTypes.length ? { sourceType: { $in: sourceTypes } } : {}), ...filter })
      .project({ _id: 0, embedding: 0, contentHash: 0, embeddingModel: 0 })
      .limit(count)
      .toArray();
  // Keep a separate title window: film credits can fill every content slot
  // before the rider's own profile or the tutorial is encountered.
  const batches = await Promise.all([
    find({ title: { $in: patterns } }, Math.max(25, limit * 5)),
    ...patterns.map((pattern) => find({ $or: [{ title: pattern }, { content: pattern }] }, limit)),
  ]);
  const unique = new Map();
  for (const result of batches.flat()) {
    unique.set(`${result.sourceType}:${result.sourceId}`, result);
  }
  return [...unique.values()]
    .map((result) => {
      const title =
        String(result.title || '')
          .toLowerCase()
          .match(/[a-z0-9]+/g) || [];
      const haystack =
        `${result.title || ''} ${result.content || ''} ${result.sport || ''}`.toLowerCase();
      const matches = terms.filter((term) => haystack.includes(term)).length;
      const titleMatches = terms.filter((term) => title.includes(term)).length;
      const exact = titleMatches && ` ${queryWords} `.includes(` ${title.join(' ')} `);
      const phrase = terms.length > 1 && haystack.includes(terms.join(' '));
      return {
        ...result,
        score: 1 + (matches + titleMatches) / terms.length + (exact ? 1 : 0) + (phrase ? 0.75 : 0),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

async function search(db, query, limit = 5) {
  if (!db || !query || process.env.KAORI_RAG_ENABLED === 'false') return [];
  const collection = db.collection(COLLECTION);
  const sourceTypes = querySourceTypes(query);
  const keywordsPromise = keywordSearch(collection, query, limit * 2, sourceTypes);
  const queryVector = await embed(query);
  const vectorResults = await collection
    .aggregate([
      {
        $vectorSearch: {
          index: INDEX,
          path: 'embedding',
          queryVector,
          numCandidates: Math.max(50, limit * 10),
          limit: sourceTypes.length ? Math.max(25, limit * 5) : limit,
        },
      },
      {
        $project: {
          _id: 0,
          sourceType: 1,
          sourceId: 1,
          title: 1,
          content: 1,
          webUrl: 1,
          sport: 1,
          score: { $meta: 'vectorSearchScore' },
        },
      },
    ])
    .toArray();
  const keywords = await keywordsPromise;
  const semantic = vectorResults
    .filter(
      (result) =>
        result.score >= Number(process.env.KAORI_RAG_MIN_SCORE || 0.35) &&
        (!sourceTypes.length || sourceTypes.includes(result.sourceType)),
    )
    .slice(0, limit);
  const combined = new Map();
  for (const result of [...keywords, ...semantic]) {
    const key = `${result.sourceType}:${result.sourceId}`;
    if (!combined.has(key)) combined.set(key, result);
  }
  return (await visibleResults(db, [...combined.values()])).slice(0, limit);
}

module.exports = { COLLECTION, INDEX, querySourceTypes, queryTerms, keywordSearch, search };
