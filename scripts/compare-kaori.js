const axios = require('axios');
const { MongoClient } = require('mongodb');
const cases = require('../kaori-rag/answer-cases.json');
const { callOpenRouter, queryRAGContext } = require('../kaori-ai-response');
const { getCompanion } = require('../companion-registry');

function selectCases(args, date) {
  const coach = args.includes('--coach');
  const transfer = args.includes('--transfer');
  if (coach && transfer) throw Error('Choose either --coach or --transfer');
  return cases.filter(
    (c) =>
      (!c.expires || date < c.expires) &&
      (c.suite === 'coach') === coach &&
      (!transfer || c.suite === 'transfer'),
  );
}

function score(item, answer, { error, agent, calls = [] } = {}) {
  const text = !error && typeof answer === 'string' ? answer.trim() : '';
  const facts = item.facts.map((p) => new RegExp(p, 'i').test(text));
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
  const hits = item.links.map((u) => urls.includes(u.replace(/\/$/, '')));
  const links = item.either ? [hits.some(Boolean)] : hits;
  return { facts, links, complete: !!text && [...facts, ...links].every(Boolean) };
}

function summarize(results) {
  const groups = new Map();
  for (const row of results) {
    const key = `${row.agent ? 'kaori' : 'raw'}:${row.model}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([arm, rows]) => ({
    arm,
    questions: rows.length,
    errors: rows.filter((x) => x.error).length,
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
  if (!live) {
    console.log({ base, models, questions: active.map((x) => x.id), live: false });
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
              {
                model,
                messages,
                max_tokens: 1000,
                temperature: 0.7,
                reasoning: { effort: 'minimal' },
              },
              {
                headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
                timeout: 45000,
              },
            );
            record(data);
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
          answer,
          error,
          ...score(item, answer, { error, agent, calls }),
        };
      };
      results.push(
        ...(await Promise.all([
          run(base, true),
          ...(process.argv.includes('--agent-only') ? [] : models.map((m) => run(m, false))),
        ])),
      );
    }
    console.log(
      'RESULT:' +
        JSON.stringify({
          date,
          base,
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
module.exports = { score, summarize, selectCases };
