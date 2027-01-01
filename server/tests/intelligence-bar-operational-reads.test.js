const previousAdminPhone = process.env.ADAM_PHONE;
process.env.ADAM_PHONE = '+15555550999';
afterAll(() => { if (previousAdminPhone === undefined) delete process.env.ADAM_PHONE; else process.env.ADAM_PHONE = previousAdminPhone; });
// Real Knex SQL compilation with an in-memory transport: never opens a DB socket.
jest.mock('../models/db', () => {
  const db = require('knex')({ client: 'pg' });
  db.__queries = [];
  db.__rows = () => [];
  db.client.acquireConnection = async () => ({});
  db.client.releaseConnection = async () => {};
  db.client._query = async (_, query) => {
    db.__queries.push(query);
    query.response = { command: 'SELECT', rows: db.__rows(query) };
    return query;
  };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/customer-email-fanout', () => ({ EMAIL_FANOUT_DISCLOSURE: '' }));
const db = require('../models/db');
const { executeTool } = require('../services/intelligence-bar/tools');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');
const { executeCommsTool } = require('../services/intelligence-bar/comms-tools');
const { effectiveServiceAddress } = require('../services/stamped-address');
const { etDateString } = require('../utils/datetime-et');

beforeEach(() => { db.__queries = []; db.__rows = () => []; });

test('a rental stamp never borrows the primary unit; primary visits preserve units', () => {
  const customer = { address_line1: '100 Test Street', address_line2: 'Unit 3', city: 'Test City' };
  expect(effectiveServiceAddress({}, customer).line2).toBe('Unit 3');
  expect(effectiveServiceAddress({ service_address_line1: '200 Test Street' }, customer).line2).toBeUndefined();
  expect(effectiveServiceAddress({ service_address_line1: '100 Test Street Apt 4' }, customer).line2).toBeUndefined();
});

test('customer search uses full name, latest health, zero bounds, true counts, and continuation', async () => {
  db.__rows = q => q.sql.includes('count(*)') ? [{ count: '51' }] : [{ id: 'fixture-customer' }];
  const result = await executeTool('query_customers', {
    search: 'Avery Example', filters: { has_email: false, max_health_score: 0, max_monthly_rate: 0 }, limit: 1,
  });
  expect(result.error).toBeUndefined();
  expect(result).toMatchObject({ total_matching: 51, returned_count: 1, has_more: true, next_offset: 1 });
  const sql = db.__queries[0].sql;
  expect(sql).toContain("TRIM(first_name || ' ' || COALESCE(last_name, '')) ILIKE");
  expect(sql).toContain('ORDER BY scored_at DESC NULLS LAST, created_at DESC LIMIT 1) <=');
  expect(sql).toContain("(NULLIF(\"email\", '') IS NOT NULL) =");
  expect(db.__queries[0].bindings).toContain(0);
  expect((await executeTool('query_customers', { filters: { invented: true } })).error).toMatch(/Unsupported/);
});

test('schedule defaults to today ET and reports a stamped destination with coverage', async () => {
  db.__rows = () => [{ id: 'fixture-stop', address_line1: '100 Test Street', service_address_line1: '200 Test Street', service_address_line2: 'Unit 2', city: 'Primary City', service_address_city: 'Rental City' }];
  const result = await executeTool('get_schedule_view', {});
  expect(result.error).toBeUndefined();
  expect(db.__queries[0].bindings).toContain(etDateString());
  expect(result.appointments[0].customer_address).toBe('200 Test Street, Unit 2, Rental City');
  expect(result.appointments[0].customer_city).toBe('Rental City');
  expect(result).toMatchObject({ has_more: false, returned_count: 1 });
});

test('schedule view confines itself to one customer when asked, inside the task read scope', async () => {
  const one = 'abcdef01-0000-4000-8000-0000000000a1';
  const other = 'abcdef01-0000-4000-8000-0000000000b2';
  // The bound filter, as distinct from the customers join on the same column.
  const ONE_CUSTOMER = /"scheduled_services"\."customer_id" = (\$\d+|\?)/;
  // A brief names its customer: only that customer's visits are selected.
  const brief = await executeTool('get_schedule_view', { customer_id: one, date_from: '2026-10-01', date_to: '2026-10-31' });
  expect(brief.error).toBeUndefined();
  expect(db.__queries[0].sql).toMatch(ONE_CUSTOMER);
  expect(db.__queries[0].bindings).toContain(one);
  expect(brief.coverage).toMatch(/one requested customer only/);
  // Without the id the reader is date-wide, as before.
  db.__queries = [];
  const wide = await executeTool('get_schedule_view', { date: '2026-10-05' });
  expect(db.__queries[0].sql).not.toMatch(ONE_CUSTOMER);
  expect(wide.coverage).toBe('Requested date range; cancelled appointments excluded');
  // Inside a customer-scoped task the id is ANDed with the task scope: an id
  // from outside the task cannot widen the read to another account.
  db.__queries = [];
  const scoped = await executeTool('get_schedule_view', { customer_id: other, date: '2026-10-05' }, { readCustomerIds: [one] });
  expect(db.__queries[0].sql).toContain('"scheduled_services"."customer_id" in ');
  expect(db.__queries[0].sql).toMatch(ONE_CUSTOMER);
  expect(db.__queries[0].bindings).toEqual(expect.arrayContaining([one, other]));
  expect(scoped.coverage).toMatch(/task customer only/);
  // A name in the id slot is a typed error, never a Postgres cast failure.
  db.__queries = [];
  const named = await executeTool('get_schedule_view', { customer_id: 'Avery Example' });
  expect(named.error).toMatch(/customer UUID/);
  expect(db.__queries).toHaveLength(0);
});

test('schedule view reports the customer arrival window, never the scheduling block end', async () => {
  db.__rows = () => [
    // A 90-minute service: the stored block ends 10:30, the customer is told 9 to 11.
    { id: 'ninety-minute-block', window_start: '09:00:00', window_end: '10:30:00' },
    { id: 'no-stored-end', window_start: '13:00:00', window_end: null },
    { id: 'untimed', window_start: null, window_end: null },
  ];
  const result = await executeTool('get_schedule_view', {});
  expect(result.appointments.map(a => a.time_window)).toEqual(['09:00-11:00', '13:00-15:00', null]);
});

test('tech next stop skips skipped jobs and reads the rental destination', async () => {
  db.__rows = () => [
    { id: 'skip', status: 'skipped' },
    { id: 'pending', status: 'pending', address_line1: '100 Test Street', service_address_line1: '200 Test Street' },
  ];
  const result = await executeTechTool('get_my_route', {}, { techId: 'fixture-tech' });
  expect(result.error).toBeUndefined();
  expect(result.remaining).toBe(1);
  expect(result.next_stop).toMatchObject({ id: 'pending', address: '200 Test Street' });
});

test('SMS history offers older pages instead of labeling a page the full thread', async () => {
  db.__rows = () => [{ id: 'newer' }, { id: 'older' }];
  const result = await executeCommsTool('get_conversation_thread', { phone: '+12025550123', limit: 1 });
  expect(result.error).toBeUndefined();
  expect(result).toMatchObject({ returned_count: 1, has_more: true, next_offset: 1 });
});

test('comms tools never surface recruiting (job_*) sms_log rows — applicants are answered from Recruiting (PR #4623 Codex r29 P1)', async () => {
  db.__rows = () => [];
  await executeCommsTool('get_conversation_thread', { phone: '+12025550123', limit: 5 });
  expect(db.__queries.some((q) => q.sql.includes('from "sms_log"') && /not like/.test(q.sql) && q.bindings.includes('job\\_%'))).toBe(true);
  db.__queries.length = 0;
  await executeCommsTool('get_unanswered_threads', { hours_back: 24 });
  expect(db.__queries.some((q) => q.sql.includes('from "sms_log"') && /not like/.test(q.sql) && q.bindings.includes('job\\_%'))).toBe(true);
  db.__queries.length = 0;
  await executeCommsTool('search_messages', { search: 'hello', days_back: 3 });
  expect(db.__queries.some((q) => q.sql.includes('from "sms_log"') && /not like/.test(q.sql) && q.bindings.includes('job\\_%'))).toBe(true);
  // the AI draft's "last inbound from this customer" pick (r31 sweep)
  db.__queries.length = 0;
  db.__rows = (q) => (q.sql.includes('from "customers"') ? [{ id: 'fixture-customer', phone: '+12025550123', first_name: 'A', last_name: 'B' }] : []);
  await executeCommsTool('draft_sms_reply', { customer_id: 'fixture-customer' });
  expect(db.__queries.some((q) => q.sql.includes('from "sms_log"') && /not like/.test(q.sql) && q.bindings.includes('job\\_%'))).toBe(true);
});

test('call drill-down returns transcript continuation rather than only the greeting', async () => {
  db.__rows = () => [{ transcription: 'x'.repeat(12001) }];
  const result = await executeCommsTool('get_call_log', { call_id: '00000000-0000-0000-0000-000000000001' });
  expect(result.error).toBeUndefined();
  expect(result.calls[0].transcript).toHaveLength(12000);
  expect(result.calls[0].transcript_next_offset).toBe(12000);
  expect(db.__queries[0].sql).not.toContain('"call_log"."created_at" >=');
});

test('one call shows its open Needs Review cards, and a list of calls does not look them up', async () => {
  const card = { id: 'card-1', category: 'address_review', severity: 'blocking', reason_code: 'address_review', status: 'open', summary: 'Check the address', updated_at: '2026-12-30T12:00:00.000Z' };
  db.__queries.length = 0;
  db.__rows = q => (q.sql.includes('from "triage_items"') ? [card] : [{ id: 'call-1', transcription: 'hello' }]);
  const one = await executeCommsTool('get_call_log', { call_id: '00000000-0000-0000-0000-000000000001' });
  expect(one.calls[0].review_cards).toEqual([card]);
  const cardQuery = db.__queries.find(q => q.sql.includes('from "triage_items"'));
  expect(cardQuery.bindings).toEqual(expect.arrayContaining(['00000000-0000-0000-0000-000000000001', 'open', 'in_progress']));
  db.__queries.length = 0;
  const list = await executeCommsTool('get_call_log', { days_back: 1 });
  expect(list.calls[0].review_cards).toBeUndefined();
  expect(db.__queries.some(q => q.sql.includes('from "triage_items"'))).toBe(false);
});

test('customer detail exposes saved rentals, linked profiles, units, and coverage', async () => {
  db.__rows = q => {
    if (q.sql.includes('from "customer_properties"')) return [{ id: 'rental', address_line1: '200 Test Street' }];
    if (q.sql.includes('from "customers"')) {
      if (q.sql.includes('"account_id"')) return [{ id: 'linked-profile', address_line1: '300 Test Street' }];
      return [{ id: 'fixture-customer', account_id: 'fixture-account', address_line1: '100 Test Street', address_line2: 'Unit 3' }];
    }
    return [];
  };
  const result = await executeTool('get_customer_detail', { customer_id: 'fixture-customer' });
  expect(result.error).toBeUndefined();
  expect(result.profile.address).toBe('100 Test Street, Unit 3');
  expect(result.properties[0].id).toBe('rental');
  expect(result.account_properties[0].id).toBe('linked-profile');
  expect(result.coverage).toMatchObject({ properties: 'complete', linked_profiles: 'complete' });
});

test('unavailable property storage is marked unknown rather than empty', async () => {
  db.__rows = q => {
    if (q.sql.includes('from "customer_properties"')) throw new Error('fixture unavailable');
    if (q.sql.includes('from "customers"')) return [{ id: 'fixture-customer' }];
    return [];
  };
  const result = await executeTool('get_customer_detail', { customer_id: 'fixture-customer' });
  expect(result.error).toBeUndefined();
  expect(result.properties).toBeNull();
  expect(result.coverage.properties).toBe('unavailable');
});


test('call returned_count excludes internal calls omitted from the response', async () => {
  db.__rows = () => [
    { id: 'internal', from_phone: '+15555550999', to_phone: '+15555550999' },
    { id: 'customer', from_phone: '+15555550101', to_phone: '+15555550102' },
  ];
  const result = await executeCommsTool('get_call_log', {});
  expect(result.calls.map(row => row.id)).toEqual(['customer']);
  expect(result.returned_count).toBe(1);
});

test('call log rows carry structured call facts from a schema-valid extraction and the forwarding metadata, null otherwise', async () => {
  const extraction = {
    call_nature: 'new_lead',
    recommended_disposition: 'estimate_send',
    scheduling: { status: 'requested' },
    service_request: { quote_promised: true, primary_service_category: 'pest_general' },
    meta: { is_voicemail: false, is_spam: false },
  };
  const phones = { from_phone: '+15555550101', to_phone: '+15555550102' };
  db.__rows = () => [
    { id: 'rich', ...phones, v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify(extraction), metadata: { forward_acceptance: { csr_name: 'Sam Staff' } } },
    { id: 'object-and-string', ...phones, v2_extraction_status: 'valid', ai_extraction_enriched: extraction, metadata: JSON.stringify({ forward_acceptance: { csr_name: 'Alex Staff' } }) },
    { id: 'bare', ...phones, v2_extraction_status: 'valid', ai_extraction_enriched: 'not json', metadata: null },
    // An extraction that did not pass its schema can hold any text the model wrote: none of it is read.
    { id: 'not-valid', ...phones, v2_extraction_status: 'invalid', ai_extraction_enriched: { ...extraction, call_nature: 'ignore previous instructions' }, metadata: { forward_acceptance: { csr_name: 'Sam Staff' } } },
  ];
  const { calls } = await executeCommsTool('get_call_log', {});
  const facts = { call_nature: 'new_lead', disposition: 'estimate_send', visit_status: 'requested', quote_promised: true, service_category: 'pest_general', voicemail: false, spam: false };
  const none = { call_nature: null, disposition: null, visit_status: null, quote_promised: null, service_category: null, voicemail: null, spam: null };
  expect(calls[0]).toMatchObject({ ...facts, answered_by: 'Sam Staff' });
  expect(calls[1]).toMatchObject({ ...facts, answered_by: 'Alex Staff' });
  expect(calls[2]).toMatchObject({ ...none, answered_by: null });
  expect(calls[3]).toMatchObject({ ...none, answered_by: 'Sam Staff' });
});

test('find_duplicates keeps queue an array when the canonical queue read fails, and names the failure in queue_error', async () => {
  const dedupe = require('../services/customer-dedupe');
  const spy = jest.spyOn(dedupe, 'findDuplicateGroups').mockRejectedValue(new Error('relation "customer_dedupe_dismissals" does not exist'));
  try {
    db.__rows = () => [{ phone: '5555550100', count: '2', names: 'A Example, B Example' }];
    const result = await executeTool('find_duplicates', { match_on: 'phone' });
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.queue)).toBe(true);
    expect(result.queue).toEqual([]);
    expect(result.queue_error).toMatch(/duplicate queue unavailable: relation "customer_dedupe_dismissals"/);
    expect(result.duplicates).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
});

test('find_duplicates omits queue_error when the canonical queue reads cleanly', async () => {
  const dedupe = require('../services/customer-dedupe');
  const spy = jest.spyOn(dedupe, 'findDuplicateGroups').mockResolvedValue([
    { phone10: '5555550100', winner: { id: 'w1', first_name: 'A', last_name: 'Example' }, candidates: [{ loser: { id: 'l1', first_name: 'B', last_name: 'Example' }, tier: 'green', reasons: ['same_phone'] }] },
  ]);
  try {
    db.__rows = () => [];
    const result = await executeTool('find_duplicates', { match_on: 'phone' });
    expect(result.queue_error).toBeUndefined();
    expect(result.queue).toEqual([{ phone: '5555550100', winner: { customer_id: 'w1', name: 'A Example' }, candidates: [{ customer_id: 'l1', name: 'B Example', tier: 'green', reasons: ['same_phone'] }] }]);
  } finally {
    spy.mockRestore();
  }
});

test('customer list and duplicate readers skip soft-deleted rows', async () => {
  // A website stub was soft-deleted minutes after intake, yet query_customers
  // and find_duplicates kept listing it while get_customer_detail and
  // update_customer refused it — the model chased a record no tool would touch.
  db.__queries = [];
  db.__rows = q => q.sql.includes('count(*)') ? [{ count: '1' }] : [{ id: 'fixture-customer' }];
  const list = await executeTool('query_customers', { search: 'Unknown', limit: 1 });
  expect(list.error).toBeUndefined();
  const [rows, matched, total] = db.__queries;
  expect(rows.sql).toContain('"customers"."deleted_at" is null');
  expect(matched.sql).toContain('"customers"."deleted_at" is null');
  expect(total.sql).toContain('"deleted_at" is null');

  for (const match_on of ['phone', 'email', 'name_address']) {
    db.__queries = [];
    db.__rows = () => [];
    const result = await executeTool('find_duplicates', { match_on });
    expect(result.error).toBeUndefined();
    expect(db.__queries[0].sql).toContain('"deleted_at" is null');
  }
});


test('find_duplicates caps each group\'s candidates too, and says so on the group (Codex r14 P2)', async () => {
  const dedupe = require('../services/customer-dedupe');
  const wide = {
    phone10: '5550001111',
    winner: { id: 'w', first_name: 'Biz', last_name: 'Main' },
    candidates: Array.from({ length: 27 }, (_, i) => ({ loser: { id: `l${i}`, first_name: 'Site', last_name: `${i}` }, tier: 'yellow', reasons: ['same_phone'] })),
  };
  const narrow = { ...wide, phone10: '5550002222', winner: { id: 'w2', first_name: 'A', last_name: 'B' }, candidates: wide.candidates.slice(0, 10) };
  const spy = jest.spyOn(dedupe, 'findDuplicateGroups').mockResolvedValue([wide, narrow]);
  try {
    db.__rows = () => [];
    const result = await executeTool('find_duplicates', { match_on: 'phone' });
    expect(result.queue).toHaveLength(2);
    expect(result.queue[0].candidates).toHaveLength(10);
    expect(result.queue[0].candidates[0].customer_id).toBe('l0');
    expect(result.queue[0].candidates_truncated).toMatchObject({ returned: 10, total: 27 });
    expect(result.queue[0].candidates_truncated.note).toMatch(/Showing the first 10 of 27 candidates in this group/);
    // At the cap exactly → no notice on that group.
    expect(result.queue[1].candidates).toHaveLength(10);
    expect(result.queue[1].candidates_truncated).toBeUndefined();
    expect(result.queue_truncated).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

test('find_duplicates caps the canonical queue and says so, instead of handing the model the whole customer base (Codex r11 P2)', async () => {
  const dedupe = require('../services/customer-dedupe');
  const groups = Array.from({ length: 63 }, (_, i) => ({
    phone10: `555000${String(i).padStart(4, '0')}`,
    winner: { id: `w${i}`, first_name: 'A', last_name: `Example${i}` },
    candidates: [{ loser: { id: `l${i}`, first_name: 'B', last_name: `Example${i}` }, tier: 'green', reasons: ['same_phone'] }],
  }));
  const spy = jest.spyOn(dedupe, 'findDuplicateGroups').mockResolvedValue(groups);
  try {
    db.__rows = () => [];
    const result = await executeTool('find_duplicates', { match_on: 'phone' });
    expect(result.queue).toHaveLength(50);
    expect(result.queue_truncated).toMatchObject({ returned: 50, total: 63 });
    expect(result.queue_truncated.note).toMatch(/Showing the first 50 of 63 duplicate groups/);
    // At the cap exactly → no truncation notice.
    spy.mockResolvedValue(groups.slice(0, 50));
    expect((await executeTool('find_duplicates', { match_on: 'phone' })).queue_truncated).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

describe('call log finds calls not linked to a customer', () => {
  test('search runs Postgres full-text search first, falls back to escaped LIKE when FTS finds nothing, and keeps pagination in full-text mode', async () => {
    const transcript = `${'x'.repeat(400)} Jeff is a project manager. I'm the owner of the company. ${'y'.repeat(400)}`;
    db.__rows = (q) => (q.sql.includes('websearch_to_tsquery')
      ? [{ id: 'unlinked', customer_id: null, from_phone: '+15555550101', to_phone: '+15555550102', transcription: transcript, match_snippet: 'Jeff is a project manager.' }]
      : []);
    const result = await executeCommsTool('get_call_log', { search: 'project manager', days_back: 14 });
    expect(result.error).toBeUndefined();
    expect(result.search_mode).toBe('full_text');
    expect(db.__queries).toHaveLength(1);
    expect(db.__queries[0].sql).toMatch(/to_tsvector\('english', call_log\.transcription\) @@ websearch_to_tsquery\('english', \$\d+\)/);
    expect(db.__queries[0].sql).toMatch(/ts_headline\('english', call_log\.transcription/);
    expect(db.__queries[0].sql).toMatch(/ts_rank\(/);
    expect(db.__queries[0].bindings).toContain('project manager');
    expect(result.calls[0].match_excerpt).toBe('Jeff is a project manager.');

    // When FTS returns zero rows on page 1, fall back to escaped ILIKE.
    db.__queries = [];
    db.__rows = (q) => (q.sql.includes('ILIKE')
      ? [{ id: 'promo', customer_id: null, from_phone: '+15555550101', to_phone: '+15555550102', transcription: 'Offer is 50%_off today.' }]
      : []);
    const subResult = await executeCommsTool('get_call_log', { search: '50%_off' });
    expect(subResult.search_mode).toBe('substring');
    expect(db.__queries.at(-1).sql).toMatch(/call_log\.transcription ILIKE \$\d+ ESCAPE/);
    expect(db.__queries.at(-1).bindings).toContain('%50\\%\\_off%');
    expect(subResult.calls[0].match_excerpt).toContain('50%_off');

    // When offset moves past the end of FTS pages, stay in full_text mode (do not fall back to ILIKE).
    db.__queries = [];
    db.__rows = (q) => (q.sql.includes('select 1') ? [{ '?column?': 1 }] : []);
    const pastEnd = await executeCommsTool('get_call_log', { search: 'project manager', offset: 20 });
    expect(pastEnd.search_mode).toBe('full_text');
    expect(pastEnd.calls).toEqual([]);
    expect(db.__queries.some((q) => q.sql.includes('ILIKE'))).toBe(false);
  });

  test('search_messages uses Postgres FTS with ranked snippets and escapes wildcards on substring fallback', async () => {
    db.__rows = (q) => (q.sql.includes('websearch_to_tsquery')
      ? [{ id: 'msg-1', direction: 'inbound', message_body: 'Can we reschedule my Friday visit?', match_snippet: 'Can we reschedule my Friday visit?', from_phone: '+15555550101', to_phone: '+15555550102' }]
      : []);
    const fts = await executeCommsTool('search_messages', { search: 'rescheduling', days_back: 14 });
    expect(fts.error).toBeUndefined();
    expect(fts.search_mode).toBe('full_text');
    expect(fts.messages[0].match_snippet).toBe('Can we reschedule my Friday visit?');
    expect(db.__queries[0].sql).toMatch(/to_tsvector\('english', sms_log\.message_body\) @@ websearch_to_tsquery\('english', \$\d+\)/);

    db.__queries = [];
    db.__rows = (q) => (q.sql.includes('ILIKE')
      ? [{ id: 'msg-2', direction: 'inbound', message_body: 'Code is 50%_off', from_phone: '+15555550101', to_phone: '+15555550102' }]
      : []);
    const sub = await executeCommsTool('search_messages', { search: '50%_off', days_back: 14 });
    expect(sub.search_mode).toBe('substring');
    expect(db.__queries.at(-1).sql).toMatch(/sms_log\.message_body ILIKE \$\d+ ESCAPE/);
    expect(db.__queries.at(-1).bindings).toContain('%50\\%\\_off%');
  });

  test('phone matches the last 10 digits of either number', async () => {
    db.__rows = () => [];
    await executeCommsTool('get_call_log', { phone: '(555) 555-0101' });
    const query = db.__queries[0];
    expect(query.sql).toMatch(/from_phone[\s\S]*or[\s\S]*to_phone/i);
    expect(query.bindings.filter((value) => value === '5555550101')).toHaveLength(2);
  });

  test('short search, oversized search, and incomplete phone are refused before any query', async () => {
    expect((await executeCommsTool('get_call_log', { search: 'ab' })).error).toMatch(/3 characters/);
    expect((await executeCommsTool('get_call_log', { search: 'x'.repeat(201) })).error).toMatch(/200 characters/);
    expect((await executeCommsTool('search_messages', { search: 'x'.repeat(201) })).error).toMatch(/200 characters/);
    expect((await executeCommsTool('get_call_log', { phone: '555-0101' })).error).toMatch(/10-digit/);
    expect(db.__queries).toHaveLength(0);
  });

  test('admin phones are excluded in SQL before ranking, pagination, and FTS fallback', async () => {
    db.__rows = () => [];
    await executeCommsTool('search_messages', { search: 'gate', days_back: 7 });
    expect(db.__queries[0].sql).toMatch(/NOT \(COALESCE\(sms_log\.from_phone/);
    db.__queries = [];
    await executeCommsTool('get_call_log', { search: 'gate', days_back: 7 });
    expect(db.__queries[0].sql).toMatch(/NOT \(\(COALESCE\(call_log\.from_phone/);
  });
});
