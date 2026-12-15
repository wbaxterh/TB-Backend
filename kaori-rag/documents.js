const crypto = require('crypto');
const {
  PUBLIC_SPOT,
  PUBLIC_RIDER,
  PUBLIC_FILM,
  PUBLIC_ARTICLE,
} = require('../services/publicKnowledge');

const BASE_URL = process.env.FRONTEND_URL || 'https://thetrickbook.com';

function clean(values) {
  return values
    .flat(Infinity)
    .filter((value) => value !== undefined && value !== null && value !== '')
    .map((value) => (typeof value === 'object' ? JSON.stringify(value) : String(value)))
    .join(' | ');
}

function slug(doc) {
  return doc.slug || doc.url || String(doc._id);
}

function makeDocument(sourceType, doc, title, parts, webUrl) {
  const content = clean([title, ...parts]);
  const sport = clean([
    doc.primarySport,
    doc.sports,
    doc.sport,
    doc.sportType,
    doc.sportTypes,
    doc.category,
  ]);
  return {
    sourceType,
    sourceId: String(doc._id),
    title: title || sourceType,
    content,
    webUrl,
    sport,
    contentHash: crypto.createHash('sha256').update(content).digest('hex'),
  };
}

function trickDocument(doc) {
  return makeDocument(
    'trick',
    doc,
    doc.name,
    [
      doc.aliases,
      doc.category,
      doc.difficulty,
      doc.description,
      doc.steps,
      doc.tips,
      doc.commonMistakes,
    ],
    `${BASE_URL}/trickipedia/${encodeURIComponent((doc.category || 'all').toLowerCase().replace(/\s+/g, '-'))}/${encodeURIComponent(slug(doc))}`,
  );
}

function filmDocument(doc) {
  return makeDocument(
    'film',
    doc,
    doc.title,
    [
      doc.description,
      doc.producedBy,
      doc.filmmaker,
      doc.riders,
      doc.sportTypes,
      doc.releaseYear,
      doc.tags,
    ],
    `${BASE_URL}/media/couch/${slug(doc)}`,
  );
}

function spotDocument(doc) {
  const location = doc.location || {};
  const state = String(doc.state || location.state || 'unknown').toLowerCase();
  return makeDocument(
    'spot',
    doc,
    doc.name,
    [
      doc.description,
      doc.type,
      doc.features,
      doc.tags,
      doc.city || location.city,
      doc.state || location.state,
      doc.country || location.country,
      doc.terrain,
      doc.skillLevel,
      doc.accessNotes,
      doc.address,
    ],
    `${BASE_URL}/spots/${encodeURIComponent(state)}/${encodeURIComponent(slug(doc))}?id=${doc._id}`,
  );
}

function eventDocument(doc) {
  return makeDocument(
    'event',
    doc,
    doc.name || doc.title,
    [
      doc.description,
      doc.sports || doc.sportTypes,
      doc.eventKinds || doc.eventType,
      doc.venue,
      doc.city,
      doc.region,
      doc.country,
      doc.startAt || doc.startDate,
      doc.endAt,
      doc.timezone,
    ],
    doc.webUrl || doc.url || `${BASE_URL}/events/${slug(doc)}`,
  );
}

function riderDocument(doc) {
  return makeDocument(
    'rider',
    doc,
    doc.canonicalName || doc.name || doc.displayName,
    [
      doc.biography || doc.bio,
      doc.primarySport || doc.sports,
      doc.disciplines,
      doc.sponsors,
      doc.homeRegion || doc.hometown,
      doc.nationality || doc.country,
      doc.aliases,
      doc.signatureTricks,
    ],
    `${BASE_URL}/riders/${slug(doc)}`,
  );
}

function externalKnowledgeDocument(doc) {
  return makeDocument(
    'external_article',
    doc,
    doc.title,
    [doc.summary, doc.sourceName, doc.sports, doc.publishedAt],
    doc.canonicalUrl,
  );
}

const SOURCES = [
  { collection: 'trickipedia', sourceType: 'trick', query: {}, transform: trickDocument },
  {
    collection: 'couch_videos',
    sourceType: 'film',
    query: PUBLIC_FILM,
    transform: filmDocument,
  },
  { collection: 'spots', sourceType: 'spot', query: PUBLIC_SPOT, transform: spotDocument },
  { collection: 'events', sourceType: 'event', query: {}, transform: eventDocument },
  { collection: 'riders', sourceType: 'rider', query: PUBLIC_RIDER, transform: riderDocument },
  {
    collection: 'knowledge_source_items',
    sourceType: 'external_article',
    query: PUBLIC_ARTICLE,
    transform: externalKnowledgeDocument,
  },
];

module.exports = { SOURCES, makeDocument };
