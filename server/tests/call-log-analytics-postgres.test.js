/**
 * Real PostgreSQL proof for call-log list helpers. Creates and drops one
 * task-private schema; all rows are synthetic. Opt in with
 * CALL_ANALYTICS_TEST_DATABASE_URL pointing at local PostgreSQL 16–18.
 */
const connection = process.env.CALL_ANALYTICS_TEST_DATABASE_URL;
const describePg = connection ? describe : describe.skip;
const knexFactory = require('knex');
const { randomUUID } = require('crypto');
const {
  addSourceRegistryJoin, applyCallListOrder, decorateCalls, loadCurrentMonth, sourceSelectColumns,
  sourceEvidence,
  _private: { currentETMonthWindow, displayEvidence, sourceSortExpression },
} = require('../services/call-log-analytics');
const { loadRelatedVisits } = require('../services/related-visit-links');
const { whereNotSandboxCall } = require('../services/voice-agent/relay-protocol');

jest.setTimeout(30000);

describePg('call-log analytics SQL (PostgreSQL 16–18)', () => {
  const schema = `call_analytics_${process.pid}_${Date.now()}`;
  const now = new Date('2026-11-18T17:00:00.000Z');
  const month = currentETMonthWindow(now);
  let setup; let db; let rows;

  beforeAll(async () => {
    const url = new URL(connection);
    if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname)) throw new Error('Test URL must point to local PostgreSQL');
    setup = knexFactory({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    const version = Number((await setup.raw("SELECT current_setting('server_version_num')::int AS version")).rows[0].version);
    if (version < 160000 || version >= 190000) throw new Error(`Expected PostgreSQL 16–18, got ${version}`);
    await setup.raw('CREATE SCHEMA ??', [schema]);
    db = knexFactory({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 3 } });
    await db.schema.createTable('call_log', (t) => {
      t.uuid('id').primary(); t.string('direction'); t.string('from_phone'); t.string('to_phone');
      t.string('source'); t.string('twilio_call_sid'); t.string('google_ads_call_resource_name');
      t.jsonb('metadata'); t.timestamp('created_at', { useTz: true });
      t.uuid('customer_id'); t.string('processing_status'); t.uuid('processing_token'); t.string('disposition');
      t.text('invalid_reason'); t.string('v2_extraction_status'); t.jsonb('ai_extraction_enriched'); t.integer('duration_seconds');
    });
    await db.schema.createTable('customers', (t) => {
      t.uuid('id').primary(); t.timestamp('created_at', { useTz: true }); t.timestamp('deleted_at', { useTz: true });
      for (const column of ['phone', 'secondary_phone', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone']) t.string(column);
    });
    await db.schema.createTable('lsa_leads', (t) => { t.uuid('call_log_id').unique(); });
    await db.schema.createTable('sms_log', (t) => { t.string('twilio_sid'); t.string('to_phone'); t.string('direction'); });
    await db.schema.createTable('lead_sources', (t) => {
      t.uuid('id').primary(); t.string('twilio_phone_number'); t.string('name'); t.string('source_type');
      t.string('domain'); t.string('landing_page_url'); t.boolean('is_active'); t.timestamp('updated_at', { useTz: true }); t.string('channel');
    });
    await db.schema.createTable('leads', (t) => {
      t.uuid('id').primary(); t.string('status'); t.string('twilio_call_sid'); t.uuid('customer_id'); t.timestamp('deleted_at', { useTz: true });
      t.uuid('lead_source_id'); t.string('phone'); t.string('twilio_message_sid'); t.string('first_contact_channel'); t.string('lead_type');
      t.jsonb('extracted_data'); t.timestamp('first_contact_at', { useTz: true }); t.timestamp('created_at', { useTz: true });
    });
    await db.schema.createTable('scheduled_services', (t) => {
      t.uuid('id').primary(); t.uuid('source_call_log_id'); t.string('status'); t.date('scheduled_date');
    });
    await db.schema.createTable('service_records', (t) => {
      t.uuid('id').primary(); t.uuid('scheduled_service_id');
    });
    await db.schema.createTable('invoices', (t) => {
      t.uuid('id').primary(); t.string('status'); t.uuid('scheduled_service_id'); t.uuid('service_record_id');
    });
    await db('lead_sources').insert([
      source('+19412691697', 'ZZZ custom Google placement', 'google_ads', null, true, -20),
      source('+19412691697', 'Duplicate inactive placement', 'google_ads', null, false, -1),
      source('+19412402066', 'AAA custom site placement', 'main_site', 'wavespestcontrol.com', true, -10),
      source('+19412975749', 'Waves Main Line', 'main_site', 'wavespestcontrol.com', true, -10),
    ]);
    rows = [];
    const add = (count, toPhone, offset, sourceValue = null) => {
      for (let i = 0; i < count; i += 1) {
        const sequence = offset + i;
        rows.push({ id: randomUUID(), direction: 'inbound',
          from_phone: sequence === 0 || sequence === 249 ? '+19415550101' : `+1941${String(5551000 + sequence).slice(-7)}`,
          to_phone: toPhone, source: sourceValue, twilio_call_sid: `CA${String(sequence).padStart(30, '0')}`,
          metadata: {}, created_at: new Date(month.startInstant.getTime() + sequence * 60000) });
      }
    };
    add(20, '+19412691697', 0);
    add(230, '+19412402066', 20);
    add(5, '+19412975749', 250);
    add(1, '+19995550123', 255);
    // This number is a website line today, but its server-owned call-time
    // stamp proves it was a Maps placement then. Display and SQL sort must agree.
    rows[20].metadata = { numberType: 'gbp_tracking', location: 'GBP — Sarasota' };
    // The main line is ambiguous by itself. Only the bridge's committed
    // resource-name stamp turns one call into accepted Google Ads evidence;
    // a metadata proposal without that stamp stays unknown.
    rows[250].google_ads_call_resource_name = 'customers/1/callViews/accepted';
    rows[250].metadata = { google_ads_call_bridge: { campaignName: 'Brand' } };
    rows[251].metadata = { google_ads_call_bridge: { proposedResourceName: 'customers/1/callViews/proposal' } };
    rows[252].google_ads_call_resource_name = '   ';
    // C2-10: Waves Main Line with webhook domain_tracking stamp must still sort
    // as Source unknown, never Website.
    rows[253].metadata = { numberType: 'domain_tracking', domain: 'wavespestcontrol.com', location: 'Main Line' };
    rows.push({ id: randomUUID(), direction: 'inbound', from_phone: '+19415559991', to_phone: '+19412691697',
      source: 'voice_relay_sandbox', twilio_call_sid: 'CASANDBOX', metadata: {}, created_at: new Date(month.startInstant.getTime() + 300 * 60000) });
    rows.push({ id: randomUUID(), direction: 'outbound', from_phone: '+19412691697', to_phone: '+19415559992',
      source: null, twilio_call_sid: 'CAOUTBOUND', metadata: {}, created_at: new Date(month.startInstant.getTime() + 301 * 60000) });
    await db.batchInsert('call_log', rows, 100);
  });

  afterAll(async () => {
    if (db) await db.destroy();
    if (setup) { await setup.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]); await setup.destroy(); }
  });

  function source(phone, name, type, domain, active, minutes) {
    return { id: randomUUID(), twilio_phone_number: phone, name, source_type: type, domain,
      landing_page_url: domain ? `https://${domain}` : null, is_active: active,
      updated_at: new Date(now.getTime() + minutes * 60000) };
  }

  function listQuery({ sort = 'received', order = 'desc', limit = 200, id } = {}) {
    let query = db('call_log as cl').modify((qb) => whereNotSandboxCall(qb, 'cl.source'))
      .select('cl.*', ...sourceSelectColumns(db));
    query = addSourceRegistryJoin(query, db, 'cl');
    if (id) query.where('cl.id', id);
    return applyCallListOrder(query, db, { sort, order }).limit(limit);
  }

  test('source order is global before LIMIT and follows evidence labels, not registry names', async () => {
    const ascending = await listQuery({ sort: 'source', order: 'asc' });
    expect(ascending).toHaveLength(200);
    expect(ascending.slice(0, 21).every((row) => sourceEvidence(row).kind === 'google_ads')).toBe(true);
    expect(sourceEvidence(ascending[0])).toEqual(expect.objectContaining({ detail: 'Matched call report' }));
    expect(sourceEvidence(ascending[21]).kind).toBe('google_business');
    // 'Other call' (unproven) sorts before 'Outbound call'.
    expect(ascending[27].direction).toBe('outbound');
    expect(ascending.slice(22, 27).every((row) => sourceEvidence(row).kind === 'unknown')).toBe(true);
    expect(ascending.slice(28).every((row) => sourceEvidence(row).kind === 'website')).toBe(true);
    const descending = await listQuery({ sort: 'source', order: 'desc' });
    expect(descending).toHaveLength(200);
    expect(descending.every((row) => sourceEvidence(row).kind === 'website')).toBe(true);
  });

  test('received sorting is stable before LIMIT in both directions', async () => {
    const ascending = await listQuery({ sort: 'received', order: 'asc' });
    const descending = await listQuery({ sort: 'received', order: 'desc' });
    expect(ascending[0].id).toBe(rows[0].id);
    expect(descending[0].id).toBe(rows[257].id);
    expect(ascending).toHaveLength(200);
    expect(descending).toHaveLength(200);
  });

  test('exact-id selection survives source join and duplicate registry history', async () => {
    const found = await listQuery({ id: rows[3].id, limit: 1 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: rows[3].id, _source_name: 'ZZZ custom Google placement' });
  });

  test('monthly aggregation counts every non-internal inbound once without disclosing an unmapped number', async () => {
    const result = await loadCurrentMonth(db, now);
    expect(result.total).toBe(256);
    expect(result.sources.reduce((sum, group) => sum + group.count, 0)).toBe(result.total);
    expect(result.sources.filter((group) => group.kind === 'unknown').reduce((sum, group) => sum + group.count, 0)).toBe(5);
    expect(JSON.stringify(result.sources)).not.toContain('+19995550123');
    expect(result.sources).toEqual(expect.arrayContaining([
      { segment: 'other', kind: 'google_ads', label: 'Google Ads', detail: 'ZZZ custom Google placement', count: 20 },
      { segment: 'other', kind: 'google_ads', label: 'Google Ads', detail: 'Matched call report', count: 1 },
      { segment: 'other', kind: 'google_business', label: 'Google Business Profile', detail: 'Maps listing · Sarasota', count: 1 },
      { segment: 'other', kind: 'website', label: 'Website', detail: 'Website · wavespestcontrol.com', count: 229 },
    ]));
  });

  test('caller history uses all inbound lines and date/id order, not only the selected page', async () => {
    const [decorated] = await decorateCalls(db, [rows[249]]);
    expect(decorated.caller_history).toBe('returning');
  });

  // A second month keeps these rows out of the totals above.
  describe('who called, and how they first came', () => {
    const DAY = 86400000;
    const at = (days) => new Date(Date.parse('2026-10-15T16:00:00.000Z') + days * DAY);
    const MAIN = '+19412975749';
    const GBP = '+19413521572';
    const ids = {};
    const call = (name, extra) => {
      ids[name] = randomUUID();
      return { id: ids[name], direction: 'inbound', to_phone: MAIN, twilio_call_sid: `CT${name}`, metadata: {}, created_at: at(0),
        processing_status: 'processed', duration_seconds: 120, ...extra };
    };
    const nature = (value) => ({ v2_extraction_status: 'valid', ai_extraction_enriched: { call_nature: value } });

    beforeAll(async () => {
      const linked = randomUUID();
      const deleted = randomUUID();
      await db('customers').insert([
        { id: linked, created_at: at(-9) },
        { id: randomUUID(), service_contact2_phone: '(941) 555-0201', created_at: at(-9) },
        { id: randomUUID(), phone: '9415550202', created_at: at(0.01) },
        { id: deleted, phone: '9415550203', created_at: at(-9), deleted_at: at(-1) },
      ]);
      const referral = randomUUID();
      await db('lead_sources').insert({ id: referral, name: 'Neighbor', source_type: 'referral' });
      const webEvidence = (kind, label) => ({ source_evidence: { kind, label, basis: 'Observed.' } });
      await db('leads').insert([
        { id: randomUUID(), phone: '(941) 555-0202', created_at: at(0.01) },
        { id: randomUUID(), phone: '9415550207', created_at: at(20) },
        // Began online before the call: its own proof is the origin.
        { id: randomUUID(), phone: '9415550208', twilio_call_sid: 'CTwebLead', first_contact_channel: 'form', first_contact_at: at(-2), created_at: at(-2), extracted_data: webEvidence('chatgpt', 'ChatGPT') },
        // Began with this call: evidence of a later website visit is not the origin.
        { id: randomUUID(), phone: '9415550209', twilio_call_sid: 'CTcallLead', first_contact_channel: 'call', first_contact_at: at(0), created_at: at(0), extracted_data: webEvidence('google_ads', 'Google Ads') },
        { id: randomUUID(), phone: '9415550210', twilio_call_sid: 'CTofficeLead', first_contact_channel: 'call', lead_source_id: referral, first_contact_at: at(0), created_at: at(0) },
      ]);
      await db('call_log').insert([
        call('linkedCustomer', { from_phone: '+19415550200', customer_id: linked }),
        call('contactPhone', { from_phone: '+19415550201', ...nature('new_lead') }),
        call('becameCustomer', { from_phone: '+19415550202' }),
        call('deletedCustomer', { from_phone: '+19415550203', customer_id: deleted }),
        call('spam', { from_phone: '+19415550204', invalid_reason: 'solicitor' }),
        call('vendor', { from_phone: '+19415550205', ...nature('vendor_or_partner') }),
        call('short', { from_phone: '+19415550206', processing_status: null, duration_seconds: 14 }),
        call('leadWeeksLater', { from_phone: '+19415550207' }),
        call('inProgress', { from_phone: 'anonymous', processing_status: null, duration_seconds: null }),
        call('lsa', { from_phone: '+19415550211', to_phone: '+19413187612' }),
        call('webLead', { from_phone: '+19415550208' }),
        call('callLead', { from_phone: '+19415550209' }),
        call('officeLead', { from_phone: '+19415550210' }),
        call('firstGbp', { from_phone: '+19415550212', to_phone: GBP, created_at: at(-5), metadata: { numberType: 'gbp_tracking', location: 'GBP — Venice' } }),
        call('laterMain', { from_phone: '9415550212', ...nature('new_lead') }),
        call('firstMain', { from_phone: '+19415550213', created_at: at(-5), ...nature('new_lead') }),
        call('laterGbp', { from_phone: '+19415550213', to_phone: GBP, created_at: at(-4), metadata: { numberType: 'gbp_tracking' } }),
      ]);
      await db('lsa_leads').insert({ call_log_id: ids.lsa });
    });

    const load = async () => {
      const query = db('call_log as cl').whereIn('cl.id', Object.values(ids))
        .select('cl.*', db.raw('? as sorted_label', [sourceSortExpression(db)]), ...sourceSelectColumns(db));
      return addSourceRegistryJoin(query, db);
    };

    test('each unproven call has one caller type, and the sort label is the shown label', async () => {
      const found = await load();
      expect(found).toHaveLength(Object.keys(ids).length);
      for (const row of found) expect(displayEvidence(row).label).toBe(row.sorted_label);
      const label = (name) => found.find((row) => row.id === ids[name]).sorted_label;
      expect(Object.fromEntries(Object.keys(ids).map((name) => [name, label(name)]))).toEqual({
        linkedCustomer: 'Existing customer', contactPhone: 'Existing customer', becameCustomer: 'New lead', deletedCustomer: 'Other call',
        spam: 'Spam or vendor', vendor: 'Spam or vendor', short: 'Short call, no details', leadWeeksLater: 'Other call',
        inProgress: 'Other call', lsa: 'Google LSA', webLead: 'New lead', callLead: 'New lead', officeLead: 'New lead',
        firstGbp: 'Google Business Profile', laterMain: 'New lead', firstMain: 'New lead', laterGbp: 'Google Business Profile',
      });
    });

    test('an earlier proven source is shown apart from this call, never as its proof', async () => {
      const decorated = await decorateCalls(db, await load());
      const shown = (name) => decorated.find((row) => row.id === ids[name]);
      expect(shown('laterMain').source_evidence).toMatchObject({ kind: 'unknown', label: 'New lead' });
      expect(shown('laterMain').original_source).toMatchObject({ label: 'Google Business Profile', detail: 'Maps listing · Venice' });
      expect(shown('webLead').original_source).toMatchObject({ label: 'ChatGPT' });
      expect(shown('officeLead').original_source).toMatchObject({ label: 'Referral' });
      for (const name of ['callLead', 'firstMain', 'laterGbp', 'firstGbp', 'lsa', 'short']) expect(shown(name).original_source).toBeNull();
      expect(shown('spam')).not.toHaveProperty('_caller_type');
    });

    test('the month counts every call once and gives new leads their earlier source', async () => {
      const result = await loadCurrentMonth(db, at(0));
      expect(result.total).toBe(17);
      expect(result.sources.reduce((sum, row) => sum + row.count, 0)).toBe(17);
      expect(result.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ segment: 'new_lead', label: 'ChatGPT', count: 1 }),
        expect.objectContaining({ segment: 'new_lead', label: 'Google Business Profile', detail: 'Originally · Maps listing · Venice', count: 1 }),
        expect.objectContaining({ segment: 'new_lead', label: 'Source unknown', count: 3 }),
        expect.objectContaining({ segment: 'other', label: 'Existing customer', count: 2 }),
      ]));
    });
  });

  test('detail outcomes include every explicit visit and direct-or-record invoice without cross-visit inference', async () => {
    const callId = rows[3].id;
    const visitOlder = randomUUID();
    const visitNewer = randomUUID();
    const recordOlder = randomUUID();
    const directOlder = randomUUID();
    const recordInvoice = randomUUID();
    const directNewer = randomUUID();
    await db('scheduled_services').insert([
      { id: visitOlder, source_call_log_id: callId, status: 'completed', scheduled_date: '2026-11-10' },
      { id: visitNewer, source_call_log_id: callId, status: 'pending', scheduled_date: '2026-11-20' },
    ]);
    await db('service_records').insert({ id: recordOlder, scheduled_service_id: visitOlder });
    await db('invoices').insert([
      { id: directOlder, status: 'paid', scheduled_service_id: visitOlder, service_record_id: null },
      { id: recordInvoice, status: 'sent', scheduled_service_id: null, service_record_id: recordOlder },
      // Its service record says older, but the explicit invoice link says newer and must win.
      { id: directNewer, status: 'draft', scheduled_service_id: visitNewer, service_record_id: recordOlder },
    ]);

    const related = await loadRelatedVisits(db, callId);
    expect(related.map((visit) => visit.id)).toEqual([visitNewer, visitOlder]);
    expect(related[0].invoices).toEqual([{ id: directNewer, status: 'draft' }]);
    expect(related[1].invoices).toEqual(expect.arrayContaining([
      { id: directOlder, status: 'paid' },
      { id: recordInvoice, status: 'sent' },
    ]));
    expect(related[1].invoices).toHaveLength(2);
  });
});
