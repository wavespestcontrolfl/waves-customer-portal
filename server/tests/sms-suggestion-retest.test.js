// The before-and-after exam of suggested replies (ops/agents/sms-suggestion-retest.js). No database and no provider: the rows, the
// prices and every provider answer are made up here. Its SQL is checked on real tables in sms-draft-ops-postgres.test.js.
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.OPENAI_API_KEY = 'test-key';
process.env.GATE_LLM_CALL_LEDGER = 'false';
process.env.GATE_LLM_DISPATCH_METRICS = 'false';
process.env.GATE_SMS_REAL_ANSWERS = 'true';

// A query on any table, whatever its conditions, answers with the rows given for that table.
const mockRows = {};
const mockWrites = [];
const mockDb = (table) => {
  const query = new Proxy(() => {}, {
    get: (_, method) => {
      if (method === 'then') return (resolve) => resolve(mockRows[String(table).split(' ')[0]] || []);
      if (method === 'first') return async () => (mockRows[String(table).split(' ')[0]] || [])[0];
      return (...args) => {
        if (['insert', 'update', 'del', 'delete', 'increment'].includes(method)) mockWrites.push([table, method, args]);
        return query;
      };
    },
  });
  return query;
};
mockDb.raw = (sql) => sql;
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('../services/llm/call');
const { normalizeModelId } = require('../services/llm-cost');
const { run, spendingStop, pickSpread } = require('../../ops/agents/sms-suggestion-retest');
const { testPhone } = require('./helpers/test-phone');

const NOW = new Date('2031-03-05T12:00:00Z');
const T0 = Date.parse('2031-03-04T12:00:00Z');
const at = (seconds) => new Date(T0 + seconds * 1000);
const PHONE = testPhone();
const LINE = testPhone();
const FACTS = 'CUSTOMER: active\nACCOUNT FLAGS:\n- none\n\nRECENT SMS THREAD:\n[CUSTOMER] hi';
const policies = MODELS.TEXT_POLICIES;
const MODEL_IDS = [...new Set([MODELS.ROUTES.smsDraftDefault, MODELS.ROUTES.smsDraftSaveSale,
  ...['smsVerifier', 'reviewPraiseClassifier', 'highStakes', 'fastStructured'].flatMap((name) => [policies[name].primary, policies[name].fallback])].map((route) => route.model))];
const quotes = { loadQuotesAndEmails: jest.fn(async () => ({ quotes: [], emails: [] })), quotesEmailsSection: () => 'QUOTES ON FILE: none\n' };

let nextId = 0;
const text = (seconds, body, over = {}) => {
  const row = { id: `text-${nextId += 1}`, customer_id: 'customer-1', direction: 'inbound', from_phone: PHONE, to_phone: LINE, message_body: body, message_type: 'inbound',
    status: 'received', metadata: { media: [] }, person_check: null, created_at: at(seconds), ...over };
  mockRows.sms_log.push(row);
  return row;
};
const staffText = (seconds, body) => text(seconds, body, { direction: 'outbound', from_phone: LINE, to_phone: PHONE, message_type: 'manual', status: 'delivered' });
const practiceDraft = (row, over = {}) => mockRows.message_drafts.push({
  id: `draft-of-${row.id}`, sms_log_id: row.id, customer_id: row.customer_id, inbound_message: row.message_body, draft_response: 'The old reply.', intended_actions: { verify: { converged: true } },
  facts_block: FACTS, created_at: new Date(row.created_at.getTime() + 20000), from_phone: row.from_phone, text_at: row.created_at,
  first_name: 'Marigold', last_name: 'Testa', phone: row.from_phone, email: 'testa@example.com', address_line1: '12 Sample Trce', ...over,
});
const asked = (seconds, body, over) => { const row = text(seconds, body, over); practiceDraft(row); return row; };

async function exam(argv, deps = {}) {
  const lines = [];
  const given = { generate: jest.fn(async () => ({ parsed: { reply: 'The new reply.' }, passes: 1, converged: true })), personCheck: jest.fn(async () => 'no'), send: jest.fn(), ...deps };
  const total = await run({ dbi: mockDb, argv, now: NOW, log: (line) => lines.push(JSON.parse(line.slice('RETEST '.length))), quotes, fetchImpl: jest.fn(), ...given });
  return { total, lines, summary: lines[0], rows: lines.filter((line) => line.id), ...given };
}

beforeEach(() => {
  mockWrites.length = 0;
  for (const table of Object.keys(mockRows)) delete mockRows[table];
  Object.assign(mockRows, {
    sms_log: [], message_drafts: [],
    llm_model_prices: MODEL_IDS.map((model) => ({ model_key: normalizeModelId(model), provider: MODELS.MODEL_CATALOG[model]?.provider, input_per_mtok: 3, output_per_mtok: 15, cache_read_per_mtok: 0.3, cache_write_per_mtok: 6 })),
  });
  quotes.loadQuotesAndEmails.mockClear();
});

describe('the money stop', () => {
  const prices = new Map(MODEL_IDS.map((model) => [normalizeModelId(model), { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 6, tiers: [] }]));
  const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const install = (cap, send) => {
    const stop = spendingStop({ cap, prices, send });
    globalThis.fetch = stop.fetch;
    return stop;
  };
  const ask = () => dispatchWithFallback(policies.smsVerifier, { laneId: 'sms_verifier', system: 'Check.', text: 'Draft.', jsonMode: false, maxTokens: 4096, cacheTtl: 'none' });

  test('a backup provider\'s call counts, and is refused when its worst case could pass the cap', async () => {
    const roomy = jest.fn(async () => answer(500, { error: { message: 'down' } }));
    const both = install(15, roomy);
    await ask();
    expect(roomy).toHaveBeenCalledTimes(2); // the first provider, then the backup: neither said what it cost, so both keep their worst case
    expect(both.calls).toBe(2);

    const tight = jest.fn(async () => answer(500, { error: { message: 'down' } }));
    const cap = both.spent - 0.0001;
    const stop = install(cap, tight);
    expect((await ask()).ok).toBe(false);
    expect(tight).toHaveBeenCalledTimes(1);
    expect(stop).toMatchObject({ stopped: true, calls: 1 });
    expect(stop.spent).toBeLessThanOrEqual(cap);
  });

  const request = (bytes = 300) => ['https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify({ model: MODELS.ROUTES.smsDraftDefault.model, max_tokens: 2000, text: 'x'.repeat(bytes) }) }];

  test('a retry after a dropped connection counts again', async () => {
    const send = jest.fn(async () => { throw new Error('socket hang up'); });
    const stop = spendingStop({ cap: 15, prices, send });
    await expect(stop.fetch(...request())).rejects.toThrow('socket hang up');
    const once = stop.spent;
    await expect(stop.fetch(...request())).rejects.toThrow('socket hang up');
    expect(stop.spent).toBeCloseTo(once * 2);
  });

  test('an answered call is charged what it cost, a cache write included', async () => {
    const stop = spendingStop({ cap: 15, prices, send: async () => answer(200, { usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 10000 } }) });
    await stop.fetch(...request());
    expect(stop.spent).toBeCloseTo(0.003 + 0.0015 + 0.06);
  });

  test('a long prompt is charged at its dearer tier, and an hour in the cache at twice plain input', async () => {
    const tiers = [{ minPromptTokens: 200000, input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 }];
    const tiered = new Map(MODEL_IDS.map((model) => [normalizeModelId(model), { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, tiers }]));
    const spentOn = async (usage) => {
      const stop = spendingStop({ cap: 15, prices: tiered, send: async () => answer(200, { usage }) });
      await stop.fetch(...request());
      return stop.spent;
    };
    expect(await spentOn({ input_tokens: 200000, output_tokens: 1000 })).toBeCloseTo(1.2 + 0.03);
    expect(await spentOn({ input_tokens: 199999, output_tokens: 1000 })).toBeCloseTo(0.6 + 0.015);
    expect(await spentOn({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 10000 })).toBeCloseTo(0.06);
  });

  test('calls in flight together are all counted before they go out', async () => {
    const send = jest.fn(async () => answer(200, { usage: { input_tokens: 1, output_tokens: 1 } }));
    const stop = spendingStop({ cap: 0.1, prices, send }); // one call may bill about 4.4 cents
    const settled = await Promise.allSettled([1, 2, 3, 4].map(() => stop.fetch(...request())));
    expect(send).toHaveBeenCalledTimes(2);
    expect(settled.filter((one) => one.status === 'rejected')).toHaveLength(2);
    await expect(stop.fetch(...request())).rejects.toThrow('spending cap reached'); // it stays stopped
  });

  test('a model with no price, a request with no output limit and any other host are refused', async () => {
    const send = jest.fn();
    const stop = spendingStop({ cap: 15, prices, send });
    await expect(stop.fetch('https://api.openai.com/v1/responses', { body: '{"model":"no-such-model","max_output_tokens":10}' })).rejects.toThrow(/no price on file/);
    await expect(stop.fetch('https://api.openai.com/v1/responses', { body: JSON.stringify({ model: MODEL_IDS[0] }) })).rejects.toThrow(/no output limit/);
    await expect(stop.fetch('https://api.twilio.com/messages', { body: '{}' })).rejects.toThrow(/only the two AI providers/);
    expect(send).not.toHaveBeenCalled();
  });

  test('the real drafter runs under it: its calls are counted, and a text cut short is not a result', async () => {
    asked(0, 'Do you treat palms?');
    const send = jest.fn(async () => answer(500, { error: { message: 'down' } }));
    const roomy = await exam(['--execute'], { generate: undefined, send });
    expect(roomy.total.model_calls).toBe(2);
    expect(roomy.rows[0].after.result).toBe('failed its checks');
    const cut = await exam(['--execute', '--cap=0.01'], { generate: undefined, send });
    expect(cut.total).toEqual({ spent_at_most_usd: 0, model_calls: 0, stopped_at_the_cap: true });
    expect(cut.rows[0].after).toMatchObject({ result: 'not run', why: 'spending cap reached' });
    expect(globalThis.fetch).toBe(realFetch);
    expect(mockWrites).toEqual([]);
  });
});

test('a dry run calls no model and prints the count and the worst case', async () => {
  asked(0, 'Do you treat palms?');
  const { total, lines, summary, generate, personCheck, send } = await exam([]);
  expect(total).toBeNull();
  expect(lines).toHaveLength(1);
  expect(summary).toMatchObject({ texts: 1, to_draft: 1, kinds: { question: 1 } });
  expect(summary.worst_case_usd).toBeGreaterThan(0.1);
  for (const call of [generate, personCheck, send]) expect(call).not.toHaveBeenCalled();
});

test.each([['--texts=121', /1 to 120/], ['--cap=15.01', /up to 15/], ['--cap=0', /up to 15/], ['--cap=abc', /up to 15/], [`--out=${path.join(__dirname, 'rows.jsonl')}`, /outside the repository/]])('%s is refused', async (flag, message) => {
  await expect(exam([flag])).rejects.toThrow(message);
});

test('it takes at most 120 texts, and the worst case never reads above the cap', async () => {
  for (let i = 0; i < 130; i += 1) asked(i * 300, 'Do you treat palms?');
  const { summary } = await exam([]);
  expect(summary).toMatchObject({ texts: 120, not_taken: 10 });
  expect(summary.most_it_can_spend_usd).toBeLessThanOrEqual(15);
});

test('the pick is the same whatever order the rows come in, and takes each kind in turn', () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ id: `id-${i}`, kind: i < 50 ? 'question' : 'billing' }));
  const ids = (list) => pickSpread(list, 12).map((item) => item.id);
  expect(ids([...items].reverse())).toEqual(ids(items));
  expect(pickSpread(items, 12).filter((item) => item.kind === 'billing')).toHaveLength(6);
  expect(ids(items)).not.toEqual(items.slice(0, 12).map((item) => item.id));
});

test('each kind of text is named', async () => {
  const kinds = { 'Can we move it to Friday at 2?': 'scheduling', 'Is the tech on the way?': 'arrival', 'How much for lawn care?': 'price', 'Did my payment go through?': 'billing',
    'Do I need to put the dog inside first?': 'question', 'Thanks!': 'no_reply', 'I want to cancel my service': 'sensitive' };
  Object.keys(kinds).forEach((body, i) => asked(i * 4 * 86400, body)); // days apart: a complaint holds the texts after it
  const { rows, generate } = await exam(['--execute']);
  expect(Object.fromEntries(rows.map((row) => [row.customer, row.kind]))).toEqual(kinds);
  expect(rows.find((row) => row.kind === 'arrival').flags).toContain('no_live_position');
  expect(generate).toHaveBeenCalledTimes(5);
});

describe('what the new draft is written from', () => {
  test('texts sent close together are one turn, and nothing that came later reaches the draft', async () => {
    asked(0, 'My kitchen');
    asked(40, 'has ants again, what do I do?');
    staffText(400, 'We can come Tuesday at 9.');
    text(500, 'Tuesday is great');
    const { rows, summary, generate, personCheck } = await exam(['--execute']);
    expect(summary.left_out).toEqual({ joined_to_a_later_text: 1 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ texts_joined: 2, customer: 'My kitchen has ants again, what do I do?', staff_reply: 'We can come Tuesday at 9.' });
    expect(rows[0].flags).toContain('before_answered_last_text_only');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([generate.mock.calls, personCheck.mock.calls])).not.toMatch(/Tuesday/);
    expect(generate.mock.calls[0][0]).toMatchObject({ inboundMessage: 'My kitchen has ants again, what do I do?', bankAt: at(60) });
    expect(generate.mock.calls[0][0].factsBlock).toBe(FACTS.replace('ACCOUNT FLAGS:', 'QUOTES ON FILE: none\nACCOUNT FLAGS:'));
    expect(quotes.loadQuotesAndEmails.mock.calls[0][0].now).toEqual(at(40));
  });

  test('a stored draft whose facts could hold later news is left out', async () => {
    practiceDraft(text(0, 'Do you treat palms?'), { created_at: at(600) });
    practiceDraft(text(5000, 'Do you treat figs?'), { created_at: at(5200) });
    staffText(5150, 'Yes we do.');
    asked(9000, 'Do you treat oaks?');
    staffText(9060, 'Yes.');
    expect((await exam([])).summary).toMatchObject({ texts: 0, left_out: { facts_may_hold_later_news: 2, answered_within_90_seconds: 1 } });
  });

  test('a later complaint does not hold an earlier text, and an earlier one does', async () => {
    asked(0, 'Do you treat palms?');
    asked(3600, 'I want to cancel my service');
    asked(7200, 'Do you treat figs?');
    const { rows } = await exam(['--execute']);
    const after = Object.fromEntries(rows.map((row) => [row.customer, row.after]));
    expect(after['Do you treat palms?']).toMatchObject({ result: 'reply', reply: 'The new reply.' });
    expect(after['Do you treat figs?']).toMatchObject({ result: 'left to a person', why: 'an_earlier_text' });
  });

  test('their own reply among the drafter\'s examples stops the draft', async () => {
    asked(0, 'Do you treat palms?');
    const drafter = require('../services/sms-shadow-drafter');
    const examples = jest.spyOn(drafter, 'fetchVoiceExemplars').mockImplementation(async ({ excludeCustomerIds }) => (excludeCustomerIds.length ? [] : [{ reply_text: 'Yes we do.' }]));
    const { rows, generate } = await exam(['--execute']);
    examples.mockRestore();
    expect(rows[0].after).toMatchObject({ result: 'not run' });
    expect(generate).not.toHaveBeenCalled();
  });
});

test('before is the card staff had, and the practice draft when there was none', async () => {
  const carded = asked(0, 'Do you treat palms?');
  asked(5000, 'Do you treat figs?');
  mockRows.agent_decisions = [{ sms_log_id: carded.id, suggested_message: 'The card.', input_snapshot: '{}' }];
  const { rows } = await exam(['--execute']);
  const before = Object.fromEntries(rows.map((row) => [row.customer, row.before]));
  expect(before['Do you treat palms?']).toEqual({ from: 'suggested_reply', reply: 'The card.' });
  expect(before['Do you treat figs?']).toEqual({ from: 'practice_draft', reply: 'The old reply.', passed_its_checks: true });
});

test('the file holds masked rows, is new, and nothing is written to the database', async () => {
  const row = text(0, `Marigold at 12 Sample Trce, gate code 4821, call ${PHONE} or testa@example.com, do you treat palms?`);
  practiceDraft(row, { draft_response: 'See portal.wavespestcontrol.com/l/AbCdEfGhJk' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-exam-'));
  const file = path.join(dir, 'rows.jsonl');
  const { lines } = await exam(['--execute', `--out=${file}`]);
  const written = fs.readFileSync(file, 'utf8');
  expect(JSON.parse(written).after.reply).toBe('The new reply.');
  expect(written).not.toMatch(/Marigold|Sample|4821|example\.com|AbCdEfGhJk/);
  expect(written).not.toContain(PHONE.slice(-7));
  expect(JSON.stringify(lines)).not.toMatch(/palms/);
  await expect(exam(['--execute', `--out=${file}`])).rejects.toThrow(/EEXIST/);
  fs.rmSync(dir, { recursive: true, force: true });
  expect(mockWrites).toEqual([]);
});

test('it does not spend in a checkout without the quotes and emails facts', async () => {
  asked(0, 'Do you treat palms?');
  await expect(exam(['--execute'], { quotes: null })).rejects.toThrow(/Merge it first/);
});
