/**
 * A raw provider request on the call ledger: the row carries its job, tokens
 * and failure, and the caller sees the parsed body or an error with a status.
 */
const rows = [];
jest.mock('../models/db', () => {
  const conn = () => ({ insert: (row) => { rows.push(row); return { returning: async () => [{ id: rows.length }] }; } });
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
