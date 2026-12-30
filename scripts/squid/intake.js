const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compare, digest, validate } = require('../rider-batch/policy');
const lanes = ['el-toro', 'career', 'results', 'brands', 'gaps', 'dern', 'xgames'];
function clean(s, max = 400) {
  assert(
    typeof s === 'string' &&
      s.trim() === s &&
      s.length &&
      s.length <= max &&
      !/[\p{Cc}\p{Cf}<>`]/u.test(s),
  );
  return s;
}
function candidate(row, lane, today) {
  assert(row.status === 'needs_review');
  const url = new URL(clean(row.sourceUrl, 512));
  assert(
    url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.pathname !== '/',
  );
  const checked = clean(row.checkedDate, 10);
  assert(new Date(checked).toISOString().slice(0, 10) === checked && checked <= today);
  const record = {
    lane,
    status: 'needs_review',
    entity: clean(row.entity, 150),
    sport: clean(row.sport, 40),
    claim: clean(row.claim),
    sourceUrl: url.href,
    checkedDate: checked,
  };
  for (const field of ['conflicts', 'evidenceGaps']) {
    assert(Array.isArray(row[field]) && row[field].length <= 8);
    record[field] = row[field].map((t) => clean(t));
  }
  if (row.result && ['results', 'xgames'].includes(lane)) record.result = row.result;
  return record;
}
async function batchFor(row, lookup) {
  assert(row.result && !row.conflicts.length && !row.evidenceGaps.length);
  const { slug, contest, year, placementNumber, publisher } = row.result;
  assert(
    row.result.stage === 'final' &&
      !/\b(?:quarter|cancel|postpon|prelim|qualif|semi|heat|round of)/i.test(contest),
  );
  const rider = {
    slug,
    canonicalName: row.entity,
    primarySport: row.sport,
    contestHistory: [{ contest, year, placementNumber, publisher, sourceUrl: row.sourceUrl }],
  };
  const batch = validate({ batchId: `dot-squid-${digest(rider).slice(0, 24)}`, riders: [rider] });
  for (const staging of [true, false]) {
    const profile = await lookup(slug, staging);
    assert.equal(compare(rider, profile).additions.length, 1);
  }
  return batch;
}
async function lookup(slug, staging) {
  const r = await fetch(
    `https://api.thetrickbook.com/${staging ? 'staging/' : ''}api/riders/editorial/${slug}`,
    { redirect: 'error', signal: AbortSignal.timeout(10000) },
  );
  assert(r.ok);
  return r.json();
}
function read(file) {
  const s = fs.lstatSync(file);
  assert(s.isFile() && s.size <= 65536);
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function ingestFile(root, file, lane, today, rows, problems) {
  const input = read(path.join(root, file));
  assert(input.lane === lane && Array.isArray(input.candidates) && input.candidates.length <= 30);
  for (const [i, r] of input.candidates.entries()) {
    try {
      const c = candidate(r, lane, today);
      const id = digest([c.entity, c.sport, c.claim, c.sourceUrl, c.result || null]);
      const prior = rows.get(id);
      if (!prior) rows.set(id, { id, file, ...c });
      else {
        for (const key of ['conflicts', 'evidenceGaps'])
          prior[key] = [...new Set([...prior[key], ...c[key]])];
      }
    } catch {
      problems.push(`${file}#${i}`);
    }
  }
}
function collect(root, today) {
  const rows = new Map(),
    problems = [];
  for (const lane of lanes) {
    const dir = path.join(root, lane);
    if (!fs.existsSync(dir)) continue;
    assert(fs.lstatSync(dir).isDirectory());
    for (const name of fs
      .readdirSync(dir)
      .filter((n) => /^\d{4}-\d\d-\d\d(-\d+)?\.json$/.test(n))
      .sort()
      .reverse()) {
      const file = `${lane}/${name}`;
      try {
        ingestFile(root, file, lane, today, rows, problems);
      } catch {
        problems.push(file);
      }
    }
  }
  return { rows, problems };
}
async function intake(root, today, request = lookup) {
  const { rows, problems } = collect(root, today);
  const blocked = [],
    batches = [];
  const grouped = new Map();
  const cache = new Map();
  function profile(slug, staging) {
    const key = `${slug}:${staging}`;
    if (!cache.has(key)) cache.set(key, request(slug, staging));
    return cache.get(key);
  }
  for (const row of rows.values()) {
    if (!row.result) continue;
    const key = JSON.stringify([
      row.entity,
      row.sport,
      row.result.year,
      row.result.contest,
    ]).toLowerCase();
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  for (const group of grouped.values()) {
    if (group.length !== 1) {
      blocked.push(...group.map((r) => r.id));
      continue;
    }
    const [r] = group;
    try {
      batches.push(await batchFor(r, profile));
    } catch {
      blocked.push(r.id);
    }
  }
  return {
    candidates: [...rows.values()],
    problems,
    blocked,
    batches,
    summary: `Review inbox: ${rows.size} unique candidates, ${problems.length} invalid, ${blocked.length} result holds, ${batches.length} proposed data batches. No publications.`,
  };
}
module.exports = { candidate, batchFor, intake, read };
