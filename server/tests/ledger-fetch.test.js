/**
 * A raw provider request on the call ledger: the row carries its job, tokens
 * and failure, and the caller sees the parsed body or an error with a status.
 */
const rows = [];
jest.mock('../models/db', () => {
  const conn = () => ({
    insert: (row) => { rows.push(row); return { returning: async () => [{ id: rows.length }] }; },
    where: ({ id }) => ({ update: async (patch) => Object.assign(rows[id - 1], patch) }),
  });
  conn.fn = { now: () => new Date() };
  return conn;
});

const { ledgerFetchJson } = require('../services/llm/ledger-fetch');

const flush = () => new Promise((resolve) => { setImmediate(resolve); });
const before = process.env.GATE_LLM_CALL_LEDGER;
beforeEach(() => { rows.length = 0; process.env.GATE_LLM_CALL_LEDGER = 'true'; });
afterAll(() => { if (before === undefined) delete process.env.GATE_LLM_CALL_LEDGER; else process.env.GATE_LLM_CALL_LEDGER = before; });

test('a good answer is returned as sent and recorded with its job and tokens', async () => {
  const body = { candidates: [{ content: { parts: [{ text: 'hi' }] } }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 8 } };
  await expect(ledgerFetchJson('gemini', 'g-1', async () => ({ ok: true, json: async () => body }), { laneId: 'turf_ocr' })).resolves.toBe(body);
  await flush();
  expect(rows).toEqual([expect.objectContaining({ provider: 'gemini', requested_model: 'g-1', lane_id: 'turf_ocr', ok: true, input_tokens: 120, output_tokens: 8 })]);
});

test('a refused request throws with its status, keeps the provider text out of the message and records the failure', async () => {
  const request = async () => ({ ok: false, status: 429, text: async () => 'quota for 12 Main St' });
  await expect(ledgerFetchJson('gemini', 'g-1', request, { laneId: 'address_recovery' }))
    .rejects.toMatchObject({ message: 'gemini HTTP 429', status: 429, detail: 'quota for 12 Main St' });
  await flush();
  expect(rows).toEqual([expect.objectContaining({ lane_id: 'address_recovery', ok: false, error_code: 'gemini_429' })]);
});

describe('an answer the job throws away is a failed call, though the provider sent one', () => {
  const realFetch = global.fetch;
  const keys = ['OPENAI_API_KEY', 'GEMINI_API_KEY'];
  const saved = keys.map((k) => process.env[k]);
  beforeEach(() => keys.forEach((k) => { process.env[k] = 'test'; }));
  afterEach(() => {
    global.fetch = realFetch;
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  });
  const answers = (body) => { global.fetch = async () => ({ ok: true, status: 200, json: async () => body }); };
  const openai = (text) => ({ status: 'completed', output_text: text, output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
  const gemini = (text) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });

  test.each([
    ['property lookup, OpenAI', openai('not a record'), 'property_trio', () => require('../services/property-lookup/ai-property-lookup').lookupPropertyFromOpenAI('1 Test St')],
    ['property lookup, Gemini', gemini('not a record'), 'property_trio', () => require('../services/property-lookup/ai-property-lookup').lookupPropertyFromGemini('1 Test St')],
    ['dictation cleanup', openai('no'), 'dictation_cleanup', () => require('../services/dictation-cleanup').cleanupDictationTranscript('sprayed the whole back yard and both side gates before the rain came in today')],
    ['a listen with no words', { text: '' }, 'contact_pass', () => require('../services/call-recording-processor').transcribeWithOpenAI(Buffer.from('a'), { laneId: 'contact_pass' })],
    ['embeddings, one short', { data: [] }, 'embeddings', () => require('../services/llm/embed').embedTexts(['ants'])],
  ])('%s', async (_name, body, laneId, run) => {
    answers(body);
    await run();
    await flush();
    await flush();
    expect(rows).toEqual([expect.objectContaining({ lane_id: laneId, ok: false, error_code: expect.stringMatching(/^(invalid_|empty_text)/) })]);
  });
});

test('chat and embedding answers count their tokens under the names those replies use', async () => {
  const chat = { choices: [], usage: { prompt_tokens: 40, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 4 } } };
  await ledgerFetchJson('openai', 'o-1', async () => ({ ok: true, json: async () => chat }), { laneId: 'mentions_prober' });
  await ledgerFetchJson('perplexity', 'p-1', async () => ({ ok: true, json: async () => chat }), { laneId: 'mentions_prober' });
  await flush();
  expect(rows.map((r) => [r.provider, r.ok, r.input_tokens, r.cached_input_tokens, r.output_tokens]))
    .toEqual([['openai', true, 40, 4, 9], ['perplexity', true, 40, 4, 9]]);
});

test('a picture answer has no words in it and is still a good call', async () => {
  const body = { candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] } }] };
  await ledgerFetchJson('gemini', 'g-img', async () => ({ ok: true, json: async () => body }), { laneId: 'image_gen' });
  await ledgerFetchJson('openai', 'o-img', async () => ({ ok: true, json: async () => ({ data: [{ b64_json: 'AA==' }] }) }), { laneId: 'image_gen' });
  await flush();
  expect(rows.map((r) => [r.provider, r.ok, r.error_code ?? null])).toEqual([['gemini', true, null], ['openai', true, null]]);
});
