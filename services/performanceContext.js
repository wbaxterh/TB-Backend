const { verifiedPerformances } = require('../routes/performances');
const { PUBLIC_RIDER, PUBLIC_SPOT } = require('./publicKnowledge');

// Resolve specific names first, then use the public route's live visibility and credit checks.
async function performanceContext(db, query) {
  if (!db || process.env.KAORI_RAG_ENABLED === 'false') return '';
  if (
    !/\b(land(?:ed|ing|ings)?|footage|watch|clip|tricks?|did|done|stair|stomped|timestamp(?:ed)?|rollaway|attempt(?:ed)?|switch|nollie)\b/i.test(
      query,
    )
  )
    return '';
  const words =
    String(query)
      .slice(0, 512)
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.slice(0, 48) || [];
  if (words.length < 2) return '';
  const pairs = words.slice(1).map((w, i) => `${words[i]} ${w}`);
  const match = new RegExp(`^(?:${pairs.join('|')})(?: |$)`, 'i');
  const [riders, spots] = await Promise.all([
    db
      .collection('riders')
      .find(
        { ...PUBLIC_RIDER, $or: [{ canonicalName: match }, { aliases: match }] },
        { projection: { canonicalName: 1, aliases: 1 } },
      )
      .limit(20)
      .toArray(),
    db
      .collection('spots')
      .find({ ...PUBLIC_SPOT, name: match }, { projection: { name: 1 } })
      .limit(20)
      .toArray(),
  ]);
  const text = ` ${words.join(' ')} `;
  const named = riders.filter((r) =>
    [r.canonicalName, ...(r.aliases || [])].some(
      (n) => typeof n === 'string' && n.includes(' ') && text.includes(` ${n.toLowerCase()} `),
    ),
  );
  if (named.length > 1 || (!named.length && !spots.length)) return '';
  const filter = {};
  if (named.length) filter.riderId = named[0]._id;
  if (spots.length) filter.spotId = { $in: spots.map((s) => s._id) };
  const items = await verifiedPerformances(db, filter, true);
  if (!items.length)
    return named.length && spots.length
      ? 'Verified performances. No currently verified matching performance for this rider and spot. Say that you cannot confirm it from TrickBook. Do not claim it never happened or suggest an unverified clip.'
      : '';
  return [
    'Verified performances. Match the exact obstacle, rider and trick. Do not transfer a landing to another rail or infer a first, date, or attempt. Cite the corresponding Watch URL verbatim for each landing.',
    ...items.slice(0, 8).map((a) =>
      JSON.stringify({
        rider: a.rider.name,
        obstacle: a.spot.name,
        film: a.film.title,
        webUrl: `https://thetrickbook.com/media/couch/${encodeURIComponent(a.film.slug)}`,
        trick: a.trick?.name || a.landing,
        date: a.performedOn || 'unknown',
        Watch: `https://www.youtube.com/watch?v=${a.videoId}&t=${a.startSeconds}s`,
        source: a.sourceUrl,
      }),
    ),
  ].join('\n');
}
module.exports = { performanceContext };
