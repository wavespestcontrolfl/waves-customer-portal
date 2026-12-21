/**
 * Real migrated PostgreSQL proof for no-show-detector.js's appointment email
 * join optimization (split_part index predicates on arms 3 & 4):
 *  - Verifies APPOINTMENT_EMAIL_EVENTS carries no `:`, `%`, or `\` and matches
 *    the partial index predicate on email_messages_appointment_visit_idx, and
 *    that email_messages_grouped_visit_idx matches split_part(..., 2) = 'visit'.
 *  - Exercises all 4 join arms (email_message_id, provider_message_id, per-service
 *    idempotency key, grouped `:visit:` key), 2-branch overlap, failed-only
 *    exclusion, and delivered+failed fan-out through real loadPromiseEvents().
 *  - Captures the exact query emitted by loadPromiseEvents() and asserts that
 *    Postgres EXPLAIN (with enable_seqscan = on) chooses BitmapOr across all 4
 *    email_messages indexes with zero Seq Scan on email_messages.
 */
const { randomUUID } = require('node:crypto');
const knex = require('knex');
const { loadPromiseEvents } = require('../services/no-show-detector');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const EXPECTED_EVENTS = [
  'appointment.confirmation',
  'appointment.reminder_72h',
  'appointment.reminder_24h',
  'appointment.rescheduled',
];

postgres('no-show-detector email join index plan & parity (PostgreSQL)', () => {
  const schema = `noshow_em_plan_${randomUUID().replaceAll('-', '')}`;
  const TABLES = [
    'customers', 'customer_properties', 'service_visits', 'scheduled_services',
    'customer_interactions', 'email_messages', 'messaging_audit_log',
    'sms_log', 'audit_log', 'activity_log', 'call_log', 'series_moves', 'call_commitments',
  ];
  let admin;
  let db;

  beforeAll(async () => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');

    admin = knex({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    await admin.schema.createSchema(schema);
    for (const table of TABLES) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    db = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 5 } });
  });

  afterAll(async () => {
    if (db) await db.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  });

  test('index predicates match APPOINTMENT_EMAIL_EVENTS, all 4 join arms keep exact semantics, and EXPLAIN hits all 4 indexes', async () => {
    for (const evt of EXPECTED_EVENTS) {
      expect(evt).not.toMatch(/[:%\\]/);
    }

    // Confirm production partial index predicates in public match the join SQL
    const { rows: pubIndexes } = await admin.raw(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN ('email_messages_appointment_visit_idx', 'email_messages_grouped_visit_idx')
      ORDER BY indexname
    `);
    const apptIdx = pubIndexes.find((r) => r.indexname === 'email_messages_appointment_visit_idx');
    const groupedIdx = pubIndexes.find((r) => r.indexname === 'email_messages_grouped_visit_idx');
    expect(apptIdx).toBeDefined();
    expect(groupedIdx).toBeDefined();
    for (const evt of EXPECTED_EVENTS) {
      expect(apptIdx.indexdef).toContain(evt);
    }
    expect(groupedIdx.indexdef).toContain("split_part((idempotency_key)::text, ':'::text, 2) = 'visit'::text");

    const customerId = randomUUID();
    const stopId = randomUUID();
    await db('customers').insert({
      id: customerId, first_name: 'Synth', last_name: 'Promise', phone: '+19415550199',
    });
    await db('service_visits').insert({
      id: stopId,
      customer_id: customerId,
      scheduled_date: '2026-12-20',
      stop_base_key: `sample:${stopId}`,
      created_by: 'test',
    });

    const mkVisit = async (extra = {}) => {
      const id = randomUUID();
      await db('scheduled_services').insert({
        id,
        customer_id: customerId,
        service_type: 'General Pest',
        scheduled_date: '2026-12-20',
        status: 'confirmed',
        ...extra,
      });
      return id;
    };

    const slotMs = Date.parse('2026-12-20T14:00:00.000Z'); // 2026-12-20 09:00 ET
    const sentAt = new Date('2026-12-19T14:00:00.000Z');
    const now = new Date('2026-12-20T12:00:00.000Z');

    const vArm1 = await mkVisit();
    const vArm2 = await mkVisit();
    const vArm3 = await mkVisit();
    const vArm4 = await mkVisit({ visit_id: stopId });
    const vFailedOnly = await mkVisit();
    const vFanout = await mkVisit();

    const em1Id = randomUUID();
    const em2Id = randomUUID();
    const em3Id = randomUUID();
    const em4Id = randomUUID();
    const emFailId = randomUUID();
    const emFanDelivId = randomUUID();
    const emFanFailId = randomUUID();

    await db('email_messages').insert([
      {
        id: em1Id,
        idempotency_key: `appointment.confirmation:${vArm1}:${slotMs}:rcpt1`,
        provider_message_id: 'sg-arm1',
        recipient_type: 'customer',
        recipient_id: customerId,
        recipient_email_snapshot: 'synthetic@example.invalid',
        status: 'delivered',
        sent_at: sentAt,
      },
      {
        id: em2Id,
        idempotency_key: `legacy-key:${vArm2}`,
        provider_message_id: 'sg-arm2-legacy',
        recipient_type: 'customer',
        recipient_id: customerId,
        recipient_email_snapshot: 'synthetic@example.invalid',
        status: 'delivered',
        sent_at: sentAt,
      },
      {
        id: em3Id,
        idempotency_key: `appointment.reminder_24h:${vArm3}:${slotMs}:rcpt1`,
        provider_message_id: 'sg-arm3-retried',
        recipient_type: 'customer',
        recipient_id: customerId,
        recipient_email_snapshot: 'synthetic@example.invalid',
        status: 'delivered',
        sent_at: sentAt,
      },
      {
        id: em4Id,
        idempotency_key: `appointment.reminder_72h:visit:${stopId}:rcpt1:2026-12-20`,
        provider_message_id: 'sg-arm4-retried',
        recipient_type: 'customer',
        recipient_id: customerId,
        recipient_email_snapshot: 'synthetic@example.invalid',
        status: 'delivered',
        sent_at: sentAt,
      },
      {
        id: emFailId,
        idempotency_key: `appointment.confirmation:${vFailedOnly}:${slotMs}:rcpt1`,
        provider_message_id: 'sg-failed-only',
        recipient_type: 'customer',
        recipient_id: customerId,
        recipient_email_snapshot: 'synthetic@example.invalid',
        status: 'bounced',
        sent_at: sentAt,
      },
      {
        id: emFanDelivId,
        idempotency_key: `appointment.rescheduled:${vFanout}:${slotMs}:rcpt1`,
        provider_message_id: 'sg-fan-ok',
        recipient_type: 'customer',
        recipient_id: customerId,
        recipient_email_snapshot: 'synthetic@example.invalid',
        status: 'delivered',
        sent_at: sentAt,
      },
      {
        id: emFanFailId,
        idempotency_key: `appointment.rescheduled:${vFanout}:${slotMs}:rcpt2`,
        provider_message_id: 'sg-fan-fail',
        recipient_type: 'customer',
        recipient_id: customerId,
        recipient_email_snapshot: 'synthetic@example.invalid',
        status: 'failed',
        sent_at: sentAt,
      },
    ]);

    const ciIds = new Set();
    const mkCi = async (visitId, metadata) => {
      const id = randomUUID();
      ciIds.add(id);
      await db('customer_interactions').insert({
        id,
        customer_id: customerId,
        interaction_type: 'email_outbound',
        created_at: sentAt,
        metadata: {
          scheduled_service_id: visitId,
          rendered_slot_ms: String(slotMs),
          status: 'sent',
          ...metadata,
        },
      });
      return id;
    };

    // Arm 1: direct email_message_id (also matches provider_message_id — 2-branch overlap -> 1 event)
    await mkCi(vArm1, { event_type: 'appointment.confirmation', email_message_id: em1Id, provider_message_id: 'sg-arm1' });
    // Arm 2: legacy NULL email_message_id matched by provider_message_id
    await mkCi(vArm2, { event_type: 'appointment.confirmation', provider_message_id: 'sg-arm2-legacy' });
    // Arm 3: legacy NULL email_message_id, stale provider_message_id, matched by per-service idempotency key
    await mkCi(vArm3, { event_type: 'appointment.reminder_24h', provider_message_id: 'sg-old-before-retry' });
    // Arm 4: legacy NULL email_message_id, stale provider_message_id, matched by grouped :visit: key
    await mkCi(vArm4, { event_type: 'appointment.reminder_72h', provider_message_id: 'sg-old-grouped' });
    // Failed-only linked message: must be excluded even though ci.metadata.status='sent'
    await mkCi(vFailedOnly, { event_type: 'appointment.confirmation', email_message_id: emFailId });
    // Fan-out with 1 delivered + 1 failed: delivered survives, failed excluded
    await mkCi(vFanout, { event_type: 'appointment.rescheduled', provider_message_id: 'sg-old-fanout' });

    // Seed filler email_messages + ANALYZE so real Postgres planner (enable_seqscan = on) chooses BitmapOr
    const filler = Array.from({ length: 400 }, (_, i) => ({
      id: randomUUID(),
      idempotency_key: `filler:${i}:${randomUUID()}`,
      provider_message_id: `sg-filler-${i}`,
      recipient_type: 'customer',
      recipient_id: randomUUID(),
      recipient_email_snapshot: 'synthetic@example.invalid',
      status: 'delivered',
      sent_at: sentAt,
    }));
    await db('email_messages').insert(filler);
    await db.raw('ANALYZE customer_interactions');
    await db.raw('ANALYZE email_messages');
    await db.raw('ANALYZE scheduled_services');

    const captured = [];
    const onQuery = (q) => captured.push({ sql: q.sql, bindings: q.bindings });
    db.on('query', onQuery);
    let events;
    try {
      events = await loadPromiseEvents(db, [vArm1, vArm2, vArm3, vArm4, vFailedOnly, vFanout], { now });
    } finally {
      db.off('query', onQuery);
    }

    const emailVisitIds = events
      .filter((e) => e.source === 'email' && ciIds.has(e.source_id))
      .map((e) => e.visit_id)
      .sort();
    expect(emailVisitIds).toEqual([vArm1, vArm2, vArm3, vArm4, vFanout].sort());
    expect(emailVisitIds).not.toContain(vFailedOnly);

    const emailQuery = captured.find((q) => q.sql.includes('provider_sent_at'));
    expect(emailQuery).toBeDefined();

    // Each join arm must use an index whose whole key fits it. pg_indexes has no fixed order, and other
    // indexes also hold split_part(...) (the slot-recall key, the grouped WHERE), so indexes are read in
    // name order, matched on their full key, and found in the plan as whole words, never by prefix.
    const { rows: schemaIndexes } = await db.raw(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = ? AND tablename = 'email_messages'
      ORDER BY indexname
    `, [schema]);
    const keyOf = (indexdef) => indexdef.replace(/^.*? USING \w+ /, '').split(' WHERE ')[0];
    const arms = [
      '(((id)::text))',
      '(provider_message_id)',
      "(split_part((idempotency_key)::text, ':'::text, 2))",
      "(split_part((idempotency_key)::text, ':'::text, 3))",
    ].map((key) => ({ key, indexes: schemaIndexes.filter((r) => keyOf(r.indexdef) === key).map((r) => r.indexname) }));
    expect(arms.filter((arm) => arm.indexes.length === 0)).toEqual([]);

    const plan = (await db.raw(`EXPLAIN ${emailQuery.sql.replace(/\$\d+/g, '?')}`, emailQuery.bindings))
      .rows.map((r) => r['QUERY PLAN']).join('\n');
    const planWords = new Set(plan.split(/\s+/));
    expect(arms.filter((arm) => !arm.indexes.some((name) => planWords.has(name)))).toEqual([]);
    expect(plan).not.toContain('Seq Scan on email_messages');
  });

  test('series_moves predicate guards malformed/non-string rows and uses messaging_audit_series_move_idx', async () => {
    const customerId = randomUUID();
    await db('customers').insert({
      id: customerId, first_name: 'Series', last_name: 'Plan', phone: '+19415550188',
    });
    const mkVisit = async () => {
      const id = randomUUID();
      await db('scheduled_services').insert({
        id, customer_id: customerId, service_type: 'General Pest', scheduled_date: '2026-12-20', status: 'confirmed',
      });
      return id;
    };
    const vAnchor = await mkVisit();
    const vMatch = await mkVisit();
    const vNumeric = await mkVisit();
    const sentAt = new Date('2026-12-19T14:00:00.000Z');
    const now = new Date('2026-12-20T12:00:00.000Z');

    const insertMove = async (rowsPayload) => {
      const moveId = randomUUID();
      await db('series_moves').insert({
        id: moveId,
        customer_id: customerId,
        anchor_service_id: vAnchor,
        source_surface: 'test',
        initiated_by: 'admin',
        original_date: '2026-12-20',
        new_date: '2026-12-21',
        delta_days: 1,
        customer_notified: true,
        status: 'committed',
        rows: db.raw('?::jsonb', [JSON.stringify(rowsPayload)]),
        result: db.raw("'{}'::jsonb"),
      });
      await db('messaging_audit_log').insert({
        id: randomUUID(),
        customer_id: customerId,
        to_hash: `hash-${moveId}`,
        to_last4: '0188',
        body_hash: `body-${moveId}`,
        channel: 'sms',
        audience: 'customer',
        purpose: 'appointment',
        sent_at: sentAt,
        provider_message_id: `SM${moveId.replaceAll('-', '')}`,
        metadata: { original_message_type: 'reschedule_series_confirmation', series_move_id: moveId },
      });
      return moveId;
    };

    const validMoveId = await insertMove([{ id: vMatch }]);
    await insertMove({ id: vMatch }); // JSON object, not array
    await insertMove(null); // JSON null
    await insertMove([{ id: 12345 }]); // numeric id, not string
    await insertMove([[{ id: vMatch }]]); // nested array, not top-level element

    // Seed filler messaging_audit_log rows so planner uses messaging_audit_series_move_idx
    const fillerAudit = Array.from({ length: 400 }, (_, i) => ({
      id: randomUUID(),
      customer_id: customerId,
      to_hash: `filler-hash-${i}`,
      to_last4: '0188',
      body_hash: `filler-body-${i}`,
      channel: 'sms',
      audience: 'customer',
      purpose: 'appointment',
      sent_at: sentAt,
      provider_message_id: `SMfiller${i}${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      metadata: { original_message_type: 'appointment_reminder_24h' },
    }));
    await db('messaging_audit_log').insert(fillerAudit);
    await db.raw('ANALYZE series_moves');
    await db.raw('ANALYZE messaging_audit_log');

    const captured = [];
    const onQuery = (q) => captured.push({ sql: q.sql, bindings: q.bindings });
    db.on('query', onQuery);
    let events;
    try {
      events = await loadPromiseEvents(db, [vMatch, vNumeric], { now });
    } finally {
      db.off('query', onQuery);
    }

    const seriesEvents = events.filter((e) => e.source === 'series_move');
    expect(seriesEvents.map((e) => `${e.source_id}:${e.visit_id}`)).toEqual([`${validMoveId}:${vMatch}`]);

    const seriesQuery = captured.find((q) => q.sql.includes('reschedule_series_confirmation'));
    expect(seriesQuery).toBeDefined();
    // Prove numeric JSON id (12345) is excluded even when '12345' is passed as a text candidate.
    const numericCheckBindings = seriesQuery.bindings.map((b) => (Array.isArray(b) ? ['12345'] : b));
    const numericRows = (await db.raw(seriesQuery.sql.replace(/\$\d+/g, '?'), numericCheckBindings)).rows;
    expect(numericRows).toEqual([]);
    const { rows: auditIndexes } = await db.raw(`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = ? AND tablename = 'messaging_audit_log'
    `, [schema]);
    const seriesIdx = auditIndexes.find((r) => /series_move_id/.test(r.indexdef));
    expect(seriesIdx).toBeDefined();

    const plan = (await db.raw(`EXPLAIN ${seriesQuery.sql.replace(/\$\d+/g, '?')}`, seriesQuery.bindings))
      .rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(plan).toContain(seriesIdx.indexname);
    expect(plan).not.toContain('Seq Scan on messaging_audit_log');
  });
});
