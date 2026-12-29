const { randomUUID, randomInt } = require('node:crypto');
const fs = require('node:fs');

function prepare(report) {
  const questions = new Map(report.questions.map((q) => [q.id, q.question]));
  const key = [];
  const packet = [];
  for (const row of report.results) {
    if (!questions.get(row.id) || !row.model) throw Error('Missing question or model');
    const id = randomUUID();
    const arm = `${row.agent ? 'kaori' : row.web ? 'web' : 'raw'}:${row.model}`;
    const failed = Boolean(row.error || !row.answer?.trim());
    key.push({ id, arm, questionId: row.id, sample: row.sample ?? 1, failed });
    if (failed) continue;
    const links = (row.web?.citations || [])
      .filter(
        (c) =>
          Number.isInteger(c.start) &&
          Number.isInteger(c.end) &&
          c.start >= 0 &&
          c.end > c.start &&
          c.end <= row.answer.length,
      )
      .map((c) => c.url);
    packet.push({
      id,
      question: questions.get(row.id),
      answer: row.answer,
      links: [...new Set(links)],
      factsCorrect: null,
      sourcesSupport: null,
      unsupportedClaim: null,
      notes: '',
    });
  }
  for (let i = packet.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [packet[i], packet[j]] = [packet[j], packet[i]];
  }
  return { packet, key };
}

function grade(packet, key) {
  const rows = new Map(packet.map((row) => [row.id, row]));
  if (
    !key.length ||
    rows.size !== packet.length ||
    new Set(key.map((k) => k.id)).size !== key.length
  )
    throw Error('Missing or duplicate review IDs');
  const totals = new Map();
  for (const entry of key) {
    const tally = totals.get(entry.arm) || {
      arm: entry.arm,
      answers: 0,
      errors: 0,
      correct: 0,
      supported: 0,
      unsupported: 0,
      complete: 0,
    };
    totals.set(entry.arm, tally);
    tally.answers++;
    if (entry.failed) {
      tally.errors++;
      continue;
    }
    const row = rows.get(entry.id);
    if (
      !row ||
      ![row.factsCorrect, row.sourcesSupport, row.unsupportedClaim].every(
        (x) => typeof x === 'boolean',
      )
    )
      throw Error(`Incomplete review: ${entry.id}`);
    rows.delete(entry.id);
    tally.correct += Number(row.factsCorrect);
    tally.supported += Number(row.sourcesSupport);
    tally.unsupported += Number(row.unsupportedClaim);
    tally.complete += Number(row.factsCorrect && row.sourcesSupport && !row.unsupportedClaim);
  }
  if (rows.size) throw Error('Unexpected review IDs');
  return [...totals.values()];
}

if (require.main === module) {
  const [mode, input, path] = process.argv.slice(2);
  const read = (file) =>
    JSON.parse(
      fs
        .readFileSync(file, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/^RESULT:/, ''),
    );
  if (mode === 'prepare' && path) {
    const { packet, key } = prepare(read(input));
    fs.mkdirSync(path);
    for (const [name, value] of Object.entries({ packet, key }))
      fs.writeFileSync(`${path}/${name}.json`, JSON.stringify(value, null, 2), {
        flag: 'wx',
        mode: 0o600,
      });
    console.log(`${packet.length} answers to grade; share only packet.json`);
  } else if (mode === 'grade' && path)
    console.log(JSON.stringify(grade(read(input), read(path)), null, 2));
  else throw Error('prepare <report.json> <new-directory> or grade <packet.json> <key.json>');
}
module.exports = { prepare, grade };
