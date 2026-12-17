const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const publications = new Set([
  'xgames.com',
  'worldskate.org',
  'streetleague.com',
  'fis-ski.com',
  'usskiandsnowboard.org',
  'olympics.com',
  'olympics.com.au',
  'uci.org',
  'worldsurfleague.com',
  'isasurf.org',
  'theboardr.com',
]);
const sports = new Set([
  'skateboarding',
  'snowboarding',
  'skiing',
  'bmx',
  'mtb',
  'surfing',
  'wakeboarding',
  'rollerblading',
  'scooter',
]);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function exact(value, fields) {
  assert(value && typeof value === 'object' && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), fields.sort());
}
function text(value, limit) {
  assert(
    typeof value === 'string' &&
      value.length > 0 &&
      value.length <= limit &&
      value === value.trim(),
  );
  assert(!/[\p{Cc}\p{Cf}<>`]/u.test(value));
}
function key(label, year, sport) {
  let name = label
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (/^(winter )?x games\b/.test(name)) {
    name = name.replace(
      /\b(monster energy|the real cost|americas navy|thayers|wendys|jeep|pacifico|toyota|on the sonic park course|sonic|stake|finals?)\b/g,
      ' ',
    );
    if (sport === 'skateboarding') name = name.replace(/\b(skb|skateboard)\b/g, ' ');
    if (sport === 'snowboarding') name = name.replace(/\b(sbd|snowboard)\b/g, ' ');
  }
  return `${year}:${name
    .replace(new RegExp(`\\b${year}\\b`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim()}`;
}
function validate(payload, bestTrick = false) {
  exact(payload, ['batchId', 'riders']);
  text(payload.batchId, 64);
  assert(/^dot-[a-z0-9-]+$/.test(payload.batchId));
  assert(Array.isArray(payload.riders) && payload.riders.length > 0 && payload.riders.length <= 15);
  const slugs = new Set();
  let count = 0;
  for (const rider of payload.riders) {
    exact(rider, ['slug', 'canonicalName', 'primarySport', 'contestHistory']);
    text(rider.slug, 120);
    text(rider.canonicalName, 100);
    assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rider.slug) && !slugs.has(rider.slug));
    slugs.add(rider.slug);
    assert(sports.has(rider.primarySport));
    assert(Array.isArray(rider.contestHistory) && rider.contestHistory.length);
    const seen = new Set();
    for (const row of rider.contestHistory) {
      exact(row, ['contest', 'year', 'placementNumber', 'publisher', 'sourceUrl']);
      text(row.contest, 150);
      text(row.publisher, 80);
      text(row.sourceUrl, 512);
      assert(
        !/\b(qualif\w*|semi[ -]?finals?|dns|dnf|disqualified|heat|prelims?)\b/i.test(row.contest),
      );
      assert(bestTrick === true || !/best[\W_]*trick/i.test(row.contest));
      assert(
        Number.isInteger(row.year) && row.year >= 1900 && row.year <= new Date().getUTCFullYear(),
      );
      assert(
        Number.isInteger(row.placementNumber) &&
          row.placementNumber >= 1 &&
          row.placementNumber < 99,
      );
      const url = new URL(row.sourceUrl);
      assert(
        url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          !url.port &&
          url.pathname.length > 1,
      );
      assert(publications.has(url.hostname.replace(/^www\./, '')));
      const id = key(row.contest, row.year, rider.primarySport);
      assert(!seen.has(id));
      seen.add(id);
      count++;
    }
  }
  assert(count <= 30);
  return payload;
}

function compare(spec, profile) {
  assert(
    profile.slug === spec.slug &&
      profile.canonicalName === spec.canonicalName &&
      profile.primarySport === spec.primarySport,
  );
  assert(profile.claimStatus === 'unclaimed' && profile.profileType === 'editorial');
  const history = profile.contestHistory || [];
  const additions = [];
  for (const row of spec.contestHistory) {
    const id = key(row.contest, row.year, spec.primarySport);
    const matches = history.filter((h) => key(h.contest, h.year, spec.primarySport) === id);
    if (matches.length) {
      assert(
        matches.length === 1 && Object.entries(row).every(([k, v]) => matches[0][k] === v),
        'Existing event differs',
      );
      continue;
    }
    assert(
      !(profile.notableResults || []).some((h) => key(h.event, h.year, spec.primarySport) === id),
      'Review existing highlight',
    );
    additions.push(row);
  }
  return { slug: spec.slug, identity: String(profile._id), additions };
}
module.exports = { compare, digest, validate };
