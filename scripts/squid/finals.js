const { load } = require('cheerio');
const assert = require('node:assert/strict');
const clean = (s) => s.replace(/\s+/g, ' ').trim();
const origin = 'https://www.xgames.com';
const editions = new Map([
  ['1201', 'Aspen 2025'],
  ['1205', 'Salt Lake City 2025'],
  ['1193', 'Ventura 2024'],
  ['1207', 'Aspen 2026'],
]);
function disciplines(html, id = '1201') {
  const $ = load(html);
  return [
    ...new Set(
      $('a[href]')
        .toArray()
        .map((el) => $(el).attr('href'))
        .filter(
          (u) =>
            /^https:\/\/www\.xgames\.com\/results\/\?event_id=\d+&discipline=\d+$/.test(u) &&
            new URL(u).searchParams.get('event_id') === id,
        ),
    ),
  ].sort();
}
function parse(html, sourceUrl, checkedDate) {
  const $ = load(html);
  const event = clean($('h2').first().text());
  const heading = clean($('h3').first().text());
  const edition = editions.get(new URL(sourceUrl).searchParams.get('event_id'));
  assert(edition && event === `X Games ${edition}`);
  assert(/ Podium$/i.test(heading) && !/(?:heat|qualif|semi|quarter|prelim|cancel)/i.test(heading));
  assert.equal($('table').length, 1);
  assert.equal(
    $('h1,h2,h3,h4,h5,h6').filter((_, el) => clean($(el).text()) === 'Final Results').length,
    1,
  );
  assert.deepEqual(
    $('table tr')
      .first()
      .find('th,td')
      .slice(0, 2)
      .toArray()
      .map((el) => clean($(el).text())),
    ['Rank', 'Athlete'],
  );
  const contest = `${event} - ${heading.replace(/ Podium$/i, '')}`;
  const sport = [
    [/snowboard/i, 'snowboarding'],
    [/\bski\b/i, 'skiing'],
    [/\bBMX\b/i, 'bmx'],
    [/skateboard/i, 'skateboarding'],
    [/\bMoto X\b/i, 'motocross'],
  ].find(([pattern]) => pattern.test(heading))?.[1];
  assert(sport);
  const candidates = [];
  for (const tr of $('table tr').slice(1)) {
    const cells = $(tr).find('td');
    const entity = clean(cells.eq(1).text());
    const place = clean(cells.eq(0).text());
    if (
      !entity ||
      !/^([1-9]|[1-9]\d)$/.test(place) ||
      cells.toArray().some((cell) => /\b(?:DNS|DNF|DSQ)\b/i.test($(cell).text()))
    )
      continue;
    candidates.push({
      entity,
      sport,
      claim: `${contest}: final place ${place}`,
      sourceUrl,
      checkedDate,
      status: 'needs_review',
      conflicts: [],
      evidenceGaps: [],
      result: {
        contest,
        year: Number(edition.slice(-4)),
        placementNumber: Number(place),
        publisher: 'X Games',
        stage: 'final',
      },
    });
  }
  assert(candidates.length > 0 && candidates.length <= 30);
  return candidates;
}
async function page(url) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(16000) });
  assert(r.ok);
  return r.text();
}
async function collect(db, today, url) {
  const candidates = parse(await page(url), url, today);
  const riders = await db
    .collection('riders')
    .find({ reviewStatus: 'published', canonicalName: { $in: candidates.map((c) => c.entity) } })
    .project({ slug: 1, canonicalName: 1, primarySport: 1 })
    .toArray();
  for (const c of candidates) {
    const matches = riders.filter(
      (r) => r.canonicalName === c.entity && r.primarySport === c.sport,
    );
    if (matches.length === 1) c.result.slug = matches[0].slug;
    else c.evidenceGaps.push('Resolve canonical rider identity');
  }
  return {
    lane: 'xgames',
    sourceUrl: url,
    candidates,
    summary: `${candidates.length} final placements for review. <${url}>`,
  };
}
async function finals(db, today, seen, save) {
  const pending = [];
  const holds = [];
  for (const [id, label] of editions) {
    const slug = label.toLowerCase().replaceAll(' ', '-');
    try {
      const urls = disciplines(await page(`${origin}/events/${slug}/`), id);
      assert(urls.length);
      pending.push(...urls.filter((url) => !seen.has(url)));
    } catch {
      holds.push(slug);
    }
  }
  let count = 0;
  // Keep one inaccessible discipline from starving the rest of the queue.
  const offset = Math.floor(Date.parse(today) / 86400000) % Math.max(1, pending.length);
  for (const url of [...pending.slice(offset), ...pending.slice(0, offset)].slice(0, 4)) {
    let report;
    try {
      report = await collect(db, today, url);
    } catch {
      holds.push(url);
      continue;
    }
    save(`xgames/${today}-${new URL(url).searchParams.get('discipline')}.json`, report);
    count += report.candidates.length;
  }
  return {
    lane: 'xgames',
    candidates: [],
    holds,
    summary: `X Games: ${count} placements for review. ${holds.length} source holds. ${pending.length} unprocessed pages at start.`,
  };
}
module.exports = { disciplines, parse, finals };
