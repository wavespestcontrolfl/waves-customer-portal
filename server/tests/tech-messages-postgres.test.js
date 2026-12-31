/**
 * A technician's Messages against live Postgres, through the real routes: with "Can use office messages" off, only
 * their own route and no calls; with it on, every customer, unknown numbers, calls, voicemail, Portal, Queue and
 * promises, while texts and portal items with card details, job applicants and admin-only actions stay closed. Every row
 * is synthetic and removed afterwards. It refuses any database but a private QA one or CI's.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'tech-messages-postgres-only';

const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockTechId = null;
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, res, next) => {
    const as = req.headers['x-as'];
    req.technicianId = mockTechId;
    req.techRole = as === 'admin' ? 'admin' : 'technician';
    req.technician = { id: mockTechId, role: req.techRole, can_use_office_messages: as === 'on' };
    next();
  },
}));
const mockRing = jest.fn(async () => ({ success: true, callSid: 'CA-test' }));
jest.mock('../services/call-bridge', () => ({ ...jest.requireActual('../services/call-bridge'), placeBridgeCall: (...a) => mockRing(...a) }));

afterAll(async () => { if (!SKIP) await require('../models/db').destroy(); });

maybeDescribe('a technician in Messages (live Postgres)', () => {
  // Letters only: a tag of eight digits reads as a card number, and every text it is on is hidden.
  const RUN = randomUUID().slice(0, 8).replace(/\d/g, (digit) => 'ghijklmnop'[digit]);
  const made = []; // [table, id], removed newest first
  const at = {};
  let db;
  let server;
  let base;

  // Eight million numbers: the database is shared with other suites, and a thread's number must be its own.
  const phone = () => testPhone();
  async function add(table, fields) {
    const [row] = await db(table).insert(fields).returning('*');
    made.push([table, row.id]);
    return row;
  }
  async function thread(customerId, contactPhone, texts, line = '+19412975749') {
    const conv = await add('conversations', { channel: 'sms', customer_id: customerId, contact_phone: contactPhone, our_endpoint_id: line, last_message_at: new Date() });
    const rows = [];
    for (const [i, [direction, body, type]] of texts.entries()) {
      rows.push(await add('messages', {
        conversation_id: conv.id, channel: 'sms', direction, author_type: direction === 'inbound' ? 'customer' : 'admin', body: `${body} ${RUN}`,
        message_type: type || null, is_read: direction === 'outbound', created_at: new Date(Date.now() - (texts.length - i) * 60000),
      }));
    }
    return { conv, rows };
  }
  const call = (fields) => add('call_log', { direction: 'inbound', answered_by: 'voicemail', to_phone: '+19412975749', transcription: `Please call me about ants ${RUN}`, recording_url: 'https://example.invalid/r', ...fields });
  async function hit(as, method, path, body) {
    const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-as': as }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  const isRead = async (row) => (await db('messages').where({ id: row.id }).first('is_read')).is_read;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!/^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname) && !ci) throw new Error('Use a private QA or isolated CI database');
    db = require('../models/db');
    at.tech = await add('technicians', { name: `Tech ${RUN}`, role: 'technician', phone: null });
    mockTechId = at.tech.id;
    at.mine = await add('customers', { first_name: 'Mine', last_name: RUN, phone: phone() });
    at.other = await add('customers', { first_name: 'Other', last_name: RUN, phone: phone() });
    await add('scheduled_services', { customer_id: at.mine.id, technician_id: at.tech.id, scheduled_date: new Date().toISOString().slice(0, 10), service_type: 'Pest Control' });
    at.unknownPhone = phone();
    at.mineThread = await thread(at.mine.id, at.mine.phone, [['inbound', 'Ants are back']]);
    at.otherThread = await thread(at.other.id, at.other.phone, [['inbound', 'Is the gate code needed?']]);
    at.unknownThread = await thread(null, at.unknownPhone, [['inbound', 'Do you treat for roaches?']]);
    at.billPhone = phone();
    at.bill = await add('customers', { first_name: 'Bill', last_name: RUN, phone: at.billPhone });
    at.billThread = await thread(at.bill.id, at.billPhone, [['inbound', 'My card is 4242 4242 4242 4242'], ['inbound', 'Also wasps by the door'], ['outbound', 'Your invoice for $187.25 is ready', 'invoice']]);
    at.applicantPhone = phone();
    await add('job_applications', { status: 'new', contact_snapshot: JSON.stringify({ phone: at.applicantPhone }) });
    at.otherCall = await call({ customer_id: at.other.id, from_phone: at.other.phone, metadata: JSON.stringify({
      preconnect_screen: 'passed', auto_booking: { scheduled_service_id: 'visit-1' }, sound_check: { tone: 'flat' }, sound_check_recovery: {}, lead_id: 'x',
    }) });
    at.applicantCall = await call({ from_phone: at.applicantPhone });
    at.promise = await add('call_commitments', { call_log_id: at.otherCall.id, commitment_key: `k-${RUN}`, party: 'waves', kind: 'callback', description: `Call back ${RUN}`, evidence: JSON.stringify([{ quote: 'please call me' }]) });
    at.request = await add('service_requests', { customer_id: at.other.id, category: 'general', subject: `Wasps ${RUN}`, description: 'By the door', status: 'new' });
    at.billRequest = await add('service_requests', { customer_id: at.bill.id, category: 'billing', subject: `Refund ${RUN}`, description: 'My card is 4242 4242 4242 4242', status: 'new' });

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/comms', require('../routes/admin-communications'));
    app.use('/voicemail', require('../routes/admin-voicemail'));
    app.use('/portal', require('../routes/admin-portal-inbox'));
    app.use('/requests', require('../routes/admin-requests'));
    app.use('/leads', require('../routes/admin-leads'));
    app.use('/recordings', require('../routes/admin-call-recordings'));
    app.use('/customers', require('../routes/admin-customers'));
    app.use('/ai', require('../routes/ai-assistant'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message, stack: err.stack }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  }, 60000);

  beforeEach(() => mockRing.mockClear());

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (!db) return;
    for (const [table, id] of made.reverse()) await db(table).where({ id }).del();
  }, 60000);

  const bodies = (res) => (res.body.messages || []).map((m) => m.body).filter((b) => b?.includes(RUN)).join('|');

  test('texts: own route with the switch off, everyone with it on, never card details', async () => {
    const off = bodies(await hit('off', 'GET', '/comms/log?limit=200'));
    expect(off).toContain('Ants are back');
    expect(off).not.toMatch(/gate code|roaches|wasps/);
    const on = await hit('on', 'GET', '/comms/log?limit=200');
    expect(bodies(on)).toMatch(/Ants are back/);
    expect(bodies(on)).toMatch(/gate code/);
    expect(bodies(on)).toMatch(/roaches/);
    expect(bodies(on)).toMatch(/wasps/);
    expect(bodies(on)).not.toMatch(/4242/);
    expect(bodies(on)).toMatch(/Your invoice for \$187\.25/);
    const closed = (id) => on.body.messages.find((m) => m.customerId === id)?.profileClosed;
    expect([closed(at.mine.id), closed(at.other.id)]).toEqual([false, true]);
    expect(bodies(await hit('admin', 'GET', '/comms/log?limit=200'))).toMatch(/4242/);
    // The Needs you tab asks when each wait began; the ordinary list does not carry it.
    const waiting = async (extra) => (await hit('on', 'GET', `/comms/log?needsResponse=true&excludeHandled=true&limit=200${extra}`)).body.messages.filter((m) => m.responseNeedsResponse);
    const timed = await waiting('&waits=true');
    expect(timed.length).toBeGreaterThan(0);
    for (const m of timed) expect(new Date(m.waitingSince) <= new Date(m.createdAt)).toBe(true);
    expect((await waiting('')).every((m) => m.waitingSince === undefined)).toBe(true);
  });

  test('a search answers the same whether or not a hidden text contains the words', async () => {
    const log = async (as, query) => {
      const { body } = await hit(as, 'GET', `/comms/log?${new URLSearchParams(query)}`);
      return { ids: body.messages.map((m) => m.id), page: body.page, hasMore: body.hasMore, nextPage: body.nextPage, replyNextId: body.replyNextId };
    };
    const [card, wasps, bill] = at.billThread.rows.map((row) => row.id);
    // The same two texts on their own route, for a login without the office-messages switch.
    const own = await thread(at.mine.id, at.mine.phone, [['inbound', 'My card is 4242 4242 4242 4242'], ['inbound', 'Also wasps by the door']], '+19413187612');
    const cases = [['on', at.bill.id], ['off', at.mine.id]];
    for (const [as, customerId] of cases) {
      for (const needsResponse of ['true', 'false']) {
        for (const extra of [{}, { limit: '1' }]) {
          const ask = (search) => log(as, { customerId, needsResponse, search, ...extra });
          for (const [there, absent] of [['4242 4242 4242 4242', '4242 4242 4242 4243'], ['42424242', '42424243'], ['my card', 'my bard'], ['card is', 'bard is']]) {
            expect(await ask(there)).toEqual({ ...await ask(absent), ids: [] });
          }
        }
      }
    }
    // What they may read is still found, and paged over the texts they may read.
    expect((await log('on', { customerId: at.bill.id, needsResponse: 'true', search: 'wasps' })).ids).toEqual(expect.arrayContaining([wasps, bill]));
    expect((await log('off', { customerId: at.mine.id, search: 'wasps' })).ids).toEqual([own.rows[1].id]);
    expect(await log('on', { customerId: at.bill.id, search: RUN, limit: '1' })).toMatchObject({ ids: [bill], hasMore: true, nextPage: 2 });
    expect(await log('on', { customerId: at.bill.id, search: RUN, limit: '1', page: '2' })).toMatchObject({ ids: [wasps], hasMore: false, nextPage: null });
    // The office's own search still finds the hidden text.
    expect((await log('admin', { customerId: at.bill.id, search: '4242 4242 4242 4242' })).ids).toEqual([card]);
  });

  test('a search reads on past a full batch of hidden texts, none skipped or repeated at one moment', async () => {
    const many = await add('customers', { first_name: 'Many', last_name: 'Texts', phone: phone() });
    const { rows: [first] } = await thread(many.id, many.phone, [['inbound', 'Moles by the fence']]);
    // Another customer's older text, also waiting for a reply: that list puts it ahead of newer ones.
    const older = await add('customers', { first_name: 'Older', last_name: 'Text', phone: phone() });
    const { rows: [waiting] } = await thread(older.id, older.phone, [['inbound', 'Moles near the shed']]);
    await db('messages').whereIn('id', [first.id, waiting.id]).update({ created_at: new Date(Date.now() - 86400000) });
    const { conversation_id, channel, direction, message_type, author_type } = first;
    try {
      // 600 readable and 300 hidden texts, all at one moment.
      const moment = new Date(Date.now() - 3600000);
      const ours = await db('messages').insert(Array.from({ length: 900 }, (_x, i) => ({ conversation_id, channel, direction, message_type, author_type, created_at: moment,
        body: i % 3 ? `Moles again ${RUN} ${i}` : `Moles, card 4242 4242 4242 4242 (${i})`, twilio_sid: `SM-${RUN}-many-${i}` }))).returning(['id', 'body']);
      const readable = [first.id, ...ours.filter((row) => row.body.includes('again')).map((row) => row.id)];
      const all = async (query) => {
        const seen = [];
        for (let page = 1; page;) {
          const { body } = await hit('on', 'GET', `/comms/log?${query}&search=moles&limit=200&page=${page}`);
          seen.push(...body.messages.map((m) => m.id));
          page = body.hasMore ? body.nextPage : 0;
        }
        return seen;
      };
      const plain = await all(`customerId=${many.id}`);
      expect(plain).toHaveLength(601);
      expect([...plain].sort()).toEqual([...readable].sort());
      expect(plain.at(-1)).toBe(first.id);
      const needsReply = await all('needsResponse=true');
      expect(needsReply).toHaveLength(602);
      expect([...needsReply].sort()).toEqual([...readable, waiting.id].sort());
      expect(needsReply.indexOf(waiting.id)).toBeLessThan(2);
    } finally { await db('messages').where({ conversation_id }).whereNot({ id: first.id }).del(); }
  });

  test('the recipient search finds every customer only with the switch on, and never lists the whole base', async () => {
    const names = async (as, q) => (await hit(as, 'GET', `/customers?${q}`)).body.customers.map((c) => c.id);
    expect(await names('off', `search=${RUN}&limit=8&suggest=1`)).toEqual([at.mine.id]);
    expect((await names('on', `search=${RUN}&limit=8&suggest=1`)).sort()).toEqual([at.mine.id, at.other.id, at.bill.id].sort());
    expect(await names('on', 'limit=100&suggest=1')).toEqual([at.mine.id]);
    expect(await names('on', `search=${RUN}&limit=100`)).toEqual([at.mine.id]);
  });

  test('Done is refused while a text with card details waits, reading leaves that text unread, and another thread closes', async () => {
    const ids = { conversationIds: [at.billThread.conv.id], contactPhone: at.billPhone, action: 'done' };
    expect((await hit('off', 'POST', '/comms/conversations/triage', ids)).status).toBe(403);
    expect((await hit('on', 'POST', '/comms/conversations/triage', ids)).status).toBe(409);
    // The hidden text can also sit on another line of the same phone.
    const second = await thread(at.bill.id, at.billPhone, [['inbound', 'Thanks']], '+19413187612');
    expect((await hit('on', 'POST', '/comms/conversations/triage', { ...ids, conversationIds: [second.conv.id] })).status).toBe(409);

    // Or in a thread kept under another number, where only the text itself names this phone.
    const shared = phone();
    const plain = await thread(null, shared, [['inbound', 'See you then']]);
    const apart = await thread(null, phone(), [['inbound', 'My card is 4242 4242 4242 4242']], '+19413187612');
    await db('messages').where({ id: apart.rows[0].id }).update({ metadata: JSON.stringify({ sms_contact_phone: shared }) });
    expect((await hit('on', 'POST', '/comms/conversations/triage', { conversationIds: [plain.conv.id], contactPhone: shared, action: 'done' })).status).toBe(409);
    expect(await isRead(apart.rows[0])).toBe(false);

    // Two people text in one thread: card details from one do not hold the other's texts open.
    const [payer, neighbor] = [phone(), phone()];
    const both = await thread(null, payer, [['inbound', 'My card is 4242 4242 4242 4242'], ['inbound', 'The gate is open']], '+19413187612');
    await db('messages').where({ id: both.rows[1].id }).update({ metadata: JSON.stringify({ sms_contact_phone: neighbor }) });
    const theirs = { conversationIds: [both.conv.id], action: 'done', readBefore: new Date().toISOString() };
    expect((await hit('on', 'POST', '/comms/conversations/triage', { ...theirs, contactPhone: payer })).status).toBe(409);
    expect((await hit('on', 'POST', '/comms/conversations/triage', theirs)).status).toBe(409);
    expect((await hit('on', 'POST', '/comms/conversations/triage', { ...theirs, contactPhone: neighbor, messageIds: [both.rows[0].id] })).status).toBe(409);
    expect((await hit('on', 'POST', '/comms/conversations/triage', { ...theirs, contactPhone: neighbor, messageIds: [both.rows[1].id] })).status).toBe(200);
    expect(await Promise.all(both.rows.slice(0, 2).map(isRead))).toEqual([false, true]);

    // The office read the text and has not answered it. A reminder is no answer; a person's reply is, and so is Done.
    const owed = async () => {
      const from = phone();
      const { conv, rows } = await thread(null, from, [['inbound', 'My card is 4242 4242 4242 4242'], ['outbound', 'See you tomorrow', 'appointment_reminder']]);
      await db('messages').where({ id: rows[0].id }).update({ is_read: true });
      await db('messages').where({ id: rows[1].id }).update({ delivery_status: 'delivered' });
      return { conv, done: () => hit('on', 'POST', '/comms/conversations/triage', { conversationIds: [conv.id], contactPhone: from, action: 'done' }) };
    };
    const [replied, closed] = [await owed(), await owed()];
    expect((await replied.done()).status).toBe(409);
    await add('messages', { conversation_id: replied.conv.id, channel: 'sms', direction: 'outbound', author_type: 'admin', body: `Refunded ${RUN}`, message_type: 'manual', delivery_status: 'delivered', is_read: true });
    expect((await replied.done()).status).toBe(200);
    expect((await closed.done()).status).toBe(409);
    await db('conversations').where({ id: closed.conv.id }).update({ inbox_handled_at: new Date() });
    expect((await closed.done()).status).toBe(200);

    const read = await hit('on', 'POST', '/comms/messages/read', { conversationIds: [at.billThread.conv.id], readBefore: new Date().toISOString() });
    expect(read.status).toBe(200);
    expect(await Promise.all(at.billThread.rows.slice(0, 2).map(isRead))).toEqual([false, true]);

    const done = await hit('on', 'POST', '/comms/conversations/triage', { conversationIds: [at.otherThread.conv.id], contactPhone: at.other.phone, action: 'done', readBefore: new Date().toISOString() });
    expect(done.status).toBe(200);
    expect(await isRead(at.otherThread.rows[0])).toBe(true);
    expect((await hit('on', 'POST', '/comms/messages/read-all', { readBefore: new Date().toISOString() })).status).toBe(403);
  });

  test('calls: closed with the switch off; on, the list and details without applicants, routing or money', async () => {
    for (const path of ['/ai/admin/calls', `/recordings/calls/${at.otherCall.id}/intelligence`, `/recordings/audio/${at.otherCall.id}`]) {
      expect((await hit('off', 'GET', path)).status).toBe(403);
    }
    const on = await hit('on', 'GET', '/ai/admin/calls?limit=200');
    const listed = on.body.calls.map((c) => c.id);
    expect(listed).toContain(at.otherCall.id);
    expect(listed).not.toContain(at.applicantCall.id);
    expect(on.body.calls.find((c) => c.id === at.otherCall.id)).toMatchObject({ profile_closed: true, routeDecision: null });
    // How staff sounded and the lead record stay with the admin; what a row draws comes through.
    expect(on.body.calls.find((c) => c.id === at.otherCall.id).metadata).toEqual({ preconnect_screen: 'passed', scheduled_service_id: 'visit-1' });
    for (const key of ['twilio_call_sid', 'related_lead']) expect(on.body.calls.find((c) => c.id === at.otherCall.id)).not.toHaveProperty(key);
    expect(on.body.current_month ?? null).toBeNull();
    expect((await hit('admin', 'GET', '/ai/admin/calls?limit=200')).body.calls.map((c) => c.id)).toContain(at.applicantCall.id);
    expect((await hit('on', 'GET', `/recordings/calls/${at.applicantCall.id}/intelligence`)).status).toBe(404);
    expect((await hit('on', 'GET', `/recordings/audio/${at.applicantCall.id}`)).status).toBe(404);
    // The visit a call led to comes through; what was billed for it does not.
    const visit = await add('scheduled_services', { customer_id: at.other.id, source_call_log_id: at.otherCall.id, scheduled_date: new Date().toISOString().slice(0, 10), service_type: 'Pest Control' });
    await add('invoices', { customer_id: at.other.id, scheduled_service_id: visit.id, token: `t-${RUN}`, invoice_number: `I-${RUN}` });
    const visitsOf = async (as) => (await hit(as, 'GET', `/ai/admin/calls?id=${at.otherCall.id}&include_outcomes=1`)).body.calls[0].related_visits;
    expect((await visitsOf('admin'))[0].invoices).toHaveLength(1);
    expect(await visitsOf('on')).toEqual([expect.objectContaining({ id: visit.id, invoices: [] })]);
    const details = await hit('on', 'GET', `/recordings/calls/${at.otherCall.id}/intelligence`);
    expect(details.status).toBe(200);
    expect(details.body.features.admin).toBe(false);
    expect((await hit('on', 'GET', '/recordings/stats')).status).toBe(403);
    expect((await hit('on', 'POST', '/recordings/process/CA1')).status).toBe(403);
  });

  test('calling back rings the technician\'s own cell, and never the office phone', async () => {
    const dial = (as) => hit(as, 'POST', '/comms/call', { to: at.other.phone, customerId: at.other.id });
    expect((await dial('off')).status).toBe(403);
    expect((await dial('on')).status).toBe(409);
    expect(mockRing).not.toHaveBeenCalled();
    await db('technicians').where({ id: at.tech.id }).update({ phone: '+19415550188' });
    await dial('on');
    expect(mockRing).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockRing.mock.calls[0])).toContain('9415550188');
  });

  test('an applicant is the owner\'s to call, unless the number is a customer\'s own', async () => {
    await db('technicians').where({ id: at.tech.id }).update({ phone: '+19415550188' });
    expect((await hit('on', 'POST', '/comms/call', { to: at.applicantPhone })).status).toBe(403);
    expect(mockRing).not.toHaveBeenCalled();
    const both = await add('customers', { first_name: 'Both', last_name: RUN, phone: phone() });
    await add('job_applications', { status: 'new', contact_snapshot: JSON.stringify({ phone: both.phone }) });
    await hit('on', 'POST', '/comms/call', { to: both.phone, customerId: both.id });
    await hit('on', 'POST', '/comms/call', { to: at.unknownPhone });
    expect(mockRing).toHaveBeenCalledTimes(2);
    await hit('admin', 'POST', '/comms/call', { to: at.applicantPhone });
    expect(mockRing).toHaveBeenCalledTimes(3);
  });

  test('a reply reads and unpins the thread as an admin\'s does, but never past card details', async () => {
    const { maybeClearInboxAfterRouteSend } = require('../services/sms-inbox-triage');
    const reply = (as, to) => maybeClearInboxAfterRouteSend({
      body: {}, technicianId: at.tech.id, techRole: 'technician', technician: { can_use_office_messages: as === 'on' },
    }, { realProviderSend: true, to, sendStartedAt: new Date(), isTechnician: true });
    const pinned = async (id) => Boolean((await db('conversations').where({ id }).first('inbox_pinned_at')).inbox_pinned_at);
    const pin = (id) => db('conversations').where({ id }).update({ inbox_pinned_at: new Date(Date.now() - 1000) });
    const [plainPhone, billPhone] = [phone(), phone()];
    const plain = await thread(null, plainPhone, [['inbound', 'Wasps are back']]);
    const bill = await thread(null, billPhone, [['inbound', 'My card is 4242 4242 4242 4242'], ['inbound', 'Wasps are back']]);
    for (const t of [plain, bill]) await pin(t.conv.id);
    await reply('off', plainPhone);
    expect([await pinned(plain.conv.id), await isRead(plain.rows[0])]).toEqual([true, false]);
    await reply('on', plainPhone);
    expect([await pinned(plain.conv.id), await isRead(plain.rows[0])]).toEqual([false, true]);
    await reply('on', billPhone);
    expect([await pinned(bill.conv.id), await isRead(bill.rows[0]), await isRead(bill.rows[1])]).toEqual([true, false, true]);
  });

  test('a reschedule request is listed for the technician\'s own customers only', async () => {
    const asked = async (customer) => {
      const from = await call({ customer_id: customer.id, from_phone: customer.phone });
      return add('triage_items', { call_log_id: from.id, status: 'open', category: 'scheduling', reason_code: 'reschedule', severity: 'low', payload: JSON.stringify({ reschedule_proposal: {} }) });
    };
    const [mine, other] = [await asked(at.mine), await asked(at.other)];
    const listed = async (as) => (await hit(as, 'GET', '/recordings/proposals')).body.proposals.map((p) => p.id).filter((id) => [mine.id, other.id].includes(id));
    expect(await listed('on')).toEqual([mine.id]);
    expect((await listed('admin')).sort()).toEqual([mine.id, other.id].sort());
  });

  test('voicemail, the Queue and promises open with the switch', async () => {
    expect((await hit('off', 'GET', '/voicemail/summary')).status).toBe(403);
    const [mine, office] = [await hit('on', 'GET', '/voicemail/summary'), await hit('admin', 'GET', '/voicemail/summary')];
    expect(office.body.count - mine.body.count).toBe(1); // the applicant's voicemail is the admin's
    for (const method of ['POST', 'DELETE']) expect((await hit('on', method, `/voicemail/${at.applicantCall.id}/done`)).status).toBe(404);
    expect((await hit('on', 'GET', `/voicemail/returned?ids=${at.applicantCall.id}`)).body.returned).toEqual([]);
    expect((await hit('on', 'POST', `/voicemail/${at.otherCall.id}/done`)).status).toBe(200);
    expect((await hit('off', 'GET', '/leads/followup-queue')).status).toBe(403);
    const queue = await hit('on', 'GET', '/leads/followup-queue');
    expect(Object.keys(queue.body).sort()).toEqual(['hotClicks', 'quietCallers', 'staleDrafts']);
    expect((await hit('on', 'GET', '/leads')).status).toBe(403);
    const lead = await add('leads', { first_name: 'Lead', last_name: RUN, phone: phone() });
    const dismiss = (as, bucket) => hit(as, 'POST', '/leads/followup-queue/dismiss', { leadId: lead.id, bucket });
    expect([(await dismiss('off', 'quiet_caller')).status, (await dismiss('on', 'winback')).status, (await dismiss('on', 'quiet_caller')).status]).toEqual([403, 400, 200]);
    const { followUpsForLogin } = require('../services/tech-messages');
    const leads = [at.mine, at.other].map((customer) => ({ customerId: customer.id, email: 'x', quotedAmount: 9 }));
    const shown = await followUpsForLogin({ technicianId: at.tech.id, techRole: 'technician', technician: { can_use_office_messages: true } }, { hotClicks: leads });
    expect(shown.hotClicks).toEqual([{ customerId: at.mine.id }, { customerId: at.other.id, profileClosed: true }]);
    expect(await db('lead_followup_dismissals').where({ lead_id: lead.id }).pluck('bucket')).toEqual(['quiet_caller']);
    await db('lead_followup_dismissals').where({ lead_id: lead.id }).del();
    const waiting = (await hit('on', 'GET', '/ai/admin/calls?waiting=1&limit=500')).body.calls.map((c) => c.id);
    expect(waiting).not.toContain(at.applicantCall.id);
    const promises = async (as) => (await hit(as, 'GET', '/recordings/commitments/open')).body.commitments.find((c) => c.id === at.promise.id);
    expect(await promises('off')).toBeUndefined();
    expect(await promises('on')).toMatchObject({ profile_closed: true, evidence: [{ quote: 'please call me' }] });
  });

  test('a lead marked Done makes room for an older one still waiting', async () => {
    const { getFollowUpQueue } = require('../services/lead-followup-queue');
    const ago = (days) => new Date(Date.now() - days * 86400000);
    const lead = (days) => ({ first_name: 'Lead', last_name: RUN, phone: phone(), status: 'new', created_at: ago(days) });
    const rows = await db('leads').insert([...Array.from({ length: 500 }, () => lead(5)), lead(6)]).returning('id');
    const ids = rows.map((row) => row.id);
    const oldest = ids.at(-1);
    try {
      const shown = async () => (await getFollowUpQueue({ includeWinback: false })).quietCallers.map((row) => row.leadId);
      expect(await shown()).not.toContain(oldest);
      await db('lead_followup_dismissals').insert(ids.slice(0, -1).map((lead_id) => ({ lead_id, bucket: 'quiet_caller', dismissed_by: 'test', reason: 'handled' })));
      expect(await shown()).toContain(oldest);
    } finally {
      await db('lead_followup_dismissals').whereIn('lead_id', ids).del();
      await db('leads').whereIn('id', ids).del();
    }
  });

  test('Portal: listed without card details, and such an item named by id is unknown', async () => {
    expect((await hit('off', 'GET', '/portal')).status).toBe(403);
    const list = await hit('on', 'GET', '/portal');
    const ids = list.body.items.map((i) => i.id);
    expect(ids).toContain(at.request.id);
    expect(ids).not.toContain(at.billRequest.id);
    expect(list.body.items.find((i) => i.id === at.request.id).customer.profileClosed).toBe(true);
    expect((await hit('admin', 'GET', '/portal')).body.items.map((i) => i.id)).toContain(at.billRequest.id);
    expect((await hit('on', 'GET', '/portal/summary')).body.count).toBe(list.body.items.length);
    expect((await hit('on', 'POST', '/portal/close-older', { cutoff: new Date().toISOString() })).status).toBe(403);
    expect((await hit('on', 'GET', '/requests')).status).toBe(403);
    expect((await hit('on', 'PATCH', `/requests/${at.request.id}`, { status: 'closed' })).status).toBe(403);
    expect((await hit('on', 'PATCH', `/requests/${at.request.id}`, { status: 'resolved', quiet: true, admin_notes: 'x' })).status).toBe(403);
    expect((await hit('on', 'PATCH', `/requests/${at.billRequest.id}`, { status: 'resolved', quiet: true })).status).toBe(404);
    expect((await hit('on', 'PATCH', `/requests/${at.request.id}`, { status: 'resolved', quiet: true })).status).toBe(200);
    expect((await db('service_requests').where({ id: at.request.id }).first('status')).status).toBe('resolved');
  });

  test('Portal: an item with card details stays closed once it is handled, and an id from outside the portal is unknown', async () => {
    const chat = async (channel, message, status) => {
      const session = await add('agent_sessions', { channel, status: 'active' });
      return add('ai_escalations', { conversation_id: session.id, customer_id: at.bill.id, customer_message: `${message} ${RUN}`, reason: 'other', status });
    };
    const bill = await chat('portal_chat', 'My card is 4242 4242 4242 4242', 'claimed');
    const elsewhere = await chat('sms', 'Wasps by the door', 'pending');
    const wasps = await chat('portal_chat', 'Wasps by the door', 'pending');
    const put = (row) => hit('on', 'PUT', `/ai/admin/escalations/${row.id}`, { status: 'resolved', resolution_notes: 'Handled' });
    for (const row of [bill, elsewhere]) {
      expect((await put(row)).status).toBe(404);
      expect((await db('ai_escalations').where({ id: row.id }).first('status')).status).toBe(row.status);
    }
    expect(await put(wasps)).toEqual({ status: 200, body: { escalation: { id: wasps.id, status: 'resolved' } } });

    const request = (fields) => add('service_requests', { customer_id: at.bill.id, category: 'general', subject: `Ask ${RUN}`, ...fields });
    const handledBill = await request({ description: 'My card is 4242 4242 4242 4242', status: 'resolved' });
    const staffEntered = await request({ description: 'By the door', status: 'new', source: 'admin' });
    for (const row of [handledBill, staffEntered]) {
      expect((await hit('on', 'PATCH', `/requests/${row.id}`, { status: 'resolved', quiet: true })).status).toBe(404);
    }
  });

  test('Portal: a message with card details in a thread shows neither its words nor its photos', async () => {
    const photos = jest.spyOn(require('../services/photos'), 'getViewUrl').mockResolvedValue('https://example.invalid/photo');
    process.env.GATE_PORTAL_MESSAGES = 'true';
    try {
      const conv = await add('conversations', { channel: 'portal', customer_id: at.other.id, contact_phone: at.other.phone, our_endpoint_id: 'portal', last_message_at: new Date(), last_inbound_at: new Date() });
      const media = JSON.stringify([{ type: 'photo', key: 'k' }]);
      for (const [i, body] of ['My card is 4242 4242 4242 4242, see photo', 'Wasps by the door'].entries()) {
        await add('messages', { conversation_id: conv.id, channel: 'portal', direction: 'inbound', author_type: 'customer', body, media, created_at: new Date(Date.now() - (2 - i) * 60000) });
      }
      const read = async (as) => (await hit(as, 'GET', `/portal/messages/${conv.id}`)).body.messages.map((m) => [/4242/.test(m.body), m.photos.length]);
      expect(await read('on')).toEqual([[false, 0], [false, 1]]);
      expect(await read('admin')).toEqual([[true, 1], [false, 1]]);
    } finally {
      delete process.env.GATE_PORTAL_MESSAGES;
      photos.mockRestore();
    }
  });

  test('Portal: hidden items never hide the ones behind them, and the totals count past one page', async () => {
    const subject = `Many ${RUN}`;
    const rows = (n, description, daysAgo) => Array.from({ length: n }, () => ({
      customer_id: at.other.id, category: 'general', subject, description, status: 'new', created_at: new Date(Date.now() - daysAgo * 86400000),
    }));
    try {
      await db('service_requests').insert([...rows(201, 'My card is 4242 4242 4242 4242', 1), ...rows(1, 'Wasps behind the shed', 2), ...rows(205, 'Ants', 20)]);
      const { body } = await hit('on', 'GET', '/portal');
      expect(body.items.some((i) => i.description === 'Wasps behind the shed')).toBe(true);
      expect(body.olderItems.filter((i) => i.kind === 'request')).toHaveLength(200);
      expect(body.older.requests).toBeGreaterThanOrEqual(205);
    } finally {
      await db('service_requests').where({ subject }).del();
    }
  });
});
