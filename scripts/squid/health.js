const { SOURCES } = require('../../kaori-rag/documents');
const { evaluateCase } = require('../../kaori-rag/evaluate');
const queries = require('../../kaori-rag/golden-queries.json');
const cases = [
  ...require('../../kaori-rag/answer-cases.json'),
  ...require('../../kaori-rag/crew-cases.json'),
].filter((c) => c.suite !== 'coach');
const hour = 3600000;

function benchmarkGaps(report, today) {
  const misses = new Set();
  for (const r of report.results) {
    const item = cases.find((c) => c.id === r.id);
    if (
      item &&
      (!item.expires || item.expires > today) &&
      r.agent === true &&
      !r.error &&
      r.complete === false
    )
      misses.add(item.id);
  }
  return [...misses].map((id) => ({
    id,
    query: cases.find((c) => c.id === id).question,
    reason: 'answer-or-citation',
  }));
}

function graphIssues(rows, now) {
  const issues = [];
  if (new Set(rows.map((r) => r._id.build)).size !== 1 || rows.some((r) => !r._id.build))
    issues.push('incomplete build');
  for (const type of [
    'FEATURES_RIDER',
    'APPEARS_IN',
    'PERFORMED_AT',
    'SIMILAR_TO',
    'PREREQUISITE_OF',
    'MENTIONS_TRICK',
  ]) {
    const row = rows.find((r) => r._id.relation === type);
    if (
      !row?.count ||
      !(row.oldest instanceof Date) ||
      now - row.oldest > 30 * hour ||
      row.oldest > now
    )
      issues.push(type);
  }
  return issues;
}

async function measureCoverage(db, chunks) {
  const coverage = [];
  for (const source of SOURCES) {
    const indexed = await chunks
      .find({ sourceType: source.sourceType })
      .project({ _id: 0, sourceId: 1, contentHash: 1, embeddingModel: 1 })
      .toArray();
    const byId = new Map(indexed.map((r) => [r.sourceId, r]));
    let missing = 0,
      changed = 0;
    // Compare document hashes, not indexedAt: unchanged embeddings retain their original timestamp.
    for await (const raw of db.collection(source.collection).find(source.query).batchSize(200)) {
      const doc = source.transform(raw);
      const hit = byId.get(doc.sourceId);
      byId.delete(doc.sourceId);
      if (!doc.content.trim()) continue;
      if (!hit) missing++;
      else if (
        hit.contentHash !== doc.contentHash ||
        hit.embeddingModel !== 'Xenova/all-MiniLM-L6-v2'
      )
        changed++;
    }
    coverage.push({
      type: source.sourceType,
      indexed: indexed.length,
      missing,
      changed,
      withdrawn: byId.size,
    });
  }
  return coverage;
}
async function health(db, report, probes) {
  const now = new Date();
  const chunks = db.collection('kaori_knowledge_chunks');
  const [index] = await chunks
    .aggregate([{ $listSearchIndexes: { name: 'kaori_vector_index' } }])
    .toArray();
  const issues = [];
  if (index?.status !== 'READY' || !index.queryable) issues.push('index not ready');
  const coverage = await measureCoverage(db, chunks);
  const malformed = await chunks.countDocuments({
    $expr: { $ne: [{ $size: { $cond: [{ $isArray: '$embedding' }, '$embedding', []] } }, 384] },
  });
  if (malformed) issues.push(`${malformed} invalid vectors`);
  const graph = await db
    .collection('companion_graph_edges')
    .aggregate([
      { $match: { generator: 'phase3-v1' } },
      {
        $group: {
          _id: { build: '$buildId', relation: '$relation' },
          count: { $sum: 1 },
          oldest: { $min: '$generatedAt' },
        },
      },
    ])
    .toArray();
  const gaps = report ? benchmarkGaps(report, now.toISOString().slice(0, 10)) : [];
  const passed = [];
  if (index?.queryable) {
    const { search } = require('../../kaori-rag/kaori-query');
    const embed = (query) => {
      const v = probes.vectors[query];
      if (
        probes.model !== 'Xenova/all-MiniLM-L6-v2' ||
        !Array.isArray(v) ||
        v.length !== 384 ||
        !v.every(Number.isFinite)
      )
        throw Error('Regenerate frozen query embeddings');
      return v;
    };
    const vector = await embed(queries[0].query);
    const hits = await chunks
      .aggregate([
        {
          $vectorSearch: {
            index: 'kaori_vector_index',
            path: 'embedding',
            queryVector: vector,
            numCandidates: 50,
            limit: 3,
          },
        },
        { $project: { _id: 1 } },
      ])
      .toArray();
    if (!hits.length) issues.push('empty vector probe');
    for (const q of queries) {
      const result = evaluateCase(q, await search(db, q.query, 5, embed), 0);
      if (result.passed) passed.push(q.id);
      else gaps.push({ id: q.id, query: q.query, reason: 'retrieval' });
    }
  }
  const riders = await db
    .collection('riders')
    .find({
      reviewStatus: 'published',
      'contestHistory.0': { $exists: false },
      'notableResults.0': { $exists: false },
      'contributions.0': { $exists: false },
    })
    .project({ _id: 0, slug: 1, canonicalName: 1, primarySport: 1 })
    .sort({ slug: 1 })
    .toArray();
  const leads = riders.filter(
    (r) => /^[a-z0-9-]{1,120}$/.test(r.slug) && /^[\p{L} .'-]{2,100}$/u.test(r.canonicalName),
  );
  if (leads.length) {
    const rider = leads[Math.floor(now.getTime() / 86400000) % leads.length];
    gaps.push({
      id: rider.slug,
      reason: 'catalog',
      query: `Find a sourced career milestone for ${rider.canonicalName}. Check the public rider profile first. Include noncompetitive work.`,
    });
  }
  const graphAlerts = graphIssues(graph, now);
  const drift = coverage.reduce((n, r) => n + r.missing + r.changed + r.withdrawn, 0);
  const count = coverage.reduce((n, r) => n + r.indexed, 0);
  const edges = graph.reduce((n, r) => n + r.count, 0);
  const summary = `Atlas ${count} chunks, ${drift} pending differences, ${issues.join(', ') || 'vector probe OK'}. Graph ${edges} edges: ${graphAlerts.join(', ') || 'fresh'}. Retrieval ${passed.length}/${queries.length}. ${gaps.length} review gaps.`;
  return {
    checkedAt: now,
    benchmarkDate: report?.date,
    coverage,
    issues,
    graph,
    graphAlerts,
    passed,
    gaps,
    summary,
  };
}
module.exports = { health, benchmarkGaps, graphIssues };
