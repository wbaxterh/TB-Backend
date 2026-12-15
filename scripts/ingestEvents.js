/**
 * Event ingestion runner.
 *   node scripts/ingestEvents.js            # all sources
 *   node scripts/ingestEvents.js xgames     # specific source(s)
 *
 *   node scripts/ingestEvents.js --dry-run # compare without writes
 * Set MONGODB_DATABASE explicitly, including on staging.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');
const { ingestEvents } = require('../services/events/ingest');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const sources = process.argv.slice(2).filter((arg) => arg !== '--dry-run');
  const uri = process.env.ATLAS_URI;
  if (!uri) throw new Error('ATLAS_URI not set');
  if (!process.env.MONGODB_DATABASE) throw new Error('MONGODB_DATABASE not set');

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(process.env.MONGODB_DATABASE);
  try {
    const summary = await ingestEvents(db, {
      sources: sources.length ? sources : undefined,
      dryRun,
    });
    console.log('INGEST SUMMARY:', JSON.stringify(summary, null, 2));
    if (Object.values(summary.health).some((row) => ['failed', 'partial'].includes(row.status)))
      process.exitCode = 2;
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('Ingest failed:', err);
  process.exit(1);
});
