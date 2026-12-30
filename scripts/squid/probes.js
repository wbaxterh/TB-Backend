const fs = require('node:fs');
const { MODEL, embedMany } = require('../../kaori-rag/embedding');
const queries = require('../../kaori-rag/golden-queries.json').map((q) => q.query);
embedMany(queries).then((embeddings) => {
  fs.writeFileSync(
    process.argv[2],
    JSON.stringify({
      model: MODEL,
      vectors: Object.fromEntries(queries.map((q, i) => [q, embeddings[i]])),
    }),
  );
});
