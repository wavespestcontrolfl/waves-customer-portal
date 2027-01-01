// Real migrated PostgreSQL, synthetic records, rolled back after every test: the two scripts that review
// past lead drafts, compare models on real texts and write past suggested replies again. No model is called: the test passes its own `call`.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../models/db', () => { const db = () => ({}); db.raw = () => ({}); return db; });
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const MODELS = require('../config/models');
const { normalizeModelId } = require('../services/llm-cost');
const review = require('../../ops/agents/lead-draft-review');
const modelTest = require('../../ops/agents/sms-draft-model-test');
const retest = require('../../ops/agents/sms-suggestion-retest');
const { testPhone } = require('./helpers/test-phone');

jest.setTimeout(60000);

postgres('text draft scripts, on real tables', () => {
  const NOW = new Date('2031-03-05T12:00:00Z');
  const at = (minutes) => new Date(Date.parse('2031-03-04T12:00:00Z') + minutes * 60000);
  let database;
  let trx;
  let dir;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-draft-ops-'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    await trx.rollback();
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });
  afterAll(async () => { await database.destroy(); });

  const readCases = () => fs.readFileSync(path.join(dir, 'cases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  describe('lead-draft-review', () => {
    async function text(fields) {
      const id = randomUUID();
      await trx('sms_log').insert({ id, message_type: 'manual', status: fields.direction === 'inbound' ? 'received' : 'delivered', ...fields });
      return id;
    }
    async function draftFor(phone, minutes, fields) {
      const smsLogId = await text({ direction: 'inbound', from_phone: phone, to_phone: '+19415550000', message_body: 'Marigold here, what is this powder?', created_at: at(minutes) });
      const id = randomUUID();
      await trx('agent_decisions').insert({
        id, workflow: 'sms_rich_lead_draft', agent_name: 'test', decision_version: 'v1', sms_log_id: smsLogId, prompt_version: 'sms_rich_lead_v1',
        idempotency_key: id, created_at: at(minutes + 2), ...fields,
      });
      return id;
    }
    const reply = (phone, minutes, body, metadata = {}, line = '+19415550000') => text({ direction: 'outbound', from_phone: line, to_phone: phone, message_body: body, created_at: at(minutes), metadata: JSON.stringify(metadata) });

    test('each draft is counted once by what happened to it, and paired with the staff text that answered it', async () => {
      const edited = await draftFor('+19415550101', 0, { status: 'corrected', suggested_message: 'What is the best number to reach you? Are you already a Waves customer?' });
      await reply('+19415550101', 5, 'Unlinked staff text');
      await reply('+19415550101', 9, 'Hi Marigold, does Tuesday work?', { agent_decision_id: edited });
      const own = await draftFor('(941) 555-0102', 0, { status: 'ignored', suggested_message: 'Can you send a photo?' });
      await reply('+19415550102', 10, 'Sent from another Waves number.', {}, '+19415559999');
      await text({ direction: 'inbound', from_phone: '+19415550102', to_phone: '+19415559999', message_body: 'Other thread', created_at: at(20) });
      await reply('+19415550102', 30, 'We can come look tomorrow at 9.');
      const late = await draftFor('+19415550103', 0, { status: 'expired', suggested_message: 'Thanks for reaching out.' });
      await text({ direction: 'inbound', from_phone: '+19415550103', to_phone: '+19415550000', message_body: 'Hello?', created_at: at(20) });
      await reply('+19415550103', 40, 'This answers the second text.');
      const held = await draftFor('+19415550104', 0, { status: 'withheld', safety_flags: JSON.stringify(['contains_url']) });

      const summary = await review.run({ dbi: trx, argv: ['--days=30', `--out=${dir}`], now: NOW, log: () => {} });
      expect(summary).toMatchObject({
        attempts: 4,
        drafts_written: 3,
        outcomes: { edited_then_sent: 1, staff_wrote_their_own: 1, no_staff_reply: 1, held_back: 1 },
        held_back_for: { contains_url: 1 },
        wording: { asks_for_phone: 1, asks_if_customer: 1, asks_for_photo: 1 },
      });
      const cases = Object.fromEntries(readCases().map((c) => [c.draft_id, c]));
      expect(cases[edited].staff_reply).toMatch(/does Tuesday work/);
      expect(cases[own].staff_reply).toMatch(/tomorrow at 9/);
      expect(cases[late].staff_reply).toBeNull();
      expect(cases[held].draft).toBeNull();
    });

    test('the printed report holds no message text', async () => {
      await draftFor('+19415550105', 0, { status: 'accepted', suggested_message: 'A technician can take a look.' });
      const lines = [];
      await review.run({ dbi: trx, argv: [], now: NOW, log: (l) => lines.push(l) });
      expect(lines.join('\n')).toMatch(/sent_as_is/);
      expect(lines.join('\n')).not.toMatch(/technician|powder/);
    });
  });

  describe('sms-suggestion-retest', () => {
    const phone = testPhone();
    const email = 'testa.exam@example.com';
    let customer;
    const inbound = async (seconds, body, draft = {}) => {
      const [row] = await trx('sms_log').insert({ customer_id: customer.id, direction: 'inbound', from_phone: phone, to_phone: '+19415550000', message_body: body, status: 'received', metadata: JSON.stringify({ media: [] }), created_at: new Date(at(0).getTime() + seconds * 1000) }).returning('*');
      await trx('message_drafts').insert({
        sms_log_id: row.id, customer_id: customer.id, inbound_message: body, draft_response: 'The old reply.', drafter: 'house_voice', status: 'shadow', facts_block: 'CUSTOMER: active\nACCOUNT FLAGS:\n- none',
        intent: 'general', intended_actions: JSON.stringify({ verify: { converged: true } }), created_at: new Date(row.created_at.getTime() + 20000), ...draft,
      });
      return row;
    };
    // Stands in for sms-quotes-emails-facts.js: it lists what the tables it is given hold.
    const quotes = {
      loadQuotesAndEmails: async ({ customer: { id }, db }) => ({
        quotes: (await db('estimates').where({ customer_id: id })).map((q) => q.notes),
        emails: (await db('emails').where({ customer_id: id })).map((m) => m.subject),
        sent: (await db('email_messages').where({ recipient_id: id })).map((m) => `${m.subject_snapshot} ${m.status} ${m.opened_at ? 'opened' : 'unopened'}`),
      }),
      quotesEmailsSection: (found) => `SEEN ${JSON.stringify(found)}\n`,
    };
    const go = async (...argv) => {
      const lines = [];
      const generate = jest.fn(async () => ({ parsed: { reply: 'The new reply.' }, passes: 1, converged: true }));
      await retest.run({ dbi: trx, argv: [`--until=${NOW.toISOString()}`, ...argv], generate, personCheck: async () => 'no', quotes, log: (line) => lines.push(JSON.parse(line.slice('RETEST '.length))) });
      return { lines, generate };
    };
    beforeEach(async () => {
      process.env.GATE_SMS_REAL_ANSWERS = 'true';
      [customer] = await trx('customers').insert({ first_name: 'Testa', last_name: 'Exam', phone, email }).returning('*');
      await trx('llm_model_prices').del();
      const { ROUTES, TEXT_POLICIES: p } = MODELS;
      const models = [ROUTES.smsDraftDefault, ROUTES.smsDraftSaveSale, ...[p.smsVerifier, p.reviewPraiseClassifier, p.highStakes, p.fastStructured].flatMap((policy) => [policy.primary, policy.fallback])].map((route) => route.model);
      for (const model of new Set(models)) {
        await trx('llm_model_prices').insert({ model_key: normalizeModelId(model), provider: MODELS.MODEL_CATALOG[model].provider, source: 'test', source_model_id: model, input_per_mtok: 3, output_per_mtok: 15, fetched_at: NOW });
      }
    });
    afterEach(() => { delete process.env.GATE_SMS_REAL_ANSWERS; });

    test('a dry run counts one line per turn and calls nothing', async () => {
      await inbound(0, 'My kitchen');
      const last = await inbound(40, 'has ants, what do I do?');
      await trx('message_drafts').insert({ sms_log_id: last.id, customer_id: customer.id, inbound_message: 'again', draft_response: 'x', drafter: 'house_voice', status: 'shadow', facts_block: 'CUSTOMER: later', created_at: at(3) });
      await inbound(900, 'Too late', { facts_block: '' });
      await inbound(-40 * 86400, 'Too old');
      const { lines, generate } = await go();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ texts: 1, to_draft: 1, left_out: { joined_to_a_later_text: 1 } });
      expect(generate).not.toHaveBeenCalled();
    });

    test('quotes and emails are read as they stood when the text arrived', async () => {
      await inbound(0, 'Did you send my quote?');
      const quote = (notes, fields) => trx('estimates').insert({ customer_id: customer.id, token: randomUUID(), status: 'draft', notes, created_at: at(-60), updated_at: at(-50), ...fields });
      await quote('as it was');
      await quote('made later', { created_at: at(5), updated_at: at(5) });
      await quote('sent later', { status: 'sent', sent_at: at(9) });
      await quote('edited later', { updated_at: at(9) });
      const mail = (subject, when) => trx('emails').insert({ gmail_id: randomUUID(), gmail_thread_id: randomUUID(), customer_id: customer.id, from_address: email, subject, received_at: when, label_ids: '[]' });
      await mail('earlier mail', at(-30));
      await mail('later mail', at(30));
      const system = (subject, fields) => trx('email_messages').insert({ template_key: 'test', recipient_type: 'customer', recipient_id: customer.id, recipient_email_snapshot: email, subject_snapshot: subject, ...fields });
      await system('opened later', { status: 'opened', created_at: at(-30), sent_at: at(-30), opened_at: at(30) });
      await system('went out later', { status: 'sent', created_at: at(-30), sent_at: at(30) });
      const { lines, generate } = await go('--execute');
      const { factsBlock } = generate.mock.calls[0][0];
      expect(JSON.parse(factsBlock.match(/^SEEN (.*)$/m)[1])).toEqual({ quotes: ['as it was'], emails: ['earlier mail'], sent: ['opened later sent unopened'] });
      expect(lines[1]).toMatchObject({ kind: 'price', before: { reply: 'The old reply.' }, after: { result: 'reply', reply: 'The new reply.' } });
      expect(lines[1].flags).toContain('quote_left_out');
    });
  });

  describe('sms-draft-model-test', () => {
    const [first, second] = ['gpt-6.2-sol', 'gpt-6-astra'];
    const usage = { input_tokens: 1000, output_tokens: 100 };

    async function seed(count, inbound = 'Do you treat for ants?') {
      await trx('sms_sealed_eval_items').update({ active: false });
      for (let i = 0; i < count; i += 1) {
        const [source] = await trx('message_drafts').insert({ inbound_message: inbound, draft_response: 'x', drafter: 'house_voice', status: 'shadow' }).returning('id');
        await trx('sms_sealed_eval_items').insert({ source_draft_id: source.id, inbound_message: inbound, facts_block: 'CUSTOMER: active', human_reply_text: 'Yes we do.', inbound_at: at(i) });
      }
      await trx('llm_model_prices').del();
      for (const model of new Set([first, second, MODELS.OPENAI_BALANCED])) {
        await trx('llm_model_prices').insert({ model_key: normalizeModelId(model), provider: 'openai', source: 'test', source_model_id: model, input_per_mtok: 100, output_per_mtok: 1000, fetched_at: NOW });
      }
    }
    // Drafts name their model; the grader likes the second model's drafts, whatever letter they carry.
    const fakeCall = () => jest.fn(async (route, payload) => {
      if (!payload.jsonSchema) return { ok: true, usage, model: route.model, text: JSON.stringify({ draft: `Yes, we treat ants. ${route.model === second ? 'Second' : 'First'}`, extractedServices: [] }) };
      const json = Object.fromEntries(payload.jsonSchema.required.map((l) => {
        const good = payload.text.split(`<<<DRAFT ${l}\n`)[1].split('\nDRAFT')[0].includes('Second');
        return [l, { score: good ? 9 : 4, invented_fact: !good, note: 'n' }];
      }));
      return { ok: true, usage, json };
    });
    const go = (call, ...argv) => modelTest.run({ dbi: trx, argv: [`--models=${first},${second}`, ...argv], call, log: () => {} });

    test('calls no model without --run', async () => {
      await seed(2);
      const call = fakeCall();
      expect(await go(call)).toMatchObject({ texts: 2 });
      expect(call).not.toHaveBeenCalled();
    });

    test('scores land on the model that wrote the draft, whichever letter it had', async () => {
      await seed(4);
      const call = fakeCall();
      const report = await go(call, '--cap=20', '--run', `--out=${dir}`);
      const by = Object.fromEntries(report.results.map((r) => [r.model, r]));
      expect(by[second]).toMatchObject({ avg_score: 9, best_alone: 4, invented_fact: 0, graded: 4 });
      expect(by[first]).toMatchObject({ avg_score: 4, best_alone: 0, invented_fact: 4 });
      const letters = call.mock.calls.filter(([, p]) => p.jsonSchema).map(([, p]) => p.text.split('<<<DRAFT A\n')[1].split('\nDRAFT')[0].includes('Second'));
      expect(new Set(letters)).toEqual(new Set([true, false]));
      expect(call.mock.calls.every(([, p]) => !/gpt-6/.test(p.text))).toBe(true);
      expect(readCases()).toHaveLength(4);
    });

    test('stops before a call whose worst case would pass the spending cap, even when every call so far was cheap', async () => {
      await seed(1);
      const call = fakeCall(); // $0.20 a call; the grading call may bill over $4
      const report = await go(call, '--cap=4.5', '--run');
      expect(call).toHaveBeenCalledTimes(2);
      expect(report).toMatchObject({ stopped: true, texts: 0 });
      expect(report.spent).toBeCloseTo(0.4);
    });

    test('a call that never reports its cost counts at its worst case', async () => {
      await seed(1);
      const report = await go(jest.fn(async () => ({ ok: false, reason: 'timeout' })), '--cap=5', '--run');
      expect(report.spent).toBeGreaterThan(2);
      expect(report.spent).toBeLessThanOrEqual(5);
    });

    test('a price missing from the table comes from the public list, and with none in either it does not start', async () => {
      await seed(1);
      await trx('llm_model_prices').where({ model_key: normalizeModelId(second) }).del();
      const listing = (ids) => async () => ({ ok: true, json: async () => ({ data: ids.map((id) => ({ id: `openai/${id}`, pricing: { prompt: '0.0001', completion: '0.001' } })) }) });
      const start = (ids, call) => modelTest.run({ dbi: trx, argv: [`--models=${first},${second}`, '--run', '--cap=20'], call, fetchImpl: listing(ids), log: () => {} });
      const refused = fakeCall();
      await expect(start([first, MODELS.OPENAI_BALANCED], refused)).rejects.toThrow(/no price on file/);
      expect(refused).not.toHaveBeenCalled();
      // the public list has only the missing model: the stored prices still count
      expect(await start([second], fakeCall())).toMatchObject({ texts: 1, stopped: false });
    });

    test('leaves out a text the drafter would hand to a person', async () => {
      await seed(1, 'I will call my lawyer');
      expect(await go(fakeCall())).toMatchObject({ texts: 0 });
    });
  });
});
