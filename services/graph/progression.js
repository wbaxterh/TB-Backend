const { ObjectId } = require('mongodb');
const escapeRegex = require('../../utils/escapeRegex');

const COMPLETE = /^(?:complete|completed|landed|mastered)$/i;
const completedQuery = { $in: [true, COMPLETE] };
const isComplete = (value) => value === true || (typeof value === 'string' && COMPLETE.test(value));
const normalize = (name) =>
  String(name || '')
    .trim()
    .toLowerCase();

// A name shared by two sports is not a safe identity, even when browsing one sport.
function catalogResolver(catalog) {
  const byId = new Map();
  const byName = new Map();
  for (const trick of catalog) {
    byId.set(String(trick._id), trick);
    const key = normalize(trick.name);
    if (key) byName.set(key, byName.has(key) ? null : trick);
  }
  return (item) =>
    item.trickipediaId ? byId.get(String(item.trickipediaId)) : byName.get(normalize(item.name));
}

async function findCanonical(db, item) {
  if (!item) return null;
  const collection = db.collection('trickipedia');
  if (item.trickipediaId) {
    if (!ObjectId.isValid(item.trickipediaId)) return null;
    return collection.findOne(
      { _id: new ObjectId(item.trickipediaId) },
      { projection: { name: 1 } },
    );
  }
  const name = normalize(item.name);
  if (!name) return null;
  const matches = await collection
    .find({ name: new RegExp(`^${escapeRegex(name)}$`, 'i') })
    .project({ name: 1 })
    .limit(2)
    .toArray();
  return matches.length === 1 ? matches[0] : null;
}

module.exports = { completedQuery, isComplete, catalogResolver, findCanonical };
