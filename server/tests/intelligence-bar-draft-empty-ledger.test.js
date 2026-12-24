/**
 * draft_sms_reply (comms-tools.js) and draft_email_reply (email-tools.js) —
 * Codex r10-class gap on #4884: neither drafting call had an emptiness
 * check. An empty/refusal answer (a thinking-only or refused reply has no
 * .text) rendered as a blank draft a human silently never sends — the
 * ledger row still recorded a success with nothing usable produced, the
 * same gap this ledger exists to catch on every other draft lane
 * (estimate-assistant.js's answerWithAnthropic, etc). Fixed: both now flag
 * an empty draft with ledgerCallRejected(msg, 'invalid_output').
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.ANTHROPIC_API_KEY = 'test-key';

// Real Knex SQL compilation with an in-memory transport: never opens a DB
// socket (same pattern as intelligence-bar-operational-reads.test.js).
jest.mock('../models/db', () => {
  const db = require('knex')({ client: 'pg' });
  db.__rows = () => [];
  db.client.acquireConnection = async () => ({});
  db.client.releaseConnection = async () => {};
  db.client._query = async (_, query) => {
    query.response = { command: 'SELECT', rows: db.__rows(query) };
    return query;
  };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mockCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockCreate } })));

// Keep the real ledgerCall (GATE_LLM_CALL_LEDGER is unset in tests, so it's
// already a real no-DB no-op) but spy on ledgerCallRejected.
jest.mock('../services/llm-dispatch-metrics', () => {
  const actual = jest.requireActual('../services/llm-dispatch-metrics');
  return { ...actual, ledgerCallRejected: jest.fn() };
});

const db = require('../models/db');
const { NOT_A_DRAFT_SQL } = require('../services/email/label-sql');
const { ledgerCallRejected } = require('../services/llm-dispatch-metrics');

beforeEach(() => {
  jest.clearAllMocks();
  db.__rows = () => [];
});

describe('draft_email_reply (email-tools.js)', () => {
  const { draftEmailReply } = require('../services/intelligence-bar/email-tools');
  const EMAIL = { id: 'email-1', gmail_thread_id: 'thread-1', from_address: 'sender@example.invalid', from_name: 'Sender', subject: 'Hi', customer_id: null };

  function wire() {
    db.__rows = (q) => {
      if (q.sql.includes('from "emails"')) return [EMAIL];
      return [];
    };
  }

  test('a draft already written is checked and handed over without asking the AI', async () => {
    wire();
    const result = await draftEmailReply('email-1', null, null, undefined, [], 'It is $39 a month.');
    expect(result).toMatchObject({ reply_draft: 'It is $39 a month.', check: ['$39'] });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('an empty vision/text answer flags the ledger row and still returns a blank draft (never crashes)', async () => {
    wire();
    mockCreate.mockResolvedValue({ content: [] }); // no text block — e.g. a refusal
    const result = await draftEmailReply('email-1', null, null, null, []);
    expect(result.draft).toBe(true);
    expect(result.reply_draft).toBe('');
    expect(ledgerCallRejected).toHaveBeenCalledWith(expect.anything(), 'invalid_output');
  });

  test.each([
    ['the conversation', [null, 'thread-1', null]],
    ['its own id', ['email-1', null, null]],
    ['the name of the sender', [null, null, 'Sender']],
  ])('the AI never answers or reads a Gmail draft nobody sent, looked up by %s', async (_, lookup) => {
    const reads = [];
    db.__rows = (q) => {
      if (!q.sql.includes('from "emails"')) return [];
      reads.push(q.sql);
      return [{ ...EMAIL, body_text: 'Is Tuesday open?', unsent: false }, { ...EMAIL, id: 'email-2', body_text: 'Words nobody sent', unsent: true }];
    };
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'Thanks.' }] });
    await draftEmailReply(...lookup, null, []);
    const [found, conversation] = reads;
    expect(conversation).toContain('"gmail_thread_id" = ');
    [found, conversation].forEach((sql) => expect(sql).toContain(NOT_A_DRAFT_SQL));
    const prompt = mockCreate.mock.calls[0][0].messages[0].content;
    expect(prompt).toContain('Is Tuesday open?');
    expect(prompt).not.toContain('Words nobody sent');
  });

  test('an unsent draft that belongs to another customer still stops a read for one customer', async () => {
    const stored = [{ ...EMAIL, unsent: false }, { ...EMAIL, id: 'email-2', unsent: true }];
    db.__rows = (q) => {
      if (q.sql.includes('scope_email')) return [{ id: 'email-1', customer_id: 'customer-1' }, { id: 'email-2', customer_id: 'customer-2' }].filter((row) => q.bindings.includes(row.id));
      if (!q.sql.includes('from "emails"')) return [];
      return q.sql.includes(`where ${NOT_A_DRAFT_SQL}`) ? stored.slice(0, 1) : stored;
    };
    const result = await draftEmailReply('email-1', null, null, null, ['customer-1']);
    expect(result.code).toBe('target_clarification_required');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('the AI reads an HTML-only email almost whole, with its subject, beside the company facts', async () => {
    db.__rows = (q) => (q.sql.includes('from "emails"') ? [{ ...EMAIL, subject: 'Lawn quote', body_html: `<p>${'We have weeds. '.repeat(200)}</p><p>Can you treat the back yard?</p>` }] : []);
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'Thanks.' }] });
    await draftEmailReply('email-1', null, null, 'Be brief', []);
    const { system, messages: [{ content }] } = mockCreate.mock.calls[0][0];
    expect(content).toContain('SUBJECT: Lawn quote');
    expect(content).toContain('Can you treat the back yard?');
    expect(content).toContain('STAFF INSTRUCTIONS: Be brief');
    expect(system).toContain('Never invent a price');
    expect(system).toMatch(/COMPANY FACTS/i);
  });

  test.each([
    ['text', { body_text: 'Can you help with this?\n\n---------- Forwarded message ---------\nFrom: Sam\nWe have ants in the attic.' }],
    ['HTML', { body_html: '<div>Can you help with this?</div><div class="gmail_quote">---------- Forwarded message ---------<br>From: Sam<br><blockquote>We have ants in the attic.</blockquote></div>' }],
  ])('a request forwarded in the email reaches the AI (%s)', async (_, body) => {
    db.__rows = (q) => (q.sql.includes('from "emails"') ? [{ ...EMAIL, body_text: null, ...body }] : []);
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'Thanks.' }] });
    await draftEmailReply('email-1', null, null, null, []);
    expect(mockCreate.mock.calls[0][0].messages[0].content).toMatch(/Can you help with this\?[\s\S]*We have ants in the attic\./);
  });

  test('prices, days and times nobody mentioned are listed for the writer to check', async () => {
    db.__rows = (q) => (q.sql.includes('from "emails"') ? [{ ...EMAIL, body_text: 'You quoted $45.00. Is December 29th at 10:00 AM fine, or Tuesday?' }] : []);
    const answer = async (text) => {
      mockCreate.mockResolvedValue({ content: [{ type: 'text', text }] });
      return (await draftEmailReply('email-1', null, null, null, [])).check;
    };
    expect(await answer('Yes, $45.00 stands. See you Tuesday, Dec 29 at 10 am.')).toEqual([]);
    expect(await answer('It is $39 a month. See you Friday, Jan 2 at 9am.')).toEqual(['$39', 'Jan 2', '9am']);
    expect(await answer('See you on 12/29 at 10:00.')).toEqual([]);
    expect(await answer('See you on 12/29/2027.')).toEqual(['12/29/2027']);
    expect(await answer('See you on 1/2/2027 at 14:30, or 9pm. We answer 24/7.')).toEqual(['1/2/2027', '14:30', '9pm']);
    db.__rows = (q) => (q.sql.includes('from "emails"') ? [{ ...EMAIL, body_text: 'You quoted $45.00. Is 12/29/2026 fine?' }] : []);
    expect(await answer('See you Dec 29, or December 29th, 2026, or 12/29/26, or 2026-12-29.')).toEqual([]);
    expect(await answer('It is $12.')).toEqual(['$12']);
    expect(await answer('See you 12/29/2027, or Dec 29, 2025, or 2028-12-29.')).toEqual(['12/29/2027', 'Dec 29, 2025', '2028-12-29']);
    expect(await answer('That is $45, as quoted.')).toEqual([]);
    expect(await answer('That is $4500, or $4,500.50.')).toEqual(['$4500', '$4,500.50']);
  });

  test('a usable answer is not flagged', async () => {
    wire();
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'Thanks for reaching out — we will follow up shortly.' }] });
    const result = await draftEmailReply('email-1', null, null, null, []);
    expect(result.reply_draft).toBe('Thanks for reaching out — we will follow up shortly.');
    expect(ledgerCallRejected).not.toHaveBeenCalled();
  });
});

describe('draft_sms_reply (comms-tools.js)', () => {
  const { executeCommsTool } = require('../services/intelligence-bar/comms-tools');
  const CUSTOMER = { id: 'cust-1', first_name: 'Sam', last_name: 'Customer', phone: '+19415550100', waveguard_tier: 'Bronze' };
  const INBOUND = { message_body: 'Can you come earlier?', created_at: new Date().toISOString() };

  function wire() {
    db.__rows = (q) => {
      if (q.sql.includes('from "customers"')) return [CUSTOMER];
      if (q.sql.includes('from "sms_log"')) return [INBOUND];
      return [];
    };
  }

  test('an empty/whitespace-only answer flags the ledger row and still returns a blank draft (never crashes)', async () => {
    wire();
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: '   ' }] });
    const result = await executeCommsTool('draft_sms_reply', { customer_id: 'cust-1' });
    expect(result.draft).toBe(true);
    expect(result.reply_draft).toBe('');
    expect(ledgerCallRejected).toHaveBeenCalledWith(expect.anything(), 'invalid_output');
  });

  test('a usable answer is not flagged', async () => {
    wire();
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'Sure, we can move you up — call the office to confirm.' }] });
    const result = await executeCommsTool('draft_sms_reply', { customer_id: 'cust-1' });
    expect(result.reply_draft).toBe('Sure, we can move you up — call the office to confirm.');
    expect(ledgerCallRejected).not.toHaveBeenCalled();
  });
});
