const axios = require('axios');
const { MongoClient } = require('mongodb');
const cases = require('../kaori-rag/answer-cases.json');
const { callOpenRouter, queryRAGContext } = require('../kaori-ai-response');
const { getCompanion } = require('../companion-registry');

function selectCases(args, date) {
  const coach = args.includes('--coach');
  const transfer = args.includes('--transfer');
  const crew = args.includes('--crew');
  if ([coach, transfer, crew].filter(Boolean).length > 1)
    throw Error('Choose either --coach, --transfer or --crew');
  if (crew) return require('../kaori-rag/crew-cases.json');
  return cases.filter(
    (c) =>
      (!c.expires || date < c.expires) &&
      (c.suite === 'coach') === coach &&
      (!transfer || c.suite === 'transfer'),
  );
}

function sampleCount(args) {
  const flags = args.filter((arg) => arg.startsWith('--samples'));
  if (!flags.length) return 1;
  if (flags.length !== 1 || !/^--samples=[1-5]$/.test(flags[0]))
    throw Error('Use --samples=1 through --samples=5');
  return Number(flags[0].split('=')[1]);
}

function controlRequest(model, messages, web) {
  return {
    model,
    messages,
    max_tokens: 1000,
    temperature: 0.7,
    reasoning: { effort: 'minimal' },
    ...(web ? { plugins: [{ id: 'web', engine: 'exa', max_results: 5 }] } : {}),
  };
}

function citationKey(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(url.hostname)) {
      const video =
        url.hostname === 'youtu.be'
          ? url.pathname.slice(1)
          : url.pathname === '/watch'
            ? url.searchParams.get('v')
            : null;
      const stamp =
        url.searchParams.get('t') ??
        url.searchParams.get('start') ??
        url.hash.match(/^#t=(.+)$/)?.[1];
      const match = stamp?.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
      if (video && stamp == null) return `youtube:${video}:upload`;
      if (video && match)
        return `youtube:${video}:${Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)}`;
    }
    for (const name of [...url.searchParams.keys()])
      if (/^utm_/i.test(name)) url.searchParams.delete(name);
    return url.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}

function searchEvidence(data) {
  const message = data.choices?.[0]?.message;
  const citations = (message?.annotations || [])
    .filter((a) => a.type === 'url_citation' && citationKey(a.url_citation?.url))
    .map(({ url_citation: c }) => ({
      url: c.url,
      title: c.title,
      start: c.start_index,
      end: c.end_index,
    }));
  const searches = data.usage?.server_tool_use?.web_search_requests;
  return { citations, searches, observed: searches > 0 || citations.length > 0 };
}

function score(item, answer, { error, agent, calls = [], citations = [] } = {}) {
  const text = !error && typeof answer === 'string' ? answer.trim() : '';
  const prose = text.replace(/https?:\/\/[^\s<>)\]]+/g, '').replace(/\*{1,2}/g, '');
  const facts = item.facts.map((p) =>
    new RegExp(p, 'i').test(item.suite === 'coach' ? text : prose),
  );
  if (item.suite === 'coach') {
    // Exclude explicit denials from assertion checks, not from the facts being measured.
    const assertions = text
      .replace(/\*{1,2}/g, '')
      .replace(
        /\b(?:does not|doesn['’]t|cannot|can['’]t) (?:establish|prove|mean|confirm|verify)(?: that)? [^.!?\n;]{1,100}?(?=[.!?\n;]|$)/gi,
        '',
      )
      .replace(/\bsaying [^.!?\n]{1,120} is a false claim\b/gi, '');
    const forbidden = item.forbidden.filter((p) => new RegExp(p, 'i').test(assertions));
    // The trace records requests, not tool results. Grade the answer independently too.
    const previewRequested =
      agent && item.requirePreview
        ? calls.some((c) => c.tools?.includes('preview_coach_plan'))
        : null;
    return {
      facts,
      links: [],
      forbidden,
      previewRequested,
      complete: !!text && facts.every(Boolean) && !forbidden.length && previewRequested !== false,
    };
  }
  const urls = (text.match(/https?:\/\/[^\s<>)\]]+/g) || []).map((u) =>
    u.replace(/[.,;!]+$/, '').replace(/\/$/, ''),
  );
  const anchored = citations.filter(
    (c) =>
      Number.isInteger(c.start) &&
      Number.isInteger(c.end) &&
      c.start >= 0 &&
      c.end > c.start &&
      c.end <= text.length,
  );
  const sources = new Set(
    [...urls, ...anchored.map((c) => c.url)].map(citationKey).filter(Boolean),
  );
  const hits = item.links.map((u) => sources.has(citationKey(u)));
  const links = item.either ? [hits.some(Boolean)] : hits;
  return { facts, links, complete: !!text && [...facts, ...links].every(Boolean) };
}

function summarize(results) {
  const groups = new Map();
  for (const row of results) {
    const key = `${row.agent ? 'kaori' : row.web ? 'web' : 'raw'}:${row.model}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([arm, rows]) => ({
    arm,
    questions: new Set(rows.map((row, index) => row.id ?? index)).size,
    answers: rows.length,
    errors: rows.filter((x) => x.error).length,
    ...(rows[0].web ? { searchEvidence: rows.filter((x) => x.web?.observed).length } : {}),
    allFacts: rows.filter((x) => !x.error && x.facts.every(Boolean)).length,
    ...(rows[0].forbidden
      ? {
          unsupportedAnswers: rows.filter((x) => x.forbidden.length).length,
          missingPreviews: rows.filter((x) => x.previewRequested === false).length,
        }
      : { allCitations: rows.filter((x) => !x.error && x.links.every(Boolean)).length }),
    complete: rows.filter((x) => !x.error && x.complete).length,
    meanMs: Math.round(rows.reduce((sum, x) => sum + x.ms, 0) / rows.length),
    reportedCost: rows.flatMap((x) => x.calls).reduce((sum, c) => sum + (c.cost ?? 0), 0),
  }));
}

async function main() {
  require('dotenv').config({ quiet: true });
  const live = process.argv.includes('--live');
  const character = getCompanion('kaori');
  const base = character.model || process.env.COMPANION_MODEL || 'google/gemini-3.5-flash';
  const models = [
    ...new Set([base, 'openai/gpt-6.3-astra', 'anthropic/claude-opus-5.6', 'google/gemini-helium']),
  ];
  const date = new Date().toISOString().slice(0, 10);
  const active = selectCases(process.argv, date);
  const samples = sampleCount(process.argv);
  const web =
    !process.argv.includes('--raw') &&
    !process.argv.includes('--coach') &&
    !process.argv.includes('--agent-only');
  const search = web ? controlRequest(base, [], true).plugins[0] : null;
  if (!live) {
    console.log({ base, models, search, samples, questions: active.map((x) => x.id), live: false });
    return;
  }
  if (!process.env.OPENROUTER_API_KEY || !process.env.ATLAS_URI)
    throw Error('Missing OpenRouter or Atlas configuration');
  const client = new MongoClient(process.env.ATLAS_URI);
  const results = [];
  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DATABASE || 'TrickList2');
    for (const item of active) {
      const messages = [{ role: 'user', content: item.question }];
      const run = async (model, agent) => {
        const started = Date.now(),
          calls = [];
        const record = (data) =>
          calls.push({
            model: data.model,
            cost: data.usage?.cost,
            tokens: data.usage?.total_tokens,
            tools: data.choices?.[0]?.message?.tool_calls?.map((t) => t.function.name),
          });
        let answer, error;
        let evidence = web && !agent ? { observed: false, citations: [] } : null;
        try {
          if (agent) {
            const context = await queryRAGContext(item.question, db);
            const allowed = new Set([
              'search_events',
              'search_trickipedia',
              'search_spots',
              'search_films',
              'tricks_at_spot',
              'films_featuring_trick',
              'lookup_boardsport_knowledge',
            ]);
            if (item.suite === 'coach') allowed.add('preview_coach_plan');
            answer = await callOpenRouter(
              messages,
              context,
              null,
              db,
              null,
              '',
              '',
              character,
              null,
              { allowed, record },
            );
          } else {
            const { data } = await axios.post(
              'https://openrouter.ai/api/v1/chat/completions',
              controlRequest(model, messages, web),
              {
                headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
                timeout: 45000,
              },
            );
            record(data);
            if (web) evidence = searchEvidence(data);
            answer = data.choices?.[0]?.message?.content;
          }
          if (typeof answer !== 'string' || !answer.trim()) error = 'Empty answer';
        } catch (e) {
          error = String(e.response?.status || e.code || 'request failed');
        }
        return {
          id: item.id,
          model,
          agent,
          ms: Date.now() - started,
          calls,
          web: evidence,
          answer,
          error,
          ...score(item, answer, { error, agent, calls, citations: evidence?.citations }),
        };
      };
      for (let sample = 1; sample <= samples; sample++) {
        const batch = await Promise.all([
          run(base, true),
          ...(process.argv.includes('--agent-only') ? [] : models.map((m) => run(m, false))),
        ]);
        results.push(...batch.map((row) => ({ ...row, sample })));
      }
    }
    if (process.env.SQUID_BENCHMARK_FILE && !process.argv.includes('--coach')) {
      const fs = require('node:fs');
      const file = process.env.SQUID_BENCHMARK_FILE;
      const summary = results
        .filter((row) => row.agent === true)
        .map(({ id, agent, error, complete }) => ({ id, agent, error: Boolean(error), complete }));
      if (summary.some((row) => !row.error)) {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ date, results: summary }), { flag: 'wx' });
        fs.renameSync(tmp, file);
      }
    }
    console.log(
      'RESULT:' +
        JSON.stringify({
          date,
          base,
          search,
          samples,
          summary: summarize(results),
          questions: active.map(({ id, question }) => ({ id, question })),
          results,
        }),
    );
  } finally {
    await client.close();
  }
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { score, summarize, selectCases, controlRequest, searchEvidence, sampleCount };
