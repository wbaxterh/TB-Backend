const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { intake, read } = require('./intake');
const root = path.resolve(process.argv[3] || 'memory/tb-review');
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());
function save(name, value) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { flag: 'wx' });
  fs.renameSync(tmp, file);
}
async function run(mode) {
  const disk = fs.statfsSync(process.cwd());
  if (os.freemem() < 2 * 2 ** 30 || disk.bavail * disk.bsize < 25 * 2 ** 30)
    return 'Deferred: low memory or disk';
  if (mode === 'intake') {
    const report = await intake(root, today);
    save('review/inbox.json', report);
    return report.summary;
  }
  assert(['health', 'finals'].includes(mode));
  const { MongoClient } = require('mongodb');
  const { ATLAS_URI } = require('dotenv').parse(fs.readFileSync('.env'));
  const client = new MongoClient(ATLAS_URI, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 3,
    socketTimeoutMS: 30000,
  });
  try {
    const db = client.db('TrickList2');
    if (mode === 'finals') {
      const dir = path.join(root, 'xgames');
      const file = `review/finals-${today}.json`;
      if (fs.existsSync(path.join(root, file))) return 'X Games finals already checked today';
      const seen = new Set(
        fs.existsSync(dir)
          ? fs
              .readdirSync(dir)
              .filter((n) => /^\d{4}-\d\d-\d\d(-\d+)?\.json$/.test(n))
              .map((n) => read(path.join(dir, n)).sourceUrl)
          : [],
      );
      const report = await require('./finals').finals(db, today, seen, save);
      save(file, report);
      return report.summary;
    }
    const reportFile = path.join(root, 'benchmark.json');
    const result = await require('./health').health(
      db,
      fs.existsSync(reportFile) ? read(reportFile) : null,
      read(path.resolve(__dirname, '../../probes.json')),
    );
    save('review/health.json', result);
    const calendar = await db
      .collection('events')
      .find({})
      .project({ _id: 0, title: 1, name: 1, slug: 1, startAt: 1, endAt: 1, city: 1, status: 1 })
      .toArray();
    save('review/calendar.json', { checkedAt: result.checkedAt, calendar });
    return result.summary;
  } finally {
    await client.close();
  }
}
run(process.argv[2])
  .then(console.log)
  .catch((e) => {
    console.error(`Squid check failed: ${e.name} ${e.code || ''}. Review locally; no publication.`);
    process.exitCode = 1;
  });
