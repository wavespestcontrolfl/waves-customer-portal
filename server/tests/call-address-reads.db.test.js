/**
 * The look-back list on real PostgreSQL, through its real route: a call that named a house number comes back with
 * what was heard, what the second listen heard, the homes on file and the visit booked after it. Made-up data only.
 */
const { randomUUID } = require('crypto');
const express = require('express');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockRole = 'admin';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const pass = (req, _res, next) => { Object.assign(req, { techRole: mockRole }); next(); };
  const admin = (req, res, next) => (mockRole === 'admin' ? next() : res.status(403).json({ error: 'Admin only' }));
  return { ...jest.requireActual('../middleware/admin-auth'), adminAuthenticate: pass, requireTechOrAdmin: pass, requireAdmin: admin };
});

jest.setTimeout(30000);

postgres('call address look-back (real route and queries)', () => {
  const HOUR = 3600000;
  const calledAt = new Date(Date.now() - 48 * HOUR);
  const customerId = randomUUID();
  const [cutOff, noNumber, failed, corrected] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  let db; let server; let base;

  const call = (id, extraction, over = {}) => ({
    id, twilio_call_sid: `CA${id.replace(/-/g, '')}`, customer_id: customerId, direction: 'inbound', from_phone: '+19415550123',
    created_at: calledAt, v2_extraction_status: 'valid', ai_extraction_enriched: extraction, ...over,
  });

  beforeAll(async () => {
    db = require('../models/db');
    await db('customers').insert({ id: customerId, first_name: 'Fixture', last_name: 'Reads', phone: '+19415550123', address_line1: '2610 Pelican Bay Ln', city: 'Sarasota', state: 'FL', zip: '34237' });
    await db('customer_properties').where({ customer_id: customerId }).del();
const home = (line1, created, updated, over = {}) => ({
      customer_id: customerId, active: true, is_primary: false, address_line1: line1, city: 'Sarasota', state: 'FL', zip: '34237',
      address_key: `fixture ${line1}`, created_at: new Date(calledAt.getTime() + created * HOUR), updated_at: new Date(calledAt.getTime() + updated * HOUR), ...over,
    });
    await db('customer_properties').insert([
      home('2610 Pelican Bay Ln', -5, -5, { is_primary: true, address_line2: '1D' }),
      home('26 Twin Pelican Bay Ln', 1, 1), home('9 Heron Ct', -5, 1, { active: false }),
    ]);
    await db('scheduled_services').insert([
      { customer_id: customerId, service_type: 'Pest Control', scheduled_date: '2027-01-02', status: 'pending', created_at: new Date(calledAt.getTime() + HOUR) },
      { customer_id: customerId, service_type: 'Pest Control', scheduled_date: '2027-01-03', status: 'pending', created_at: new Date(calledAt.getTime() - HOUR) },
    ]);
    await db('call_log').insert([
      call(cutOff, JSON.stringify({
        caller: { relationship_to_property: 'owner' }, scheduling: { status: 'confirmed' }, triage_flags: ['address_unverified'],
        property: { service_address: { street_line_1: '26 Twin Pelican Bay Lane', street_line_2: '1D', raw_text: '26 Twin Pelican Bay Lane, 1D' }, additional_properties: [] },
      }), {
        transcription: 'Caller: It is 26 Twin Pelican Bay Lane, 1D.',
        ai_address_validation: JSON.stringify({ status: 'missing_component', normalized: null }),
        transcript_structured: JSON.stringify({ contact_pass_transcript: 'Caller: Card is 4242 4242 4242 4242, and it is twenty-six ten Pelican Bay Lane, 1D.' }),
      }),
      call(corrected, JSON.stringify({ property: { service_address: { street_line_1: '418 Oak Drive', raw_text: '480 Oak' } } }), {
        customer_id: null, ai_address_validation: JSON.stringify({ status: 'corrected' }),
        transcript_structured: JSON.stringify({ contact_pass_transcript: 'Caller: 418 Oak.' }),
      }),
      call(noNumber, JSON.stringify({ property: { service_address: { street_line_1: 'Pelican Bay Lane' } } })),
      call(failed, JSON.stringify({ property: { service_address: { street_line_1: '26 Pelican Bay Lane' } } }), { v2_extraction_status: 'failed' }),
    ]);
    const app = express().use('/calls', require('../routes/admin-call-recordings'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/calls/address-reads`;
  });
  afterAll(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    await db('call_log').whereIn('id', [cutOff, noNumber, failed, corrected]).del();
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('customer_properties').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
    await db.destroy();
  });

  test('a call with a house number shows both listens, the home on file and only the visit booked after it', async () => {
    const { reads } = await (await fetch(base)).json();
    const read = reads.find((row) => row.call_id === cutOff);
    expect(read).toMatchObject({
      caller_words: '26 Twin Pelican Bay Lane, 1D', first_listen: ['Caller: It is 26 Twin Pelican Bay Lane, 1D.'], visit_status: 'confirmed', google: { status: 'missing_component' },
    });
    // A home the call itself added is never proof of what was known, and a changed one is not taken for the old one.
    expect(Object.fromEntries(read.homes_today.map((home) => [home.address_line1, home.known_at_call]))).toEqual({
      '2610 Pelican Bay Ln': 'yes', '26 Twin Pelican Bay Ln': 'no', '9 Heron Ct': 'changed_since',
    });
    expect(read.visits).toHaveLength(1);
    expect(read.second_listen).toHaveLength(1);
    expect(read.second_listen[0]).toContain('twenty-six ten Pelican Bay Lane, 1D');
    expect(read.second_listen[0]).not.toContain('4242');
    expect(reads.some((row) => [noNumber, failed].includes(row.call_id))).toBe(false);
  });

  test('an address Google rewrote keeps the words the caller used, and a short street name is still found', async () => {
    const { reads } = await (await fetch(base)).json();
    expect(reads.find((row) => row.call_id === corrected)).toMatchObject({
      caller_words: '480 Oak', saved_address: { street_line_1: '418 Oak Drive' }, second_listen: ['Caller: 418 Oak.'], homes_today: [], visits: [],
    });
  });

  test('practice mode adds its answer beside Google\'s, only for the pass that owns the call, and lists on request', async () => {
    const { practiceSecondListenOnCall } = require('../services/address-validation/second-listen');
    process.env.GATE_CALL_SECOND_LISTEN_ADDRESS = 'shadow';
    const practice = (procToken) => practiceSecondListenOnCall({
      conn: db, call: { id: cutOff }, procToken, verdict: { status: 'missing_component' },
      serviceAddress: { street_line_1: '26 Twin Pelican Bay Lane', street_line_2: '1D' }, secondTranscript: '2610 Pelican Bay Lane, 1D',
      findKnownCaller: async () => null, validate: async () => ({ status: 'validated_accept' }),
    });
    const listed = async () => (await (await fetch(`${base}?practice=1`)).json()).reads.map((row) => [row.call_id, row.google.status, row.practice?.outcome]);
    const [mine, another] = [randomUUID(), randomUUID()];
    try {
      await db('call_log').where({ id: cutOff }).update({ processing_token: mine });
      await practice(another);
      expect(await listed()).toEqual([]);
      await practice(mine);
      expect(await listed()).toEqual([[cutOff, 'missing_component', 'would_use']]);
    } finally { delete process.env.GATE_CALL_SECOND_LISTEN_ADDRESS; }
  });

  test('a page of calls is read in three look-ups, and a visit counts for the call only up to seven days later', async () => {
    const DAY = 24 * HOUR;
    const extra = [randomUUID(), randomUUID()];
    await db('call_log').insert(extra.map((id, i) => call(id, JSON.stringify({ property: { service_address: { street_line_1: `${30 + i} Heron Ct` } } }), {
      created_at: new Date(calledAt.getTime() - (i + 20) * DAY),
    })));
    const late = await db('scheduled_services').insert([7 * DAY - 1, 7 * DAY].map((after) => ({
      customer_id: customerId, service_type: 'Pest Control', scheduled_date: '2027-01-04', status: 'pending', created_at: new Date(calledAt.getTime() - 20 * DAY + after),
    }))).returning('id');
    const asked = [];
    const note = ({ sql }) => asked.push(sql);
    db.on('query', note);
    try {
      const { reads } = await require('../services/call-address-reads').listCallAddressReads(db);
      expect(asked).toHaveLength(3);
      expect(reads.find((row) => row.call_id === extra[0]).visits).toHaveLength(1);
      expect(reads.find((row) => row.call_id === cutOff).homes_today).toHaveLength(3);
    } finally {
      db.removeListener('query', note);
      await db('call_log').whereIn('id', extra).del();
      await db('scheduled_services').whereIn('id', late.map((row) => row.id)).del();
    }
  });

  test('a technician login is refused', async () => {
    mockRole = 'technician';
    expect((await fetch(base)).status).toBe(403);
    mockRole = 'admin';
  });
});
