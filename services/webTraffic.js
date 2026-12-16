const patterns = {
  Headless: /headlesschrome|phantomjs|playwright|puppeteer/i,
  Google: /googlebot|googleother|google-inspectiontool/i,
  Bing: /bingbot|bingpreview/i,
  Baidu: /baiduspider/i,
  Other: /bot\b|spider|crawler|slurp|facebookexternalhit|lighthouse|curl\/|python-requests/i,
};
const automated = new RegExp(
  Object.values(patterns)
    .map((r) => r.source)
    .join('|'),
  'i',
);

function webFilter(since, traffic) {
  const base = { timestamp: { $gte: since }, platform: { $in: ['web', null] } };
  return traffic === 'all' ? base : { ...base, userAgent: { $not: automated } };
}

function source(row) {
  const utm = row.properties?.utm_source;
  if (typeof utm === 'string' && utm.trim()) return utm.trim().slice(0, 80);
  try {
    const host = new URL(row.properties?.initial_referrer || row.referrer).hostname.replace(
      /^www\./,
      '',
    );
    if (host && !/(^|\.)thetrickbook\.com$/i.test(host)) return host;
  } catch {}
  return 'Direct / unknown';
}

async function trafficQuality(collection, since, traffic) {
  const cursor = collection
    .find(
      {
        ...webFilter(since, 'all'),
        event: { $in: ['$pageview', 'signup_completed'] },
        sessionId: { $type: 'string', $ne: '' },
      },
      {
        projection: {
          sessionId: 1,
          event: 1,
          userAgent: 1,
          referrer: 1,
          'properties.initial_referrer': 1,
          'properties.utm_source': 1,
        },
      },
    )
    .sort({ timestamp: 1 });
  const sessions = new Map(),
    bots = new Map(),
    converted = new Set();
  for await (const row of cursor) {
    const id = row.sessionId;
    const bot = Object.keys(patterns).find((key) => patterns[key].test(row.userAgent));
    if (bot && row.event === '$pageview' && !bots.has(id)) bots.set(id, bot);
    if (bot && traffic !== 'all') continue;
    if (row.event === 'signup_completed') converted.add(id);
    else if (!sessions.has(id)) sessions.set(id, source(row));
  }
  const groups = new Map(),
    breakdown = {};
  for (const name of bots.values()) breakdown[name] = (breakdown[name] || 0) + 1;
  let signups = 0;
  for (const [id, name] of sessions) {
    const group = groups.get(name) || { name, sessions: 0, signups: 0 };
    group.sessions++;
    if (converted.has(id)) {
      group.signups++;
      signups++;
    }
    groups.set(name, group);
  }
  return {
    breakdown,
    sessions: sessions.size,
    signups,
    sources: [...groups.values()]
      .sort((a, b) => b.signups - a.signups || b.sessions - a.sessions)
      .slice(0, 12),
  };
}

module.exports = { webFilter, trafficQuality };
