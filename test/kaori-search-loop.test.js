const assert = require('node:assert/strict');
const { test } = require('node:test');
const axios = require('axios');
const { generateCompanionResponse, generateKaoriGreeting } = require('../kaori-ai-response');
const { executeToolCall } = require('../kaori-tools');

const canonical = {
  _id: 'snowboard-360',
  name: 'Frontside 360 (Snowboard)',
  aliases: ['FS 360', 'FS3', 'Front 3'],
  description: 'A frontside 360 on a snowboard.',
  category: 'Snowboarding',
  difficulty: 'Intermediate',
  url: 'frontside-360-snowboard',
};

function matches(document, query) {
  return Object.entries(query).every(([key, value]) => {
    if (key === '$or') return value.some((clause) => matches(document, clause));
    if (value.$nin) return !value.$nin.includes(document[key]);
    if (value.$regex !== undefined) {
      const regex = new RegExp(value.$regex, value.$options);
      const field = document[key];
      return (Array.isArray(field) ? field : [field]).some((entry) => regex.test(entry || ''));
    }
    return document[key] === value;
  });
}

function trickDatabase(documents) {
  const queries = [];
  return {
    queries,
    collection(name) {
      assert.equal(name, 'trickipedia');
      return {
        find(query) {
          queries.push(query);
          let rows = documents.filter((document) => matches(document, query));
          return {
            sort() {
              rows.sort((a, b) => a.name.localeCompare(b.name));
              return this;
            },
            limit(count) {
              rows = rows.slice(0, count);
              return this;
            },
            async toArray() {
              return rows;
            },
          };
        },
      };
    },
  };
}

test('canonical trick names with parentheses are literal and retain their deep link', async () => {
  const db = trickDatabase([canonical]);
  const result = await executeToolCall('search_trickipedia', { search: canonical.name }, db, '');
  assert.equal(result.results[0].id, canonical._id);
  assert.equal(
    result.results[0].webUrl,
    'https://thetrickbook.com/trickipedia/snowboarding/frontside-360-snowboard',
  );
});

test('regex metacharacters cannot broaden a trick search or cause an invalid pattern', async () => {
  for (const search of ['.*', '[', 'FS|BS', 'Back\\flip', 'A+B?', '^360$']) {
    const literal = { _id: search, name: search };
    const db = trickDatabase([canonical, literal]);
    const result = await executeToolCall('search_trickipedia', { search }, db, '');
    assert.deepEqual(
      result.results.map((trick) => trick.id),
      [search],
    );
  }
});

test('rider shorthand matches aliases with or without letter-number spacing', async () => {
  for (const search of ['fs360', ' FS 360 ', 'fs3', 'FS 3', 'front3']) {
    const result = await executeToolCall(
      'search_trickipedia',
      { search },
      trickDatabase([canonical]),
      '',
    );
    assert.equal(result.results[0]?.id, canonical._id, search);
  }
});

test('exact names and aliases survive the five-result cap ahead of loose matches', async () => {
  const loose = Array.from({ length: 8 }, (_, index) => ({
    _id: `loose-${index}`,
    name: `A variation ${index}`,
    aliases: ['FS 360 Boneless'],
    description: 'Build on a frontside 360.',
  }));
  for (const search of ['frontside 360', 'fs360']) {
    const result = await executeToolCall(
      'search_trickipedia',
      { search },
      trickDatabase([...loose, canonical]),
      '',
    );
    assert.equal(result.results.length, 5);
    assert.equal(result.results[0].id, canonical._id);
    assert.equal(new Set(result.results.map((trick) => trick.id)).size, 5);
  }
});

test('sport and difficulty filters apply to every search tier', async () => {
  const db = trickDatabase([
    canonical,
    { ...canonical, _id: 'skate', category: 'Skateboarding' },
    { ...canonical, _id: 'hard', difficulty: 'Advanced' },
  ]);
  const result = await executeToolCall(
    'search_trickipedia',
    { search: 'fs360', category: 'snowboarding', difficulty: 'Intermediate' },
    db,
    '',
  );
  assert.deepEqual(
    result.results.map((trick) => trick.id),
    [canonical._id],
  );
  const literalCategory = await executeToolCall(
    'search_trickipedia',
    { search: 'fs360', category: 'Snow.*' },
    db,
    '',
  );
  assert.deepEqual(literalCategory.results, []);
});

function mockModel(t, responder) {
  const previousKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'test-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
  });
  const requests = [];
  t.mock.method(axios, 'post', async (_url, body) => {
    requests.push(structuredClone(body));
    return { data: { choices: [{ message: responder(requests.length), finish_reason: 'stop' }] } };
  });
  return requests;
}

test('a short coaching follow-up can plan a session without leaving chat', async (t) => {
  const { callOpenRouter } = require('../kaori-ai-response');
  const input = {
    sport: 'skateboarding',
    goal: 'Ollie',
    skills: [{ name: 'Ollie', landed: 2, attempts: 10 }],
    availability: [6],
  };
  const requests = mockModel(t, (round) =>
    round === 1
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'plan',
              type: 'function',
              function: { name: 'preview_coach_plan', arguments: JSON.stringify(input) },
            },
          ],
        }
      : { role: 'assistant', content: 'Practice your pop.' },
  );
  await callOpenRouter(
    [
      { role: 'user', content: 'Coach me on skateboarding. Ollie 2 of 10.' },
      { role: 'assistant', content: 'Which days can you ride?' },
      { role: 'user', content: 'Saturdays' },
    ],
    '',
    null,
    trickDatabase([]),
    '',
  );
  assert.match(requests[0].messages[0].content, /preview_coach_plan/);
  const result = JSON.parse(requests[1].messages.find((m) => m.role === 'tool').content);
  assert.equal(result.sessions.length, 4);
  assert.equal(result.sessions[0].focus, 'Ollie');
});

test('saved coaching inputs are scoped to coaching turns and kept out of system instructions', async (t) => {
  const { callOpenRouter } = require('../kaori-ai-response');
  const requests = mockModel(t, () => ({ role: 'assistant', content: 'OK' }));
  const id = '1234567890abcdef12345678';
  let reads = 0;
  const db = {
    collection: () => ({
      findOne: async ({ _id }) => {
        reads++;
        assert.equal(_id.toString(), id);
        return {
          sport: 'skiing',
          goal: 'private turns',
          availability: [2],
          skills: [{ name: 'Carve', landed: 2, attempts: 5 }],
          note: 'excluded',
        };
      },
    }),
  };
  for (const content of ['Coach me', 'Who won the contest?']) {
    await callOpenRouter([{ role: 'user', content }], '', null, db, id);
  }
  assert.equal(reads, 1);
  assert.match(requests[0].messages[1].content, /private turns/);
  assert.doesNotMatch(requests[0].messages[0].content, /private turns/);
  assert.doesNotMatch(JSON.stringify(requests), /excluded/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /private turns/);
});

function searchCall(round) {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: `lookup-${round}`,
        type: 'function',
        function: { name: 'search_trickipedia', arguments: '{"search":"fs360"}' },
      },
    ],
  };
}

test('three tool rounds are followed by a tool-free answer using the final results', async (t) => {
  const requests = mockModel(t, (round) =>
    round <= 3 ? searchCall(round) : { role: 'assistant', content: 'Here is your frontside 360!' },
  );
  const response = await generateKaoriGreeting(trickDatabase([canonical]));
  assert.equal(response, 'Here is your frontside 360!');
  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.equal(request.max_tokens, 1000);
    assert.equal(request.reasoning.effort, 'minimal');
  }
  assert.deepEqual(
    requests.map((request) => request.tool_choice),
    ['auto', 'auto', 'auto', 'none'],
  );
  const finalResults = requests[3].messages.filter((message) => message.role === 'tool');
  assert.equal(finalResults.length, 3);
  assert.equal(finalResults[2].tool_call_id, 'lookup-3');
  assert.equal(JSON.parse(finalResults[2].content).results[0].id, canonical._id);
});

test('a provider cannot execute a fourth tool round when tools are disabled', async (t) => {
  const requests = mockModel(t, searchCall);
  const db = trickDatabase([canonical]);
  assert.equal(await generateKaoriGreeting(db), null);
  assert.equal(requests.length, 4);
  assert.equal(db.queries.length, 9);
});

test('an immediate text answer does not incur additional model calls', async (t) => {
  const requests = mockModel(t, () => ({ role: 'assistant', content: 'Yooo! Ready to ride?' }));
  assert.equal(await generateKaoriGreeting(trickDatabase([])), 'Yooo! Ready to ride?');
  assert.equal(requests.length, 1);
});

test('a standalone greeting cannot restart the earlier failed trick search', async (t) => {
  const requests = mockModel(t, () => ({ role: 'assistant', content: 'Yooo! How is your day?' }));
  const db = {
    collection(name) {
      if (name === 'companion_profiles') return { findOne: async () => null };
      assert.equal(name, 'dm_messages', 'Greetings must not query retrieval or trick collections');
      return {
        find() {
          return {
            project() {
              return this;
            },
            sort() {
              return this;
            },
            limit() {
              return this;
            },
            async toArray() {
              return [
                {
                  senderId: '69c15e55c7ebe2c6884f1267',
                  content: 'hmm that got a bit complicated, can you ask me again? 🙈',
                  createdAt: new Date(2),
                },
                { senderId: 'rider', content: 'Show me a fs360', createdAt: new Date(1) },
              ];
            },
          };
        },
      };
    },
  };
  assert.equal(
    await generateCompanionResponse('Yooo', db, 'existing-conversation', ''),
    'Yooo! How is your day?',
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tool_choice, 'none');
  assert.deepEqual(
    requests[0].messages.filter((message) => message.role !== 'system'),
    [{ role: 'user', content: 'Yooo' }],
  );
});

test('a greeting followed by a real question still allows search tools', async (t) => {
  const requests = mockModel(t, () => ({ role: 'assistant', content: 'Here is a frontside 360.' }));
  const rag = require('../kaori-rag/kaori-query');
  t.mock.method(rag, 'search', async () => []);
  const db = { collection: () => ({ findOne: async () => null }) };
  await generateCompanionResponse('Yo, show me a fs360', db, null, '');
  assert.equal(requests[0].tool_choice, 'auto');
});
