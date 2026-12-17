// Invoked only by an SSH forced command. The key fixes the environment.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { compare, digest, validate } = require('./policy');
const production = process.argv[2] === 'production';
const databaseName = production ? 'TrickList2' : 'TrickList2Staging';
const home = os.homedir();
const repo = path.join(home, production ? 'TB-Backend' : 'TB-Backend-staging');
const state = path.join(home, '.trickbook-rider', 'proofs');
const write = (file, data) =>
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
async function inspect(payload, live) {
  const base = `https://api.thetrickbook.com/${live ? '' : 'staging/'}api/riders/editorial/`;
  const diff = [];
  for (const rider of payload.riders) {
    const response = await fetch(base + rider.slug, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    assert(response.ok);
    diff.push(compare(rider, await response.json()));
  }
  return diff;
}
function invoke(dir, mode, proof) {
  const report = path.join(dir, `${mode}.json`);
  const args = [
    'run',
    '--silent',
    'riders:enrich',
    '--',
    '--strict-contest-batch',
    `--input=${dir}/input.json`,
    `--report=${report}`,
  ];
  if (production) args.push('--production', `--canary-evidence=${dir}/canary.json`);
  if (mode === 'apply') args.push('--apply', `--dry-run-evidence=${dir}/preview.json`);
  const conf = require('dotenv').parse(fs.readFileSync(path.join(repo, '.env')));
  assert(conf.ATLAS_URI && (conf.MONGODB_DATABASE || 'TrickList2') === databaseName);
  execFileSync('npm', args, {
    stdio: 'pipe',
    timeout: 90000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      MONGODB_DATABASE: databaseName,
      MONGODB_DATABASE_PRODUCTION: 'TrickList2',
      ATLAS_URI: conf.ATLAS_URI,
    },
  });
  const result = read(report);
  assert(
    result.databaseName === databaseName &&
      result.payloadHash === proof &&
      !result.errors &&
      !result.notFound,
  );
  return result;
}
function checkPreview(result, diff) {
  assert(result.dryRun && result.details.length === diff.length);
  for (const [i, expected] of diff.entries()) {
    const row = result.details[i];
    assert.equal(row.slug, expected.slug);
    if (!expected.additions.length) {
      assert.equal(row.status, 'no_changes');
      continue;
    }
    assert(row.status === 'enrichable' && row.riderId === expected.identity);
    assert.deepEqual(Object.keys(row.changes), ['contestHistory']);
    const change = row.changes.contestHistory;
    assert.equal(change.added, expected.additions.length);
    const appended = change.value.slice(-change.added).map(({ accessedAt, ...rest }) => rest);
    assert.deepEqual(appended, expected.additions);
  }
}
async function run(input, dir) {
  const { payload, head, bestTrick } = input;
  assert(typeof head === 'string' && /^[a-f0-9]{40}$/.test(head));
  validate(payload, bestTrick);
  const hash = digest(payload);
  assert(typeof bestTrick === 'boolean');
  const ticket = digest({ hash, head, bestTrick });
  const proofFile = path.join(state, `${ticket}.json`);
  const command = process.env.SSH_ORIGINAL_COMMAND;
  assert(['preview', 'submit'].includes(command));
  write(`${dir}/input.json`, payload);
  const staged = await inspect(payload, false);
  const live = await inspect(payload, true);
  const approval = digest({ ticket, live });
  const diff = production ? live : staged;
  const previous = fs.existsSync(proofFile) ? read(proofFile) : null;
  if (production) {
    assert(
      previous?.approval === approval && input.approval === approval,
      'Missing or stale approval',
    );
    assert(
      previous.ticket === ticket &&
        previous.hash === hash &&
        previous.apiVerified &&
        previous.enrichedCount > 0,
    );
    assert(Date.now() - Date.parse(previous.verifiedAt) < 86400000);
    assert(staged.every((row) => !row.additions.length));
    assert.deepEqual(
      previous.stagedIds,
      staged.map((r) => r.identity),
    );
    write(`${dir}/canary.json`, previous);
  }
  const preview = invoke(dir, 'preview', hash);
  checkPreview(preview, diff);
  if (command === 'preview') return { status: 'preview', hash, approval, staged, live };
  if (preview.enrichable) {
    const applied = invoke(dir, 'apply', hash);
    assert.equal(applied.enriched, preview.enrichable);
    if (!production) {
      // A failed API read after commit must be recoverable without another write.
      const receipt = `${proofFile}.receipt`;
      if (!fs.existsSync(receipt)) write(receipt, { ticket, hash, enriched: applied.enriched });
    }
  }
  const after = await inspect(payload, production);
  assert(after.every((r, i) => !r.additions.length && r.identity === diff[i].identity));
  checkPreview(invoke(dir, 'replay', hash), after);
  if (!production) {
    const stagingCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const receipt = read(`${proofFile}.receipt`);
    assert(receipt.ticket === ticket && receipt.hash === hash);
    const enrichedCount = receipt.enriched;
    assert(enrichedCount > 0, 'No successful staging apply for this submission');
    const proof = {
      environment: 'staging',
      hash,
      ticket,
      approval,
      stagingCommit,
      enrichedCount,
      stagedIds: after.map((r) => r.identity),
      apiVerified: true,
      verifiedAt: new Date().toISOString(),
    };
    write(`${proofFile}.new-${process.pid}`, proof);
    fs.renameSync(`${proofFile}.new-${process.pid}`, proofFile);
  } else fs.unlinkSync(proofFile);
  return { status: 'verified', hash, approval, staged, live, enriched: preview.enrichable };
}
async function main() {
  process.umask(0o077);
  assert(['production', 'staging'].includes(process.argv[2]));
  if (process.env.SSH_ORIGINAL_COMMAND === 'health') {
    process.stdout.write(JSON.stringify({ databaseName, ready: true }));
    return;
  }
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const part of process.stdin) {
    raw += part;
    assert(raw.length <= 65536);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rider-review-'));
  try {
    process.stdout.write(JSON.stringify(await run(JSON.parse(raw), dir)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
if (require.main === module)
  main().catch(() => {
    process.stderr.write(
      'Rider batch rejected or verification failed. Check the preview and live state before retrying.\n',
    );
    process.exitCode = 1;
  });
module.exports = { checkPreview };
