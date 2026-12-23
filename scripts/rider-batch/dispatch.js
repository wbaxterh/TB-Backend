const fs = require('node:fs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { validate, digest } = require('./policy');

async function github(path) {
  const response = await fetch(`https://api.github.com/repos/wbaxterh/TB-Backend/${path}`, {
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  assert(response.ok, 'Cannot read pull request');
  return response.json();
}
async function submission(number, expectedHead, bestTrick, request = github) {
  assert(/^[1-9]\d{0,8}$/.test(number));
  const pr = await request(`pulls/${number}`);
  assert(pr.state === 'open' && !pr.draft && pr.base.ref === 'staging' && pr.changed_files === 1);
  const head = pr.head.sha;
  assert(
    /^[a-f0-9]{40}$/.test(head) && (!expectedHead || head === expectedHead),
    'PR changed since staging',
  );
  const files = await request(`pulls/${number}/files`);
  assert(files.length === 1 && files[0].status === 'added');
  const { filename, sha } = files[0];
  assert(/^rider-batches\/dot-[a-z0-9-]+\.json$/.test(filename));
  const file = await request(`contents/${filename}?ref=${head}`);
  assert(
    file.type === 'file' && file.sha === sha && file.encoding === 'base64' && file.size <= 32768,
  );
  const payload = validate(
    JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')),
    bestTrick,
  );
  assert.equal(filename, `rider-batches/${payload.batchId}.json`);
  return { payload, head, bestTrick };
}
async function main() {
  const env = process.env;
  const production = process.argv[2] === 'production';
  if (production) assert(env.APPROVAL && env.EXPECTED_HEAD);
  const input = await submission(
    env.PR_NUMBER,
    env.EXPECTED_HEAD,
    env.INCLUDE_BEST_TRICK === 'true',
  );
  if (production) input.approval = env.APPROVAL;
  assert(['preview', 'staging', 'promote'].includes(env.MODE));
  const result = JSON.parse(
    execFileSync(
      'ssh',
      [
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'ConnectTimeout=15',
        '-o',
        `UserKnownHostsFile=${env.RUNNER_TEMP}/rider-host`,
        '-i',
        `${env.RUNNER_TEMP}/rider-key`,
        'ubuntu@api.thetrickbook.com',
        env.MODE === 'preview' ? 'preview' : 'submit',
      ],
      { input: JSON.stringify(input), encoding: 'utf8', timeout: 540000 },
    ),
  );
  assert.equal(result.hash, digest(input.payload));
  assert.equal(result.status, env.MODE === 'preview' ? 'preview' : 'verified');
  assert(/^[a-f0-9]{64}$/.test(result.approval));
  const lines = [
    `### ${production ? 'Production' : 'Staging'}: ${result.status}`,
    `PR #${env.PR_NUMBER} at \`${input.head}\``,
    `Batch SHA-256: \`${result.hash}\``,
    `Best Trick allowed: ${input.bestTrick}`,
    '',
    'Pending production additions before this step:',
    '```json',
    JSON.stringify(
      result.live.map(({ slug, additions }) => ({ slug, additions })),
      null,
      2,
    ),
    '```',
    `Staging additions before this step: ${result.staged.reduce((n, r) => n + r.additions.length, 0)}`,
  ];
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  fs.appendFileSync(
    env.GITHUB_OUTPUT,
    `head=${input.head}\napproval=${result.approval}\nchanges=${result.live.some((r) => r.additions.length)}\n`,
  );
}
if (require.main === module)
  main().catch(() => {
    process.stderr.write(
      'Check the PR, batch schema, environment and staging proof. No automatic retry.\n',
    );
    process.exitCode = 1;
  });
module.exports = { submission };
