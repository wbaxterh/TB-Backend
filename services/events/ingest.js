/**
 * Event ingestion orchestrator. Runs each source, normalizes, and upserts into
 * the `events` collection keyed by a stable dedupeKey. Idempotent: safe to run
 * on a schedule.
 */
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { fetchXGamesEvents } = require('./xgames');
const { fetchBoardrEvents } = require('./boardr');
const { fetchOfficialEvents } = require('./official');
const { fetchPremieresEvents } = require('./premieres');
const { applyResearchEnrichment } = require('./researchEnrichment');

const SOURCES = {
  xgames: fetchXGamesEvents,
  boardr: fetchBoardrEvents,
  official: fetchOfficialEvents,
  premieres: fetchPremieresEvents,
};

function shortHash(s) {
  return crypto.createHash('md5').update(String(s)).digest('hex').slice(0, 6);
}

async function ensureIndexes(collection) {
  await collection.createIndex({ dedupeKey: 1 }, { unique: true });
  await collection.createIndex({ slug: 1 }, { unique: true });
  await collection.createIndex({ startAt: 1 });
  await collection.createIndex({ sports: 1 });
  await collection.createIndex({ status: 1 });
}

async function fetchEvents(fetcher, wait) {
  for (let attempt = 1; ; attempt++) {
    try {
      const events = await fetcher();
      if (!Array.isArray(events)) throw new Error('Invalid event feed');
      return events;
    } catch (error) {
      const transient =
        ['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EAI_AGAIN'].includes(error?.code) ||
        [502, 503, 504].includes(error?.response?.status);
      if (!transient || attempt >= 3) throw error;
      await wait(500 * 2 ** (attempt - 1));
    }
  }
}

async function ingestEvents(
  db,
  { sources = Object.keys(SOURCES), dryRun = false, connectors = SOURCES, wait = delay } = {},
) {
  for (const name of sources) {
    if (!Object.hasOwn(connectors, name)) throw new Error(`Unknown event source: ${name}`);
  }
  const startedAt = new Date();
  const collection = db.collection('events');
  if (!dryRun) await ensureIndexes(collection);
  const held = [];
  const summary = { startedAt, dryRun, perSource: {}, health: {}, fetched: 0, upserted: 0, held };
  const officialIds = new Set();
  const seen = new Set();
  // Preserve source priority for collisions even when an earlier connector is slow.
  const names = [...new Set(sources)];
  const results = await Promise.allSettled(
    names.map((name) => fetchEvents(connectors[name], wait)),
  );
  for (const [i, result] of results.entries()) {
    const name = names[i];
    const events = result.status === 'fulfilled' ? result.value : [];
    summary.perSource[name] = events.length;
    summary.fetched += events.length;
    const stats = {
      status: events.length ? 'ok' : 'empty',
      inserted: 0,
      updated: 0,
      unchanged: 0,
      duplicates: 0,
      rejected: 0,
      held: 0,
      failed: 0,
    };
    summary.health[name] = stats;
    if (result.status === 'rejected') {
      stats.status = 'failed';
      stats.error = String(result.reason?.code || result.reason?.name || 'fetch_error');
      continue;
    }
    for (let offset = 0; offset < events.length; offset += 100) {
      const batch = [];
      for (const raw of events.slice(offset, offset + 100)) {
        if (
          ![raw?.dedupeKey, raw?.slug, raw?.title, raw?.sourceId, raw?.sourceUrl].every(
            (v) => typeof v === 'string' && v.trim(),
          ) ||
          !(raw.startAt instanceof Date) ||
          !Number.isFinite(raw.startAt.getTime())
        ) {
          stats.rejected++;
          continue;
        }
        if (seen.has(raw.dedupeKey)) {
          stats.duplicates++;
          continue;
        }
        const event = applyResearchEnrichment(raw);
        event.slug = `${event.slug}-${shortHash(event.dedupeKey)}`;
        event.ingestHash = crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
        seen.add(event.dedupeKey);
        batch.push(event);
      }
      if (!batch.length) continue;
      const official = batch.filter((e) => e.source === 'official-calendars');
      const keys = { dedupeKey: { $in: batch.map((e) => e.dedupeKey) } };
      const existing = await collection
        .find(
          official.length
            ? {
                $or: [
                  keys,
                  { sourceId: { $in: official.map((e) => e.sourceId) } },
                  { slug: { $in: official.map((e) => e.slug) } },
                ],
              }
            : keys,
        )
        .project({ dedupeKey: 1, ingestHash: 1, sourceId: 1, slug: 1, source: 1 })
        .toArray();
      const hashes = new Map(existing.map((e) => [e.dedupeKey, e.ingestHash]));
      // Keep reviewed edition IDs, URLs and keys together, including during preview.
      const writable = batch.filter(({ source, sourceId, slug, dedupeKey }) => {
        const isOfficial = source === 'official-calendars';
        const conflict = existing.some(
          (row) =>
            (isOfficial || row.source === 'official-calendars') &&
            (row.sourceId === sourceId || row.slug === slug || row.dedupeKey === dedupeKey) &&
            (row.sourceId !== sourceId || row.slug !== slug || row.dedupeKey !== dedupeKey),
        );
        if (conflict || (isOfficial && officialIds.has(sourceId))) {
          held.push({ sourceId, reason: 'identity conflict', slug });
          stats.held++;
          return false;
        }
        if (isOfficial) officialIds.add(sourceId);
        return true;
      });
      if (!writable.length) continue;
      const operations = writable.map((event) => {
        const key = event.dedupeKey;
        const unchanged = hashes.get(key) === event.ingestHash;
        if (dryRun) {
          if (unchanged) stats.unchanged++;
          else if (hashes.has(key)) stats.updated++;
          else stats.inserted++;
        }
        return {
          updateOne: {
            filter: unchanged
              ? { dedupeKey: key, ingestHash: event.ingestHash }
              : { dedupeKey: key },
            update: unchanged
              ? { $set: { lastSeenAt: startedAt } }
              : {
                  $set: { ...event, updatedAt: startedAt, lastSeenAt: startedAt },
                  $setOnInsert: { createdAt: startedAt },
                },
            upsert: !unchanged,
          },
        };
      });
      if (dryRun) continue;
      try {
        const write = await collection.bulkWrite(operations, { ordered: false });
        const unchanged = writable.filter((e) => hashes.get(e.dedupeKey) === e.ingestHash).length;
        stats.inserted += write.upsertedCount;
        stats.unchanged += Math.min(unchanged, write.matchedCount);
        stats.updated += Math.max(0, write.matchedCount - unchanged);
        stats.failed += operations.length - write.matchedCount - write.upsertedCount;
        summary.upserted += write.upsertedCount + write.matchedCount;
      } catch (error) {
        stats.error = String(error.code || error.name);
        const result = error.result;
        if (
          result &&
          Array.isArray(error.writeErrors) &&
          error.writeErrors.length &&
          !result.getWriteConcernError?.()
        ) {
          const failed = new Set(error.writeErrors.map((e) => e.index));
          const unchanged = operations.filter(
            (op, index) => !failed.has(index) && !op.updateOne.upsert,
          ).length;
          stats.inserted += result.upsertedCount;
          stats.unchanged += Math.min(unchanged, result.matchedCount);
          stats.updated += Math.max(0, result.matchedCount - unchanged);
          stats.failed += operations.length - result.matchedCount - result.upsertedCount;
          summary.upserted += result.upsertedCount + result.matchedCount;
        } else {
          // A connection loss can leave the outcome unknown.
          stats.unconfirmed = (stats.unconfirmed || 0) + operations.length;
        }
      }
    }
    if (stats.failed || stats.rejected || stats.unconfirmed || stats.held) stats.status = 'partial';
  }
  summary.finishedAt = new Date();
  if (!dryRun) await db.collection('event_ingest_runs').insertOne(summary);
  return summary;
}

module.exports = { ingestEvents };
