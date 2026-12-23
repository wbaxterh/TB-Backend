// Read-only: candidates never enter the automatic event upserter.
const { load } = require('cheerio');
const { parseBoardrPage } = require('../services/events/boardr');
const sources = [
  [
    'redbull',
    'https://www.redbull.com/us-en/events',
    /^\/us-en\/events\/[^/]*(heavy-metal|rail-jam|snowboard|skate|surf|bmx|freeride|slopestyle|crankworx|bike|wakeboard)[^/]*$/i,
  ],
  [
    'redbull',
    'https://www.redbull.com/us-en/event-series/red-bull-heavy-metal',
    /^\/us-en\/events\/[^/]*heavy-metal[^/]*$/i,
  ],
  ['snowleague', 'https://thesnowleague.com/events/', /^\/events\/s\d+-[\w-]+-\d{4}\/$/],
  ['monster', 'https://www.monsterenergy.com/en-us/events/', /^\/en-us\/events\/[\w-]+\/?$/],
  [
    'boardr',
    'https://www.theboardr.com/events',
    /^\/events\/\d+\/[^/]*(?:monster_energy|rockstar_energy|red_bull|rail_jam)[^/]*$/i,
  ],
  ['rockstar', 'https://news.vailresorts.com/news-and-stories?l=100', /^\/[\w-]+$/i],
  [
    'mammoth',
    'https://www.mammothmountain.com/things-to-do/events',
    /^\/things-to-do\/events\/unbound-series\/(?:rail-jam|slopestyle)-\d+$/,
  ],
  ['xgames', 'https://www.xgames.com/', /^\/events\/[\w-]+-20\d\d\/$/],
];
const clean = (s) => s.replace(/\s+/g, ' ').trim();
function discover([brand, index, path], html) {
  if (brand === 'boardr')
    return parseBoardrPage(html)
      .filter((e) => /monster energy|rockstar energy|red bull|rail[- ]?jam/i.test(e.title))
      .map((e) => e.sourceUrl);
  const $ = load(html),
    urls = new Set();
  for (const el of $('a[href]')) {
    const href = $(el).attr('href');
    if (brand === 'rockstar' && !/rockstar energy open/i.test($(el).text())) continue;
    if (/YYYY-MM-DD/.test(href)) continue;
    if (!URL.canParse(href, index)) continue;
    const u = new URL(href, index);
    if (u.origin !== new URL(index).origin || !path.test(u.pathname)) continue;
    urls.add(u.origin + u.pathname);
  }
  return [...urls];
}

function extract(brand, url, html) {
  const $ = load(html);
  const events = [];
  for (const el of $('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse($(el).text());
      events.push(
        ...[data]
          .flat()
          .flatMap((x) => x['@graph'] || [x])
          .filter((x) => ['Event', 'SportsEvent'].includes(x['@type'])),
      );
    } catch {
      /* unparseable metadata goes to manual review */
    }
  }
  $('style,script,header,footer,nav,noscript').remove();
  const title = clean($('h1').first().text());
  const body = clean($('body').text());
  const text = (
    brand === 'boardr' && title && body.includes(title) ? body.slice(body.indexOf(title)) : body
  ).slice(0, 1500);
  const row = { brand, url, title, excerpt: text.slice(0, 300) };
  if (
    /cancelled|canceled|postponed/i.test(text) ||
    events.some((e) => /cancel|postpon/i.test(e.eventStatus))
  )
    return { ...row, hold: 'status review' };
  if (events.length === 1 && ['redbull', 'monster', 'mammoth'].includes(brand)) {
    const e = events[0];
    if (!e.startDate || !e.endDate || !e.location || !title)
      return { ...row, hold: 'incomplete event' };
    return {
      ...row,
      start: e.startDate,
      end: e.endDate,
      venue: e.location.name || e.location.address?.streetAddress,
    };
  }
  if (brand === 'rockstar') {
    const m = text.match(
      /returns Dec\.\s*(\d+)\s*[-–]\s*(\d+).{1,1100}?\b(20\d{2}) Rockstar Energy Open/i,
    );
    if (m)
      return {
        ...row,
        title: `Rockstar Energy Open ${m[3]}`,
        start: `${m[3]}-12-${m[1]}`,
        end: `${m[3]}-12-${m[2]}`,
      };
  }
  if (['snowleague', 'xgames', 'boardr'].includes(brand)) {
    const m = text
      .slice(0, 350)
      .match(
        /(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\s*[-–]\s*(\d{1,2}),\s*(20\d\d)/i,
      );
    if (title && m) {
      const month = new Date(`${m[1]} 1, 2000 UTC`).getUTCMonth() + 1;
      const date = (d) => [m[4], String(month).padStart(2, '0'), d.padStart(2, '0')].join('-');
      const inconsistent =
        brand === 'xgames' &&
        !url.includes(`${title.toLowerCase().split(' ').slice(-2).join('-')}/`);
      return {
        ...row,
        title: brand === 'snowleague' ? `The Snow League ${title}` : title,
        start: date(m[2]),
        end: date(m[3]),
        ...(inconsistent ? { hold: 'heading disagrees with event URL' } : {}),
      };
    }
  }
  return { ...row, hold: 'verify dates' };
}

function classify(row, calendar, today) {
  if (row.hold) return 'hold';
  for (const d of [row.start, row.end]) {
    if (
      typeof d !== 'string' ||
      !Number.isFinite(Date.parse(d)) ||
      !new Date(d.slice(0, 10)).toISOString().startsWith(d.slice(0, 10))
    )
      return 'hold';
  }
  if (Date.parse(row.end) < Date.parse(row.start)) return 'hold';
  if (row.end.slice(0, 10) < today) return 'past';
  const exact = calendar.filter(
    (e) => e.sourceUrl?.replace(/\/$/, '') === row.url.replace(/\/$/, ''),
  );
  if (exact.length) {
    const e = exact[0];
    const local = (d) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: e.timezone || 'UTC',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(d));
    return exact.length === 1 &&
      e.endAt &&
      local(e.startAt) === row.start.slice(0, 10) &&
      local(e.endAt) === row.end.slice(0, 10) &&
      ['scheduled', 'ongoing'].includes(e.status)
      ? 'listed'
      : 'reconcile';
  }
  const terms = [...new Set(row.title.toLowerCase().match(/[a-z]{4,}/g) || [])];
  if (
    calendar.some(
      (e) =>
        Math.abs(Date.parse(e.startAt) - Date.parse(row.start)) < 86400000 * 2 &&
        terms.filter((t) =>
          e.title
            ?.toLowerCase()
            .split(/[^a-z]+/)
            .includes(t),
        ).length >= Math.min(2, terms.length),
    )
  )
    return 'possible duplicate';
  return 'review';
}

async function read(url) {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (!text.trim()) throw Error('Empty response');
  return text;
}
async function main() {
  const checkedAt = new Date().toISOString();
  const calendar = [];
  let cursor = '';
  do {
    const p = JSON.parse(await read(`https://api.thetrickbook.com/api/events?cursor=${cursor}`));
    calendar.push(...p.events);
    if (
      p.nextCursor !== null &&
      (!/^\d+$/.test(p.nextCursor) ||
        Number(p.nextCursor) <= Number(cursor) ||
        calendar.length > 20000)
    )
      throw Error('Incomplete calendar');
    cursor = p.nextCursor;
  } while (cursor);
  const queue = new Map(),
    health = [],
    rows = [];
  for (const src of sources) {
    const [brand, index] = src;
    try {
      const urls = discover(src, await read(index));
      health.push({
        index,
        found: urls.length,
        ...(!urls.length ? { error: 'No matching links' } : {}),
        truncated: urls.length > 20,
      });
      for (const url of urls.slice(0, 20)) queue.set(url, brand);
    } catch (e) {
      health.push({ index, error: e.message });
    }
  }
  for (const [url, brand] of queue) {
    try {
      const row = extract(brand, url, await read(url));
      rows.push({ ...row, status: classify(row, calendar, checkedAt.slice(0, 10)) });
    } catch (e) {
      rows.push({ brand, url, status: 'hold', hold: e.message });
    }
  }
  console.log(JSON.stringify({ checkedAt, calendarCount: calendar.length, health, rows }, null, 2));
  if (!rows.length) process.exitCode = 1;
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { sources, discover, extract, classify };
