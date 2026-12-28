/** Transaction proof against an explicitly selected synthetic QA database. */
jest.mock('../models/db', () => {
  const conn = (...args) => mockPg(...args);
  conn.transaction = (...args) => mockPg.transaction(...args);
  conn.raw = (...args) => mockPg.raw(...args);
  return conn;
});
jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn((name, work) => work()) }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(),
  // The real done writer: a system close is done, not just read (read is not done).
  _private: {
    doneColumns: (...args) => jest.requireActual('../services/notification-service')._private.doneColumns(...args),
    openToCloser: (...args) => jest.requireActual('../services/notification-service')._private.openToCloser(...args),
    get DONE_CLEARED() { return jest.requireActual('../services/notification-service')._private.DONE_CLEARED; },
  },
}));

const knex = require('knex');
const { randomUUID } = require('node:crypto');
const { recordMessageOperations, loadMessageContext, runSmsOperationalActions, replaySmsProfile, refreshSmsCommitments, listSmsCommitments, applySmsCommitmentUpdate, closeSmsCommitmentAlerts, settleCommitmentsForDoneAlert } = require('../services/sms-operational-actions');
const numbers = require('../config/twilio-numbers');
const { dispatchWithFallback } = require('../services/llm/call');
const { loadSmsFulfillmentEvidence, admissibleWitness, replyFulfillment, groundFulfillment, verifySmsFulfillment, revalidateSmsFulfillment, fulfillmentFingerprint, FULFILLMENT_POLICY } = require('../services/sms-commitment-fulfillment');
const NotificationService = require('../services/notification-service');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const migration = require('../models/migrations/20260906000001_sms_operational_actions');
const replayMigration = require('../models/migrations/20260907000021_sms_replay_contact_preference');
const irrigationRevisionMigration = require('../models/migrations/20260907000020_property_irrigation_revision');
const { listOpenCommitments } = require('../services/call-commitments');
const connection = process.env.SMS_OPERATIONS_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `sms_commitments_${randomUUID().replaceAll('-', '')}`;
const TABLES = ['customers', 'customer_properties', 'property_preferences', 'sms_log', 'call_log',
  'call_commitments', 'data_hygiene_source_extractions', 'data_hygiene_proposals', 'data_hygiene_sensitive_vault',
  'conversations', 'messages', 'notifications', 'audit_log',
  'emails', 'email_messages', 'estimates', 'estimate_deposits', 'invoices', 'payments', 'payment_methods', 'payers', 'setup_fee_claims', 'annual_prepay_terms', 'scheduled_services', 'service_requests', 'job_status_history', 'reschedule_log', 'system_settings', 'leads', 'messaging_audit_log'];
let mockPg;
let admin;
// A property the customer no longer has: with it on file their scoped asks
// rest on a payment's explicit links, never on the only-property rule.
const giveFormerProperty = (customerId) => mockPg('customer_properties').insert({ id: randomUUID(), customer_id: customerId,
  address_line1: '300 Former Lane', city: 'Sarasota', zip: '34236', active: false });
let message;
let result;
let context;
jest.setTimeout(60000);

postgres('SMS commitments on PostgreSQL', () => {
  beforeAll(async () => {
    if (!/^\/(waves_test|waves_qa_[a-f0-9]+)$/.test(new URL(connection).pathname)) {
      throw new Error('Use an explicitly selected synthetic Waves QA database');
    }
    process.env.DATA_HYGIENE_VAULT_KEY = 'sms-operations-synthetic-key';
    admin = knex({ client: 'pg', connection });
    await admin.schema.createSchema(schema);
    mockPg = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 5 } });
    await admin.raw('CREATE FUNCTION ??.pgp_sym_encrypt(text, text) RETURNS bytea LANGUAGE sql AS $$ SELECT public.pgp_sym_encrypt($1, $2) $$', [schema]);
    await admin.raw('CREATE FUNCTION ??.pgp_sym_decrypt(bytea, text) RETURNS text LANGUAGE sql AS $$ SELECT public.pgp_sym_decrypt($1, $2) $$', [schema]);
    // Clone the MIGRATED schema, never application records. This catches real
    // column/type/CHECK drift; no simplified hand-written table definitions.
    for (const table of TABLES) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    await irrigationRevisionMigration.up(mockPg);
    await mockPg.transaction((trx) => replayMigration.up(trx));
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    NotificationService.notifyAdmin.mockResolvedValue({ id: randomUUID() });
    for (const table of TABLES) await mockPg(table).delete();
    process.env.GATE_SMS_OPERATIONAL_ACTIONS = 'true';
    process.env.GATE_SMS_COMMITMENT_FOLLOWUP = 'true';
    const customerId = randomUUID();
    const propertyId = randomUUID();
    await mockPg('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550101', address_line1: '100 Example Lane', city: 'Sarasota', zip: '34236' });
    await mockPg('customer_properties').insert({ id: propertyId, customer_id: customerId, is_primary: true,
      address_line1: '100 Example Lane', city: 'Sarasota', zip: '34236', active: true });
    message = { id: randomUUID(), customer_id: customerId, direction: 'inbound',
      message_body: 'The controller is beside the garage. Please send the estimate.',
      from_phone: '+12025550101', to_phone: numbers.locations.parrish.number, created_at: new Date(), status: 'received' };
    process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE = new Date(message.created_at.getTime() - 1000).toISOString();
    await mockPg('sms_log').insert(message);
    result = { dropped: 0, facts: [{ field: 'irrigation_controller_location', value: 'The controller is beside the garage',
      quote: 'The controller is beside the garage', duration: 'durable', property_id: propertyId }],
    obligations: [{ party: 'waves', kind: 'send_estimate', description: 'send the estimate',
      quote: 'Please send the estimate', basis: 'request', property_id: propertyId, due_text: null, due_at: null }] };
    context = await loadMessageContext(mockPg, message);
  });
  afterAll(async () => {
    delete process.env.GATE_SMS_OPERATIONAL_ACTIONS;
    delete process.env.DATA_HYGIENE_VAULT_KEY;
    delete process.env.GATE_SMS_COMMITMENT_FOLLOWUP;
    delete process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE;
    if (mockPg) await mockPg.destroy();
    if (admin) { await admin.schema.dropSchemaIfExists(schema, true); await admin.destroy(); }
  });

  

  test('automated manual messages neither reach extraction nor starve a customer request', async () => {
    const automated = Array.from({ length: 30 }, () => ({ ...message, id: randomUUID(),
      direction: 'outbound', message_type: 'manual', admin_user_id: null,
      message_body: "No problem. We'll give you a call shortly.",
      from_phone: message.to_phone, to_phone: message.from_phone, status: 'sent',
      created_at: new Date(message.created_at.getTime() - 500) }));
    await mockPg('sms_log').insert(automated);
    const extract = jest.fn(async () => ({ facts: [], obligations: [], dropped: 0 }));
    expect(await runSmsOperationalActions({ conn: mockPg, extract })).toMatchObject({ processed: 1, failed: 0 });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0][0].message.id).toBe(message.id);
    expect(await mockPg('call_commitments')).toEqual([]);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test.each(['failed', 'pre-activation', 'automated'])('thirty %s scheduled deliveries cannot starve new inbound capture', async (reason) => {
    const queues = Array.from({ length: 30 }, () => ({ ...message, id: randomUUID(),
      direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', message_body: 'I will call with an update.',
      from_phone: message.to_phone, to_phone: message.from_phone, status: 'sent',
      created_at: new Date(message.created_at.getTime() - 500), scheduled_for: new Date(message.created_at.getTime() - 600) }));
    const deliveries = queues.map((queue) => ({ ...queue, id: randomUUID(), scheduled_for: null,
      admin_user_id: reason === 'automated' ? null : queue.admin_user_id,
      status: reason === 'failed' ? 'undelivered' : 'sent', metadata: { scheduled_sms_log_id: queue.id },
      created_at: new Date(message.created_at.getTime() - (reason === 'pre-activation' ? 2000 : 550)) }));
    await mockPg('sms_log').insert([...queues, ...deliveries]);
    const extract = jest.fn(async () => ({ facts: [], obligations: [], dropped: 0 }));
    expect(await runSmsOperationalActions({ conn: mockPg, extract, now: new Date(message.created_at.getTime() + 1000) }))
      .toMatchObject({ processed: 1, failed: 0 });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0][0].message.id).toBe(message.id);
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    // A later successful delivery becomes eligible without deleting receipts.
    if (reason === 'failed') {
      await mockPg('sms_log').where({ id: deliveries[0].id }).update({ status: 'delivered' });
      expect(await runSmsOperationalActions({ conn: mockPg, extract, now: new Date(message.created_at.getTime() + 1000) }))
        .toMatchObject({ processed: 1, failed: 0 });
      expect(extract.mock.calls[1][0].message.id).toBe(queues[0].id);
    }
  });

  test('the locked writer retains a multiple-property request without assigning a model-selected property', async () => {
    await mockPg('customer_properties').insert({ id: randomUUID(), customer_id: message.customer_id,
      address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236', active: true });
    await recordMessageOperations(mockPg, message, result, context);
    const commitment = await mockPg('call_commitments').first();
    expect(commitment.sms_context).toMatchObject({ property_id: null, property_ambiguous: true });
    expect(commitment.evidence[0].quote).toBe(result.obligations[0].quote);
    expect(await listSmsCommitments(mockPg, { customerId: message.customer_id })).toHaveLength(1);
  });

  test.each([false, true])('profile replay with commitment capture enabled never records obligations (execute=%s)', async (execute) => {
    await mockPg('sms_log').where({ id: message.id }).update({ operational_analysis: { version: 'previous' } });
    const extract = jest.fn(async (input) => {
      expect(input.captureCommitments).toBe(false);
      return result; // Even a provider returning obligations cannot extend replay's scope.
    });
    const args = { conn: mockPg, smsLogId: message.id, extract };
    const preview = await replaySmsProfile(args);
    expect(execute ? await replaySmsProfile({ ...args, execute: true, previewHash: preview.preview_hash }) : preview)
      .toMatchObject({ recorded: 0, applied: 0, proposed: 1 });
    expect(extract).toHaveBeenCalledTimes(execute ? 2 : 1);
    expect(await mockPg('call_commitments')).toHaveLength(0);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(execute ? 1 : 0);
    expect(await mockPg('property_preferences')).toHaveLength(0);
  });

  test('profile replay excludes outbound promises even while commitment capture is enabled', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({
      direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone,
      message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'sent', operational_analysis: { version: 'previous' },
    });
    const extract = jest.fn();
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, extract }))
      .toEqual({ skipped: 'source_unavailable' });
    expect(extract).not.toHaveBeenCalled();
    expect(await mockPg('call_commitments')).toHaveLength(0);
  });

  test.each([
    'We do not have an irrigation system.', "We don't have sprinklers.",
    'There is no controller here.', 'The irrigation system was removed.',
    'Maybe this house has irrigation.',
  ])('an uncertain irrigation report cannot enable a system: %s', async (quote) => {
    await mockPg('property_preferences').insert({ customer_id: message.customer_id, irrigation_system: false });
    context = await loadMessageContext(mockPg, message);
    message.message_body = quote;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: quote });
    result.facts = [{ field: 'irrigation_issues', quote, value: quote,
      property_id: context.properties[0].id, duration: 'durable' }];
    await recordMessageOperations(mockPg, message, result, context);
    expect((await mockPg('property_preferences').first()).irrigation_system).toBe(false);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('irrigation_needs_review');
    expect(NotificationService.notifyAdmin).toHaveBeenCalled();
  });

  

  test.each([
    'We do not have any pets.', "We don't have a dog anymore.", 'No pets.',
    'Our dog passed away.', 'Not sure whether the cat will be out.',
  ])('a negated or uncertain pet report cannot become a pet alert: %s', async (quote) => {
    message.message_body = quote;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: quote });
    result.facts = [{ field: 'pet_details', quote, value: quote, property_id: context.properties[0].id, duration: 'durable' }];
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('pet_needs_review');
    expect(NotificationService.notifyAdmin).toHaveBeenCalled();
  });

  

  test('access-code audits contain only ids and field provenance', async () => {
    message.message_body = 'Lockbox code is #0123';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    result.facts = [{ field: 'lockbox_code', value: '#0123', quote: message.message_body,
      duration: 'durable', property_id: context.properties[0].id }];
    await recordMessageOperations(mockPg, message, result, context);
    const audit = await mockPg('audit_log').where({ action: 'sms.property_preference.updated' }).first();
    expect(Object.keys(audit.metadata).sort()).toEqual([
      'customer_id', 'extractor_version', 'field', 'property_id', 'sms_log_id',
    ]);
    expect(JSON.stringify(audit)).not.toContain('#0123');
  });

  test('temporary source qualifiers prevent permanent writes despite durable model output', async () => {
    message.message_body = `For tomorrow only. ${message.message_body}`;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('temporary_instruction');
    // Codex #4816 r27: labelled durable, held back only by wording that
    // cannot be tied to the fact — staff review it. R4 silence covers facts
    // the extractor itself labels temporary or visit-only.
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('an excluded source type discovered under lock cannot update the profile', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ message_type: 'opt_out' });
    expect(await recordMessageOperations(mockPg, message, result, context)).toEqual({ skipped: 'source_changed' });
    expect(await mockPg('property_preferences')).toEqual([]);
    expect((await mockPg('sms_log').first()).operational_analysis).toBeNull();
  });

  test('intake does not hold SMS while waiting for a merge-owned customer lock', async () => {
    const merge = await mockPg.transaction();
    let signal;
    const waitingForCustomer = new Promise((resolve) => { signal = resolve; });
    const onQuery = (query) => {
      if (/from "customers".*for update/.test(query.sql)) signal();
    };
    let worker;
    try {
      await merge('customers').where({ id: message.customer_id }).forUpdate().first();
      mockPg.on('query', onQuery);
      worker = recordMessageOperations(mockPg, message, result, context);
      await waitingForCustomer;
      // executeMerge owns customers before it repoints sms_log FKs. The
      // worker must not block this child lock while awaiting the customer.
      await merge('sms_log').where({ id: message.id }).forUpdate().noWait().first();
      await merge('sms_log').where({ id: message.id }).update({ customer_id: null });
      await merge.commit();
      expect(await worker).toEqual({ skipped: 'source_changed' });
      expect(await mockPg('property_preferences')).toHaveLength(0);
    } finally {
      mockPg.removeListener('query', onQuery);
      if (!merge.isCompleted()) await merge.rollback();
      if (worker) await worker;
    }
  });

  test.each(['provider-first', 'queue-first', 'missing-provider'])(
    'one scheduled promise creates one obligation and bell with %s', async (order) => {
      await mockPg('sms_log').where({ id: message.id }).update({ operational_analysis: { version: 'already-analyzed' } });
      const queue = { ...message, id: randomUUID(), direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104',
        message_body: 'I will call tomorrow at 10 AM.', from_phone: message.to_phone, to_phone: message.from_phone,
        created_at: new Date(message.created_at.getTime() - 600), scheduled_for: new Date(message.created_at.getTime() - 800),
        status: order === 'provider-first' ? 'sending' : 'sent' };
      const provider = { ...queue, id: randomUUID(), scheduled_for: null, status: 'sent',
        created_at: new Date(message.created_at.getTime() - 500), metadata: { scheduled_sms_log_id: queue.id } };
      await mockPg('sms_log').insert(queue);
      const due = require('../utils/datetime-et').parseQuotedETDeadline('tomorrow at 10 AM', queue.created_at);
      const extracted = { facts: [], dropped: 0, obligations: [{ party: 'waves', kind: 'callback', description: 'call',
        quote: queue.message_body, basis: 'promise', property_id: context.properties[0].id,
        due_text: 'tomorrow at 10 AM', due_at: due.toISOString() }] };
      const extract = jest.fn(async () => extracted);
      const run = () => runSmsOperationalActions({ conn: mockPg, extract });
      if (order === 'provider-first') {
        await mockPg('sms_log').insert(provider);
        await run();
        expect(extract).not.toHaveBeenCalled();
        await mockPg('sms_log').where({ id: queue.id }).update({ status: 'sent' });
      } else if (order === 'queue-first') {
        await run();
        await mockPg('sms_log').insert(provider);
      }
      await run(); await run();
      expect(extract).toHaveBeenCalledTimes(1);
      expect(extract.mock.calls[0][0].message.id).toBe(queue.id);
      expect(extract.mock.calls[0][0].message).not.toHaveProperty('metadata');
      const rows = await mockPg('call_commitments');
      expect(rows).toHaveLength(1);
      expect(rows[0].sms_log_id).toBe(queue.id);
      expect(await mockPg('data_hygiene_source_extractions').whereIn('source_id', [queue.id, provider.id])).toHaveLength(1);
      // A direct caller cannot bypass the same canonical-source guard under lock.
      if (order !== 'missing-provider') {
        expect(await recordMessageOperations(mockPg, provider, extracted, await loadMessageContext(mockPg, provider)))
          .toEqual({ skipped: 'source_changed' });
      }
      NotificationService.notifyAdmin.mockClear();
      await refreshSmsCommitments({ conn: mockPg, now: new Date(due.getTime() + 1000), verify: async () => ({ verdict: 'open' }) });
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata).toMatchObject({ sms_log_id: queue.id, commitment_id: rows[0].id });
    },
  );

  test('a recovered queue uses actual delivery time and endpoints with one canonical source id', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ operational_analysis: { version: 'already-analyzed' } });
    const sentAt = new Date(message.created_at.getTime() - 86400000);
    process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE = new Date(sentAt.getTime() - 1000).toISOString();
    const queue = { ...message, id: randomUUID(), direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104',
      message_body: 'Queued template.', from_phone: numbers.locations.bradenton.number, to_phone: '+12025550199',
      scheduled_for: sentAt, status: 'sent' };
    const provider = { ...queue, id: randomUUID(), message_body: 'I will call tomorrow at 10 AM.',
      from_phone: message.to_phone, to_phone: message.from_phone, created_at: sentAt, scheduled_for: null,
      metadata: { scheduled_sms_log_id: queue.id } };
    await mockPg('sms_log').insert([queue, provider]);
    const extract = jest.fn(async (matched) => {
      expect(matched.message).toMatchObject({ id: queue.id, created_at: sentAt, message_body: provider.message_body,
        from_phone: provider.from_phone, to_phone: provider.to_phone });
      return require('../services/sms-operational-extractor').groundExtraction({ facts: [], additional_properties: [], obligations: [{
        party: 'waves', kind: 'callback', description: 'call', quote: provider.message_body, basis: 'promise', promise_firm: true, due_date: null, answered_by_payment: false,
        property_id: context.properties[0].id, due_text: 'tomorrow at 10 AM', due_at: null,
      }] }, matched);
    });
    await runSmsOperationalActions({ conn: mockPg, extract });
    expect(extract).toHaveBeenCalledTimes(1);
    const row = await mockPg('call_commitments').first();
    const due = require('../utils/datetime-et').parseQuotedETDeadline('tomorrow at 10 AM', sentAt);
    expect(row.sms_log_id).toBe(queue.id);
    expect(row.due_at).toEqual(due);
    expect(new Date(row.sms_context.source_at)).toEqual(sentAt);
  });

  test('post-activation queue recovery never imports a message sent before activation', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ operational_analysis: { version: 'already-analyzed' } });
    const queue = { ...message, id: randomUUID(), direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104',
      from_phone: message.to_phone, to_phone: message.from_phone, scheduled_for: new Date(), status: 'sent' };
    const provider = { ...queue, id: randomUUID(), created_at: new Date(message.created_at.getTime() - 86400000),
      scheduled_for: null, metadata: { scheduled_sms_log_id: queue.id } };
    await mockPg('sms_log').insert([queue, provider]);
    const extract = jest.fn();
    await runSmsOperationalActions({ conn: mockPg, extract });
    expect(extract).not.toHaveBeenCalled();
    const matched = await loadMessageContext(mockPg, queue);
    expect(await recordMessageOperations(mockPg, matched.message, result, matched)).toEqual({ skipped: 'outside_activation_window' });
    expect(await mockPg('call_commitments')).toHaveLength(0);
  });

  test('separate scheduled sends with identical text keep separate obligations', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ operational_analysis: { version: 'already-analyzed' } });
    const rows = [1, 2].map(() => ({ ...message, id: randomUUID(), direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104',
      message_body: 'I will call.', from_phone: message.to_phone, to_phone: message.from_phone,
      created_at: new Date(message.created_at.getTime() - 600), scheduled_for: new Date(message.created_at.getTime() - 800), status: 'sent' }));
    await mockPg('sms_log').insert(rows);
    const extract = async () => ({ facts: [], dropped: 0, obligations: [{ party: 'waves', kind: 'callback', description: 'call',
      quote: 'I will call.', basis: 'promise', property_id: context.properties[0].id, due_text: null, due_at: null }] });
    await runSmsOperationalActions({ conn: mockPg, extract });
    expect(await mockPg('call_commitments')).toHaveLength(2);
  });

  test.each(['failed', 'undelivered'])('a queued source cannot hide its %s provider delivery', async (status) => {
    message = { ...message, direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'sent',
      from_phone: message.to_phone, to_phone: message.from_phone, scheduled_for: new Date() };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    const provider = { ...message, id: randomUUID(), scheduled_for: null, status, metadata: { scheduled_sms_log_id: message.id } };
    await mockPg('sms_log').insert(provider);
    const extract = jest.fn();
    expect(await runSmsOperationalActions({ conn: mockPg, extract })).toMatchObject({ processed: 0, skipped: 0 });
    expect(extract).not.toHaveBeenCalled();
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(0);
    context = await loadMessageContext(mockPg, message);
    expect(await recordMessageOperations(mockPg, message, result, context)).toEqual({ skipped: 'source_changed' });
    expect(await mockPg('call_commitments')).toHaveLength(0);
  });

  test('a later provider failure preserves the one already captured scheduled promise', async () => {
    message = { ...message, direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'sent',
      from_phone: message.to_phone, to_phone: message.from_phone, scheduled_for: new Date() };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    const provider = { ...message, id: randomUUID(), scheduled_for: null, metadata: { scheduled_sms_log_id: message.id } };
    await mockPg('sms_log').insert(provider);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    await recordMessageOperations(mockPg, context.message, result, context);
    await mockPg('sms_log').where({ id: provider.id }).update({ status: 'undelivered' });
    const rows = await listSmsCommitments(mockPg, { customerId: message.customer_id });
    expect(rows).toHaveLength(1);
    await applySmsCommitmentUpdate(mockPg, rows[0].id, { customerId: message.customer_id, action: 'dismiss', reviewedBy: randomUUID() });
    expect(await mockPg('call_commitments').first()).toMatchObject({ status: 'dismissed' });
  });

  test('profile-only processing does not call a provider for human outbound SMS', async () => {
    delete process.env.GATE_SMS_COMMITMENT_FOLLOWUP;
    await mockPg('sms_log').where({ id: message.id }).update({ direction: 'outbound',
      from_phone: numbers.locations.parrish.number, to_phone: '+12025550101',
      message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered' });
    const extract = jest.fn();
    await runSmsOperationalActions({ conn: mockPg, extract });
    expect(extract).not.toHaveBeenCalled();
    expect(await mockPg('data_hygiene_source_extractions').first()).toMatchObject({ status: 'no_fields' });
  });

  test('concurrent retries commit one profile proposal, obligation and extraction receipt', async () => {
    await Promise.all([
      recordMessageOperations(mockPg, message, result, context),
      recordMessageOperations(mockPg, message, result, context),
    ]);
    expect(await mockPg('call_commitments')).toHaveLength(1);
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    expect(await mockPg('audit_log')).toHaveLength(0);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('proposed');
    // Existing Owed/call readers remain call-scoped. No new portal queue.
    expect(await listOpenCommitments(mockPg)).toEqual([]);
  });

  test('media metadata never reaches the extraction prompt', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ metadata: JSON.stringify({
      media: [{ url: 'https://api.twilio.com/2010-04-01/Accounts/AC0/Messages/MM0/Media/ME0', key: 'sms-media/abc.jpg' }],
    }) });
    const extract = jest.fn().mockResolvedValue({ obligations: [], facts: [], dropped: 0 });
    await runSmsOperationalActions({ conn: mockPg, extract });
    expect(extract).toHaveBeenCalledTimes(1);
    const { message: current, history } = extract.mock.calls[0][0];
    expect(current).not.toHaveProperty('metadata');
    expect(JSON.stringify([current, ...history])).not.toContain('sms-media');
  });

  test('call-profile enrichment cannot overwrite a value written under the shared preference lock', async () => {
    const { enrichFromCall } = require('../services/call-profile-enrichment');
    let lockTaken;
    const locked = new Promise((resolve) => { lockTaken = resolve; });
    const held = mockPg.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(message.customer_id)]);
      lockTaken();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await trx('property_preferences').insert({ customer_id: message.customer_id, access_notes: 'Use the side gate.' });
    });
    await locked;
    const enriched = enrichFromCall({ customerId: message.customer_id, callerPhone: message.from_phone, callCreatedAt: '2026-09-06T16:00:00Z', // midday: the tag is the call's Eastern day
      extraction: { property: { access_notes: 'front gate code is 4545' } } });
    await Promise.all([held, enriched]);
    const prefs = await mockPg('property_preferences').where({ customer_id: message.customer_id });
    expect(prefs).toHaveLength(1);
    expect(prefs[0].access_notes).toContain('Use the side gate.');
    expect(prefs[0].access_notes).toContain('[call 2026-09-06] front gate code is 4545');
    expect(prefs[0].property_gate_code).toBe('4545');
  });

  test('a failed receipt rolls back profile proposal, commitment and processed marker together', async () => {
    await mockPg.schema.renameTable('data_hygiene_source_extractions', 'sms_receipts_unavailable');
    try {
      await expect(recordMessageOperations(mockPg, message, result, context)).rejects.toThrow();
      expect(await mockPg('property_preferences')).toHaveLength(0);
      expect(await mockPg('call_commitments')).toHaveLength(0);
      expect((await mockPg('sms_log').first()).operational_analysis).toBeNull();
    } finally {
      await mockPg.schema.renameTable('sms_receipts_unavailable', 'data_hygiene_source_extractions');
    }
  });

  test('an all-property request is retained once without accepting two guessed property assignments', async () => {
    const secondProperty = randomUUID();
    await mockPg('customer_properties').insert({ id: secondProperty, customer_id: message.customer_id,
      address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236', active: true });
    message.message_body = 'Please send an estimate for both properties';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    const first = { ...result.obligations[0], quote: message.message_body };
    result = { dropped: 0, facts: [], obligations: [first, { ...first, property_id: secondProperty }] };
    await recordMessageOperations(mockPg, message, result, context);
    const rows = await mockPg('call_commitments');
    expect(rows).toHaveLength(1);
    expect(rows[0].sms_context).toMatchObject({ property_id: null, property_ambiguous: true });
    expect(rows[0].evidence[0].quote).toBe(message.message_body);
  });

  test('different deliverables in the same quote retain separate obligations', async () => {
    message.message_body = 'Please send the inspection report and the treatment report';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    const first = { ...result.obligations[0], kind: 'send_report', quote: message.message_body,
      description: 'the inspection report' };
    result = { dropped: 0, facts: [], obligations: [first, { ...first, description: 'the treatment report' }] };
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('call_commitments')).toHaveLength(2);
  });

  test('a source relink during extraction does not update the originally matched customer', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ customer_id: null });
    expect(await recordMessageOperations(mockPg, message, result, context)).toEqual({ skipped: 'source_changed' });
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('call_commitments')).toHaveLength(0);
  });

  

  test('all cross-channel query shapes execute against the migrated schema', async () => {
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date());
    expect(evidence.failures).toEqual([]);
    expect(evidence.records).toEqual([]);
  });

  test('an old email row retried after the request is selected by its delivery event', async () => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const base = { recipient_type: 'customer', recipient_id: message.customer_id,
      recipient_email_snapshot: 'synthetic@example.invalid', created_at: before,
      text_snapshot: 'Your appointment is confirmed', status: 'delivered' };
    const [retried] = await mockPg('email_messages').insert({ ...base, sent_at: after, delivered_at: after }).returning('id');
    await mockPg('email_messages').insert({ ...base, sent_at: before, delivered_at: before });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    expect(evidence.records.filter((r) => r.type === 'email_delivery').map((r) => r.id)).toEqual([retried.id]);
    expect(evidence.records[0].recipient_email_snapshot).toBe(base.recipient_email_snapshot);
    expect(admissibleWitness(evidence.records[0], { kind: 'send_appointment_confirmation',
      evidence: [{ quote: 'Send the confirmation to synthetic@example.invalid' }] })).toBe(true);
    expect(admissibleWitness(evidence.records[0], { kind: 'send_appointment_confirmation',
      evidence: [{ quote: 'Send the confirmation to another@example.invalid' }] })).toBe(false);
  });

  test.each([
    [{ opened_at: true }, true], [{ clicked_at: true }, true], [{}, false], [{ opened_at: true, bounced_at: true }, false],
  ])('an opened or clicked email whose delivery event was lost still proves receipt: %j → %s', async (marks, admissible) => {
    const after = new Date(message.created_at.getTime() + 1000);
    const stamps = Object.fromEntries(Object.keys(marks).map((k) => [k, after]));
    await mockPg('email_messages').insert({ recipient_type: 'customer', recipient_id: message.customer_id,
      recipient_email_snapshot: 'synthetic@example.invalid', text_snapshot: 'Your appointment is confirmed',
      status: 'sent', sent_at: after, ...stamps });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    expect(evidence.records.filter((r) => r.type === 'email_delivery')).toHaveLength(1);
    expect(admissibleWitness(evidence.records[0], { kind: 'send_appointment_confirmation',
      evidence: [{ quote: 'Send the confirmation to synthetic@example.invalid' }] })).toBe(admissible);
  });

  test('persisted evidence checks avoid repeated LLM calls and rerun after a delivery changes', async () => {
    // R3 (owner ruling 2026-09-24): a delivered staff SMS no longer closes an
    // `other` ask. This test's own subject is the evidence-hash cache/rerun
    // behavior, so it runs against a kind that still admits an sms witness.
    result.obligations[0] = { ...result.obligations[0], kind: 'send_appointment_confirmation',
      due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const [reply] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), direction: 'outbound',
      from_phone: message.to_phone, to_phone: message.from_phone, message_body: 'Still checking',
      message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'sent', created_at: new Date(message.created_at.getTime() + 1000) }).returning('id');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    const now = new Date(message.created_at.getTime() + 2000);
    await refreshSmsCommitments({ conn: mockPg, now });
    await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 300000) });
    // This test counts the fulfillment check; the later-thread check (own
    // lane, own cache) is covered in the thread-close tests below.
    const fulfillmentCalls = () => dispatchWithFallback.mock.calls.filter(([, request]) => request.laneId === 'sms-commitment-fulfillment' && !request.promptVersion.endsWith(':thread')).length;
    expect(fulfillmentCalls()).toBe(1);
    expect((await mockPg('call_commitments').first()).sms_context.fulfillment_check.evidence_hash).toBeTruthy();
    await mockPg('sms_log').where({ id: reply.id }).update({ status: 'delivered', message_body: 'The issue is resolved' });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `sms:${reply.id}`, quote: 'The issue is resolved' } });
    await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 600000) });
    expect(fulfillmentCalls()).toBe(2);
    expect((await mockPg('call_commitments').first()).status).toBe('fulfilled');
  });

  test('a verdict cached under an earlier fulfillment policy is rechecked', async () => {
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true,
      due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const now = new Date(message.created_at.getTime() + 2000);
    const commitment = await mockPg('call_commitments').first();
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const current = fulfillmentFingerprint(commitment, evidence).evidenceHash;
    const stale = { verdict: 'uncertain', reason: 'incomplete_sources', evidence_hash: current, retry_after: null };
    // Same evidence, same hash: the cache holds. A policy bump changes the
    // hash for identical evidence, so the stale verdict is not reused.
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    const cached = { ...commitment, sms_context: { ...commitment.sms_context, fulfillment_check: stale } };
    expect(await verifySmsFulfillment(cached, evidence, { now })).toMatchObject({ reason: 'incomplete_sources' });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(typeof FULFILLMENT_POLICY).toBe('number');
    const previousPolicyHash = require('../services/data-hygiene/source-extraction-store').hashExtractionSource(
      JSON.stringify({ version: require('../services/sms-operational-extractor').VERSION,
        fulfillmentPolicy: FULFILLMENT_POLICY - 1, policy: require('../config/models').TEXT_POLICIES.highStakes,
        obligation: fulfillmentFingerprint(commitment, evidence).obligation,
        records: [...evidence.records].sort((a, b) => a.ref.localeCompare(b.ref)), failures: [] }));
    expect(previousPolicyHash).not.toBe(current);
    const older = { ...commitment, sms_context: { ...commitment.sms_context, fulfillment_check: { ...stale, evidence_hash: previousPolicyHash } } };
    const rechecked = await verifySmsFulfillment(older, evidence, { now });
    expect(rechecked).toMatchObject({ verdict: 'open', evidence_hash: current });
    expect(rechecked.reason).toBeUndefined();
  });

  test('archived owners stop processing until restoration without losing the obligation', async () => {
    result.obligations[0].due_at = new Date(message.created_at.getTime() + 1000).toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const verify = jest.fn().mockResolvedValue({ verdict: 'open' });
    const now = new Date(message.created_at.getTime() + 2000);
    await mockPg('customers').where({ id: message.customer_id }).update({ deleted_at: now });
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).not.toHaveBeenCalled();
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    await mockPg('customers').where({ id: message.customer_id }).update({ deleted_at: null });
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('archiving during verification suppresses the result and bell', async () => {
    result.obligations[0].due_at = new Date(message.created_at.getTime() + 1000).toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const now = new Date(message.created_at.getTime() + 2000);
    const verify = jest.fn(async () => {
      await mockPg('customers').where({ id: message.customer_id }).update({ deleted_at: now });
      return { verdict: 'fulfilled' };
    });
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('visit witnesses distinguish old work from post-request creation and transitions', async () => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const base = { customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Lawn', scheduled_date: etDateString(message.created_at),
      window_start: '09:00:00', created_at: before };
    const rows = await mockPg('scheduled_services').insert([
      { ...base, status: 'confirmed', completed_at: null },
      { ...base, status: 'confirmed', created_at: after, completed_at: null },
      { ...base, status: 'completed', completed_at: before },
      { ...base, status: 'completed', completed_at: after },
      { ...base, status: 'rescheduled', completed_at: null },
    ]).returning('id');
    await mockPg('job_status_history').insert({ job_id: rows[4].id, from_status: 'confirmed',
      to_status: 'rescheduled', transitioned_at: after });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    const sms_context = { property_id: base.property_id, source_at: message.created_at.toISOString(), money_answerable: true };
    const allowed = (kind) => evidence.records.filter((r) => admissibleWitness(r, { kind, sms_context })).map((r) => r.id).sort();
    // A bare 'rescheduled' mark (a customer's move request) books nothing: only a visit made, or a logged move, does.
    expect(allowed('schedule_visit')).toEqual([rows[1].id]);
    expect(allowed('technician_follow_up')).toEqual([rows[3].id]);
  });

  test('a same-status date move proves a scheduling request only through a logged before/after date', async () => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const base = { customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Lawn', scheduled_date: etDateString(after), window_start: '09:00:00',
      status: 'confirmed', created_at: before, updated_at: after };
    const nextWeek = etDateString(new Date(after.getTime() + 7 * 86400000));
    const [moved, touched, sameDate, earlyMove, noShow, movedBeforeRequest] = await mockPg('scheduled_services')
      .insert([{ ...base, scheduled_date: nextWeek }, base, base, { ...base, scheduled_date: nextWeek }, base,
        { ...base, scheduled_date: nextWeek, updated_at: before }]).returning('id');
    await mockPg('reschedule_log').insert([
      // The log row lands after the move commits: a row last changed before
      // the request was moved before it, whatever the log's insert time.
      { scheduled_service_id: movedBeforeRequest.id, customer_id: message.customer_id, original_date: etDateString(after),
        new_date: nextWeek, initiated_by: 'admin_ib', created_at: after },
      // A no-show entry records the missed date with no new date: not a move.
      { scheduled_service_id: noShow.id, customer_id: message.customer_id, original_date: etDateString(after),
        new_date: null, reason_code: 'customer_noshow', initiated_by: 'system', created_at: after },
      { scheduled_service_id: moved.id, customer_id: message.customer_id, original_date: etDateString(after),
        new_date: nextWeek, initiated_by: 'admin', created_at: after },
      { scheduled_service_id: sameDate.id, customer_id: message.customer_id, original_date: etDateString(after),
        new_date: etDateString(after), initiated_by: 'admin', created_at: after },
      { scheduled_service_id: earlyMove.id, customer_id: message.customer_id, original_date: etDateString(after),
        new_date: nextWeek, initiated_by: 'admin', created_at: before },
    ]);
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, now);
    expect(evidence.failures).toEqual([]);
    const ids = evidence.records.filter((r) => r.type === 'visit').map((r) => r.id);
    expect(ids).toEqual([moved.id]);
    expect(ids).not.toContain(touched.id);
    expect(ids).not.toContain(noShow.id);
    expect(ids).not.toContain(movedBeforeRequest.id);
    const record = evidence.records.find((r) => r.id === moved.id);
    expect(record.text).toContain('moved after the request');
    const sms_context = { property_id: base.property_id, source_at: message.created_at.toISOString(), money_answerable: true };
    expect(admissibleWitness(record, { kind: 'schedule_visit', sms_context })).toBe(true);
    expect(admissibleWitness(record, { kind: 'technician_follow_up', sms_context })).toBe(false);
  });

  test.each([
    ['a forward chain landing on the current date', ['A>B', 'B>C'], 'C', true],
    ['a chain reverted to the original date', ['A>B', 'B>A'], 'A', false],
    ['a latest move that does not describe the current row', ['A>B'], 'C', false],
  ])('move chains prove a move only by their net result: %s', async (_label, chain, current, admissible) => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const day = (letter) => etDateString(new Date(after.getTime() + { A: 0, B: 7, C: 14 }[letter] * 86400000));
    const [visit] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Lawn', scheduled_date: day(current), window_start: '09:00:00', status: 'confirmed', created_at: before }).returning('id');
    await mockPg('reschedule_log').insert(chain.map((step, i) => ({ scheduled_service_id: visit.id, customer_id: message.customer_id,
      original_date: day(step[0]), new_date: day(step[2]), initiated_by: 'admin', created_at: new Date(after.getTime() + i * 1000) })));
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 60000));
    const record = evidence.records.find((r) => r.type === 'visit' && r.id === visit.id);
    expect(!!record).toBe(true);
    const sms_context = { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true };
    expect(admissibleWitness(record, { kind: 'schedule_visit', sms_context })).toBe(admissible);
    expect(record.text.includes('moved after the request')).toBe(admissible);
  });

  test.each([
    ['a same-day change', [['09:00-11:00', '13:00-15:00']], '13:00:00', true],
    ['a forward same-day chain', [['09:00-11:00', '11:00-13:00'], ['11:00-13:00', '13:00-15:00']], '13:00:00', true],
    ['a reverted same-day chain', [['09:00-11:00', '13:00-15:00'], ['13:00-15:00', '09:00-11:00']], '09:00:00', false],
    ['a latest window that does not describe the current row', [['09:00-11:00', '13:00-15:00']], '15:00:00', false],
    ['a missing original window', [[null, '13:00-15:00']], '13:00:00', false],
  ])('window-move evidence requires a net change: %s', async (_label, chain, current, admissible) => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const day = etDateString(after);
    const [visit] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id,
      property_id: context.properties[0].id, service_type: 'Quarterly Lawn', scheduled_date: day,
      window_start: current, status: 'confirmed', created_at: before, updated_at: after }).returning('id');
    await mockPg('reschedule_log').insert(chain.map(([original_window, new_window], i) => ({
      scheduled_service_id: visit.id, customer_id: message.customer_id,
      original_date: day, new_date: day, original_window, new_window, initiated_by: 'admin',
      created_at: new Date(after.getTime() + i * 1000),
    })));
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 60000));
    expect(evidence.failures).toEqual([]);
    const record = evidence.records.find((r) => r.type === 'visit' && r.id === visit.id);
    const sms_context = { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true };
    expect(Boolean(record && admissibleWitness(record, { kind: 'schedule_visit', sms_context }))).toBe(admissible);
    expect(Boolean(record?.text.includes('moved after the request'))).toBe(admissible);
  });

  test.each(['send_report', 'send_paperwork'])('%s keeps its empty witness allowlist: a delivered staff text is no proof', async (kind) => {
    const after = new Date(message.created_at.getTime() + 1000);
    const [reply] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), direction: 'outbound',
      from_phone: message.to_phone, to_phone: message.from_phone, message_body: 'I sent the report and paperwork',
      message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', created_at: after }).returning('id');
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    const commitment = { kind, evidence: [{ quote: 'Please send the report and paperwork' }],
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    const witness = evidence.records.find((r) => r.id === reply.id);
    expect(admissibleWitness(witness, commitment, evidence.records)).toBe(false);
    expect(groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: 'I sent the report' }, evidence, commitment))
      .toMatchObject({ verdict: 'uncertain', reason: 'invalid_witness' });
    expect(groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: 'I sent the report' },
      { ...evidence, failures: ['sms_truncated'] }, commitment)).toMatchObject({ verdict: 'uncertain' });
  });

  test('a recipient-specific estimate request treats estimate-delivery email truncation as fatal', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      status: 'sent', service_interest: 'Lawn', estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    const [email] = await mockPg('email_messages').insert({ recipient_type: 'customer', recipient_id: message.customer_id,
      recipient_email_snapshot: 'synthetic@example.invalid', trigger_event_id: `estimate_delivery:${estimate.id}`,
      status: 'delivered', sent_at: after, delivered_at: after, text_snapshot: 'Your lawn estimate is attached' }).returning('id');
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, now);
    const commitment = { kind: 'send_estimate', evidence: [{ quote: 'Email the lawn estimate to synthetic@example.invalid' }],
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    const witness = evidence.records.find((r) => r.id === email.id);
    const complete = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: 'lawn estimate' }, evidence, commitment);
    expect(complete).toMatchObject({ verdict: 'fulfilled', linked_record_type: 'estimate', linked_record_id: estimate.id });
    const truncated = { ...evidence, failures: ['email_delivery_truncated'] };
    expect(groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: 'lawn estimate' }, truncated, commitment))
      .toMatchObject({ verdict: 'uncertain', reason: 'incomplete_sources', failures: ['email_delivery_truncated'] });
  });

  test.each(['same', 'other'])('an estimate-delivery email cited for a plain quote ask grounds on its estimate (%s property)', async (which) => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'send_estimate', quote: 'Can I get a quote please',
      description: 'get a quote', due_at: after.toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const commitment = await mockPg('call_commitments').first();
    const propertyId = which === 'same' ? context.properties[0].id
      : (await mockPg('customer_properties').insert({ customer_id: message.customer_id, address_line1: '400 Other Lane',
        city: 'Sarasota', zip: '34236', active: true }).returning('id'))[0].id;
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: propertyId,
      status: 'sent', service_interest: 'Pest Control', estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    const [email] = await mockPg('email_messages').insert({ recipient_type: 'customer', recipient_id: message.customer_id,
      recipient_email_snapshot: 'synthetic@example.invalid', trigger_event_id: `estimate_delivery:${estimate.id}`,
      status: 'delivered', sent_at: after, delivered_at: after, text_snapshot: 'Your customized Waves estimate is ready for review' }).returning('id');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `email_delivery:${email.id}`, quote: 'estimate is ready for review' } });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const verdict = await verifySmsFulfillment(commitment, evidence, { now });
    if (which === 'other') {
      expect(verdict).toMatchObject({ verdict: 'uncertain', reason: 'invalid_witness' });
      return;
    }
    expect(verdict).toMatchObject({ verdict: 'fulfilled', record_type: 'estimate', record_id: estimate.id });
    await mockPg.transaction(async (trx) => {
      await trx('customers').where({ id: message.customer_id }).forUpdate().first();
      expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(true);
    });
  });

  test('owner ruling 2026-09-28: the check is told a late record still keeps a promise (keptLate rings first)', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], basis: 'promise', kind: 'other', party: 'waves',
      quote: result.obligations[0].quote, due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const commitment = await mockPg('call_commitments').first();
    const now = new Date(message.created_at.getTime() + 5000);
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    await verifySmsFulfillment(commitment, { records: [{ ref: 'sms:x', type: 'sms', id: 'x', text: 'hi', created_at: now }], failures: [] }, { now });
    const request = dispatchWithFallback.mock.calls.at(-1)?.[1] || {};
    const prompt = `${request.system || ''}\n${request.text || ''}`;
    expect(prompt).toContain('a record after the promised day still fulfills it');
    expect(prompt).not.toContain('on the promised day when sms_context.due_date names one');
  });

  test('revalidation of an estimate-delivery witness also holds the linked estimate without waiting', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], quote: 'Please email the estimate to synthetic@example.invalid',
      description: 'email the estimate to synthetic@example.invalid', due_at: after.toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const commitment = await mockPg('call_commitments').first();
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      status: 'sent', service_interest: 'Lawn', estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    const [email] = await mockPg('email_messages').insert({ recipient_type: 'customer', recipient_id: message.customer_id,
      recipient_email_snapshot: 'synthetic@example.invalid', trigger_event_id: `estimate_delivery:${estimate.id}`,
      status: 'delivered', sent_at: after, delivered_at: after, text_snapshot: 'Your lawn estimate is attached' }).returning('id');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `email_delivery:${email.id}`, quote: 'lawn estimate' } });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const verdict = await verifySmsFulfillment(commitment, evidence, { now });
    expect(verdict).toMatchObject({ verdict: 'fulfilled', record_type: 'email_delivery', linked_record_id: estimate.id });
    const estimateWriter = await mockPg.transaction();
    try {
      await estimateWriter('estimates').where({ id: estimate.id }).forUpdate().first();
      await mockPg.transaction(async (trx) => {
        await trx.raw("SET LOCAL lock_timeout = '500ms'");
        await trx('customers').where({ id: message.customer_id }).forUpdate().first();
        expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(false);
      });
    } finally {
      await estimateWriter.rollback();
    }
    await mockPg.transaction(async (trx) => {
      expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(true);
    });
  });

  test('a lead-addressed proposal delivery is reached through the customer\'s estimate', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      status: 'sent', service_interest: 'Commercial', estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    const [email] = await mockPg('email_messages').insert({ recipient_type: 'lead', recipient_id: null,
      recipient_email_snapshot: 'synthetic@example.invalid', trigger_event_id: `estimate_delivery:${estimate.id}`,
      status: 'delivered', sent_at: after, delivered_at: after, text_snapshot: 'Your commercial proposal is attached' }).returning('id');
    await mockPg('email_messages').insert({ recipient_type: 'lead', recipient_id: null,
      recipient_email_snapshot: 'synthetic@example.invalid', trigger_event_id: `estimate_delivery:${randomUUID()}`,
      status: 'delivered', sent_at: after, delivered_at: after, text_snapshot: 'Another business\'s proposal' });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, now);
    expect(evidence.records.filter((r) => r.type === 'email_delivery').map((r) => r.id)).toEqual([email.id]);
    const commitment = { kind: 'send_estimate', evidence: [{ quote: 'Email the proposal to synthetic@example.invalid' }],
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    expect(admissibleWitness(evidence.records.find((r) => r.id === email.id), commitment, evidence.records)).toBe(true);
  });

  test.each([
    ['delivery email names an admissible estimate', 'ok', true],
    ['delivery email names an estimate handed off before the request', 'early', false],
    ['delivery email names an estimate for another property', 'other_property', false],
    ['a non-estimate email to the recipient', 'unrelated', false],
    ['the estimate delivery went to a different address', 'other_recipient', false],
  ])('recipient-specific estimate closure: %s', async (_label, variant, admissible) => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [otherProperty] = await mockPg('customer_properties').insert({ customer_id: message.customer_id,
      address_line1: '200 Other Lane', city: 'Sarasota', zip: '34236', active: true }).returning('id');
    const handoff = variant === 'early' ? before : after;
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id,
      property_id: variant === 'other_property' ? otherProperty.id : context.properties[0].id, status: 'sent', service_interest: 'Lawn',
      estimate_data: { deliveryState: { lastDeliveredAt: handoff.toISOString() } }, created_at: before }).returning('id');
    // Keep the linkage fixture stable: a random UUID can coincidentally
    // match the conservative PAN scrubber (covered separately below).
    const [email] = await mockPg('email_messages').insert({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', recipient_type: 'customer', recipient_id: message.customer_id,
      recipient_email_snapshot: variant === 'other_recipient' ? 'someone.else@example.invalid' : 'synthetic@example.invalid',
      trigger_event_id: variant === 'unrelated' ? 'appointment_reminder:1' : `estimate_delivery:${estimate.id}`,
      status: 'delivered', sent_at: after, delivered_at: after, text_snapshot: 'Your lawn estimate is attached' }).returning('id');
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, now);
    expect(evidence.failures).toEqual([]);
    const witness = evidence.records.find((r) => r.type === 'email_delivery' && r.id === email.id);
    const commitment = { kind: 'send_estimate', evidence: [{ quote: 'Email the lawn estimate to synthetic@example.invalid' }],
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    expect(admissibleWitness(witness, commitment, evidence.records)).toBe(admissible);
    const verdict = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: 'lawn estimate' }, evidence, commitment);
    expect(verdict).toMatchObject({ verdict: admissible ? 'fulfilled' : 'uncertain' });
    if (admissible) expect(verdict).toMatchObject({ record_type: 'email_delivery', record_id: email.id });
    if (admissible) {
      // A UUID's digit groups can collide with PAN detection (~1 in 500).
      // The ref is an id this codebase generates, so it is exempt from the
      // scrubber and still proves the delivery it names.
      const ref = 'email_delivery:32ceafcc-2687-4973-8880-53182e45a0ce';
      expect(groundFulfillment({ verdict: 'fulfilled', record_ref: ref, quote: 'lawn estimate' },
        { ...evidence, records: evidence.records.map((r) => r === witness ? { ...r, ref } : r) }, commitment))
        .toMatchObject({ verdict: 'fulfilled', record_type: 'email_delivery' });
      // A card number in the model's own quote is still fatal.
      expect(groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: '4242 4242 4242 4242' },
        evidence, commitment)).toMatchObject({ verdict: 'uncertain', reason: 'sensitive_model_output' });
    }
  });

  test('estimate and visit truncation stays fatal because those queries are not activity-ordered', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const [call] = await mockPg('call_log').insert({ customer_id: message.customer_id, direction: 'outbound',
      from_phone: numbers.locations.parrish.number, to_phone: message.from_phone, status: 'completed', duration_seconds: 90,
      transcription: 'Returned your call about the gate code', created_at: new Date(after.getTime() + 120000) }).returning('id');
    await mockPg('scheduled_services').insert(Array.from({ length: 51 }, (_, i) => ({ customer_id: message.customer_id,
      property_id: context.properties[0].id, service_type: 'Quarterly Lawn', status: 'confirmed', window_start: '09:00:00',
      scheduled_date: etDateString(new Date(after.getTime() + i * 86400000)), created_at: new Date(after.getTime() + i * 1000) })));
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 240000));
    expect(evidence.failures).toEqual(['visit_truncated']);
    const commitment = { kind: 'callback', evidence: [{ quote: 'Please call me back' }],
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    expect(groundFulfillment({ verdict: 'fulfilled', record_ref: `call:${call.id}`, quote: 'Returned your call' }, evidence, commitment))
      .toMatchObject({ verdict: 'uncertain', reason: 'incomplete_sources', failures: ['visit_truncated'] });
  });

  test.each([
    ['witness channel truncated', 'call', 60, false],
    ['supporting channel truncated but its window reaches before the witness', 'sms', 60, true],
    ['supporting channel truncated with its oldest retained row tied at the witness instant', 'sms', 59, false],
    ['supporting channel truncated past the witness', 'sms', 0, false],
    // Codex #4996 r1: a truncated payment leg relaxes like any ordered source
    // for a kind that can never cite a payment.
    ['payment leg truncated but its window reaches before the witness', 'payment', 60, true],
    ['payment leg truncated past the witness', 'payment', 0, false],
  ])('evidence completeness: %s', async (_label, channel, witnessOffsetSeconds, fulfilled) => {
    const after = new Date(message.created_at.getTime() + 1000);
    const witnessAt = new Date(after.getTime() + witnessOffsetSeconds * 1000);
    const now = new Date(after.getTime() + 120000);
    const [call] = await mockPg('call_log').insert({ customer_id: message.customer_id, direction: 'outbound',
      from_phone: numbers.locations.parrish.number, to_phone: message.from_phone, status: 'completed', duration_seconds: 90,
      transcription: 'Returned your call about the gate code', created_at: witnessAt }).returning('id');
    // 51 rows of the truncated channel: the oldest is dropped. When the window
    // must reach the witness, the second-oldest row sits one second before
    // the witness; otherwise every row postdates a witness the cut hides.
    const rows = Array.from({ length: 51 }, (_, i) => ({ customer_id: message.customer_id, direction: 'outbound',
      from_phone: numbers.locations.parrish.number, to_phone: message.from_phone, status: 'delivered',
      created_at: new Date(after.getTime() + (channel === 'call' || witnessOffsetSeconds === 0 ? 1 : 58) * 1000 + i * 1000) }));
    if (channel === 'call') {
      await mockPg('call_log').insert(rows.map((r) => ({ ...r, duration_seconds: 5, transcription: 'voicemail' })));
    } else if (channel === 'payment') {
      await mockPg('payments').insert(rows.map((r) => ({ customer_id: r.customer_id, amount: 10, status: 'paid', payment_date: etDateString(r.created_at),
        metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'cash' }), created_at: r.created_at })));
    } else {
      await mockPg('sms_log').insert(rows.map((r) => ({ ...r, message_type: 'manual', message_body: 'Context message' })));
    }
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, now);
    expect(evidence.failures).toEqual([`${channel}_truncated`]);
    const commitment = { kind: 'callback', evidence: [{ quote: 'Please call me back' }],
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    const verdict = groundFulfillment({ verdict: 'fulfilled', record_ref: `call:${call.id}`, quote: 'Returned your call' }, evidence, commitment);
    expect(verdict.verdict).toBe(fulfilled ? 'fulfilled' : 'uncertain');
    if (!fulfilled) expect(verdict).toMatchObject({ reason: 'incomplete_sources', failures: [`${channel}_truncated`] });
  });

  test('progressed visits preserve booking proof without inventing it from progress', async () => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const base = { customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Lawn', scheduled_date: etDateString(message.created_at),
      window_start: '09:00:00', created_at: after };
    const statuses = ['en_route', 'on_site', 'completed', 'cancelled', 'skipped'];
    const rows = await mockPg('scheduled_services').insert([
      ...statuses.map((status) => ({ ...base, status })),
      { ...base, status: 'en_route', created_at: before },
      { ...base, status: 'completed', created_at: before },
    ]).returning('id');
    await mockPg('job_status_history').insert([
      { job_id: rows[5].id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after },
      { job_id: rows[6].id, from_status: 'confirmed', to_status: 'rescheduled', transitioned_at: after },
      { job_id: rows[6].id, from_status: 'on_site', to_status: 'completed', transitioned_at: new Date(after.getTime() + 100) },
    ]);
    const commitment = { kind: 'schedule_visit', sms_context: {
      property_id: base.property_id, source_at: message.created_at.toISOString(),
    } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    expect(evidence.records.filter((r) => admissibleWitness(r, commitment)).map((r) => r.id).sort())
      .toEqual([rows[0].id, rows[1].id, rows[2].id].sort());
  });

  test.each([['other', 'en_route'], ['callback', 'on_site']])(
    'owner ruling 2026-09-24: real post-request field progress nullifies a %s ask; before it or a mere booking does not',
    async (kind, status) => {
      const before = new Date(message.created_at.getTime() - 1000);
      const after = new Date(message.created_at.getTime() + 1000);
      const base = { customer_id: message.customer_id, property_id: context.properties[0].id,
        service_type: 'Quarterly Lawn', scheduled_date: etDateString(message.created_at),
        window_start: '09:00:00', created_at: before };
      const [progressed, bookedOnly] = await mockPg('scheduled_services').insert([
        { ...base, status }, // reaches en_route/on_site after the request
        { ...base, status: 'confirmed', created_at: after }, // merely (re)booked after the request
      ]).returning('id');
      await mockPg('job_status_history').insert({
        job_id: progressed.id, from_status: 'confirmed', to_status: status, transitioned_at: after,
      });
      const commitment = { kind, sms_context: { property_id: base.property_id, source_at: message.created_at.toISOString(), money_answerable: true } };
      const now = new Date(after.getTime() + 1000);
      const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
      expect(evidence.failures).toEqual([]);
      const progressedRecord = evidence.records.find((r) => r.id === progressed.id);
      expect(progressedRecord.text).toContain('en route/on site/completed after the request');
      const admissible = evidence.records.filter((r) => admissibleWitness(r, commitment));
      expect(admissible.map((r) => r.id)).toEqual([progressed.id]);
      expect(bookedOnly.id).not.toBe(progressed.id);
      expect(new Date(admissible[0].progressed_at).toISOString()).toBe(after.toISOString());

      // The identical transition, logged before the request, cannot clear it.
      await mockPg('job_status_history').where({ job_id: progressed.id }).update({ transitioned_at: before });
      const staleEvidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
      expect(staleEvidence.records.filter((r) => admissibleWitness(r, commitment))).toEqual([]);
    },
  );

  test('owner ruling 2026-09-24: an "other" ask with no stated property accepts any of the customer\'s own visits', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const otherProperty = await mockPg('customer_properties').insert({ customer_id: message.customer_id,
      is_primary: false, address_line1: '300 Example Lane', city: 'Sarasota', zip: '34236', active: true }).returning('id');
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: otherProperty[0].id, service_type: 'Quarterly Lawn',
      scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'completed',
      created_at: new Date(message.created_at.getTime() - 1000),
    }).returning('id');
    await mockPg('job_status_history').insert({
      job_id: visit.id, from_status: 'on_site', to_status: 'completed', transitioned_at: after,
    });
    const commitment = { kind: 'other', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(evidence.failures).toEqual([]);
    const record = evidence.records.find((r) => r.id === visit.id);
    expect(record).toBeTruthy();
    expect(admissibleWitness(record, commitment)).toBe(true);
  });

  test('merge and merge undo retain open obligations on the source SMS’s current owner', async () => {
    result.obligations[0].due_at = new Date(message.created_at.getTime() + 1000).toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const winner = randomUUID();
    await mockPg('customers').insert({ id: winner, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550103', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
    // The merge executor's FK sweep and retirement; JSON snapshots do not move.
    await mockPg.transaction(async (trx) => {
      await trx('sms_log').where({ id: message.id }).update({ customer_id: winner });
      await trx('customer_properties').where({ customer_id: message.customer_id }).update({ customer_id: winner });
      await trx('customers').where({ id: message.customer_id }).update({ deleted_at: new Date() });
    });
    const verify = jest.fn().mockResolvedValue({ verdict: 'open' });
    const now = new Date(message.created_at.getTime() + 2000);
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify.mock.calls[0][0].sms_context.customer_id).toBe(winner);
    expect((await mockPg('call_commitments').first()).sms_context.customer_id).toBe(winner);
    expect(NotificationService.notifyAdmin.mock.calls[0][3].link).toBe(`/admin/customers?customerId=${winner}&tab=comms`);
    await mockPg.transaction(async (trx) => {
      await trx('sms_log').where({ id: message.id }).update({ customer_id: message.customer_id });
      await trx('customer_properties').where({ customer_id: winner }).update({ customer_id: message.customer_id });
      await trx('customers').where({ id: message.customer_id }).update({ deleted_at: null });
    });
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect((await mockPg('call_commitments').first()).sms_context.customer_id).toBe(message.customer_id);
    expect(NotificationService.notifyAdmin.mock.calls[1][3].link).toBe(`/admin/customers?customerId=${message.customer_id}&tab=comms`);
  });

  test('an ownership move during verification cannot complete or notify the former account', async () => {
    result.obligations[0].due_at = new Date(message.created_at.getTime() + 1000).toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const winner = randomUUID();
    await mockPg('customers').insert({ id: winner, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550103', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
    const verify = jest.fn(async () => {
      await mockPg('sms_log').where({ id: message.id }).update({ customer_id: winner });
      return { verdict: 'fulfilled' };
    });
    await refreshSmsCommitments({ conn: mockPg, verify, now: new Date(message.created_at.getTime() + 2000) });
    expect(verify).toHaveBeenCalledTimes(1);
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('R1 owner ruling 2026-09-24 (settled r10): field progress sends a NULL-due "other" ask to the model at once; a grounded verdict closes it, no bell', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null,
      quote: 'You still coming this morning?', description: 'You still coming this morning?' };
    await recordMessageOperations(mockPg, message, result, context);
    // R5 assigns a per-kind default due_at at insert time; force this back
    // to a legacy NULL-due row so the scan picks it up on this tick instead
    // of waiting out the default 24h window.
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Lawn',
      scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 1000),
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `visit:${visit.id}`,
      quote: 'en route/on site/completed after the request' } });
    const outcome = await refreshSmsCommitments({ conn: mockPg, now });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 1 });
    const commitment = await mockPg('call_commitments').first();
    expect(commitment.status).toBe('fulfilled');
    expect(commitment.fulfillment).toMatchObject({ verdict: 'fulfilled', basis: 'grounded_sms_request_outcome', record_type: 'visit', record_id: visit.id });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('R1 owner ruling 2026-09-24 (settled r10): field progress reaches the model INSIDE the default 24h window, the moment it happens', async () => {
    result.facts = [];
    // "this morning" would be stated timing (Codex #4816 r20) and leave the
    // row undated; this test is about the open default window.
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null,
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    const inserted = await mockPg('call_commitments').first();
    expect(inserted.due_basis).toBe('default_kind');
    const after = new Date(message.created_at.getTime() + 1000);
    // Two seconds after the text: the 24h window is nowhere near over.
    const now = new Date(after.getTime() + 1000);
    expect(new Date(inserted.due_at) > now).toBe(true);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Lawn',
      scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 1000),
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `visit:${visit.id}`,
      quote: 'en route/on site/completed after the request' } });
    const outcome = await refreshSmsCommitments({ conn: mockPg, now });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 1, skipped_not_due: 0 });
    const commitment = await mockPg('call_commitments').first();
    expect(commitment.status).toBe('fulfilled');
    expect(commitment.fulfillment).toMatchObject({ verdict: 'fulfilled', basis: 'grounded_sms_request_outcome', record_type: 'visit', record_id: visit.id });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('Codex #4816 r4: a backlog of future-dated rows never crowds a due row out of the tick (separate pages and cursors)', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'callback', basis: 'request', due_at: null,
      quote: 'Please call me back', description: 'Please call me back' };
    await recordMessageOperations(mockPg, message, result, context);
    const seed = await mockPg('call_commitments').first();
    const now = new Date(message.created_at.getTime() + 2000);
    const { id: _id, created_at: _c, updated_at: _u, ...template } = seed;
    const clone = (i, due_at) => ({ ...template, commitment_key: `${seed.commitment_key}:${i}`, due_at,
      evidence: JSON.stringify(seed.evidence), sms_context: JSON.stringify(seed.sms_context) });
    // 25 more future-dated rows (26 with the seed) and ONE row whose deadline has passed.
    await mockPg('call_commitments').insert([...Array.from({ length: 25 }, (_, i) => clone(i, new Date(now.getTime() + 3600000))),
      clone('due', new Date(now.getTime() - 1000))]);
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    const outcome = await refreshSmsCommitments({ conn: mockPg, verify, now });
    // Due page: the one overdue row (verified, belled). Future page: 25 of the
    // 26, each skipped before any model call since nothing on file answers it.
    expect(outcome).toMatchObject({ scanned: 26, fulfilled: 0, skipped_no_witness: 25, skipped_not_due: 0 });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const cursors = Object.fromEntries((await mockPg('system_settings').whereIn('key', ['sms_operations.fulfillment_cursor', 'sms_operations.future_cursor'])).map((r) => [r.key, r.value]));
    expect(cursors['sms_operations.fulfillment_cursor']).toBeNull();
    expect(cursors['sms_operations.future_cursor']).toMatch(/^[a-f0-9-]{36}$/);
  });

  test('Codex #4816 r15–r17: rows with unseen visit activity are drained ahead of the cursors, watermarked, and return only on new activity', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'callback', basis: 'request', due_at: null,
      quote: 'Please call me back', description: 'Please call me back' };
    await recordMessageOperations(mockPg, message, result, context);
    const seed = await mockPg('call_commitments').first();
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const { id: _id, created_at: _c, updated_at: _u, ...template } = seed;
    await mockPg('call_commitments').update({ due_at: new Date(now.getTime() + 3600000) });
    await mockPg('call_commitments').insert(Array.from({ length: 29 }, (_, i) => ({ ...template,
      commitment_key: `${seed.commitment_key}:${i}`, due_at: new Date(now.getTime() + 3600000),
      evidence: JSON.stringify(seed.evidence), sms_context: JSON.stringify(seed.sms_context) })));
    const ids = await mockPg('call_commitments').orderBy('id').pluck('id');
    const [target, last] = [ids[0], ids[ids.length - 1]];
    // The future cursor already sits on the target: its page starts after it.
    const parkCursor = () => mockPg('system_settings').insert({ key: 'sms_operations.future_cursor', value: target, category: 'sms_operations' })
      .onConflict('key').merge({ value: target });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    const verified = () => verify.mock.calls.map(([row]) => row.id);
    const tick = async (at = now) => { verify.mockClear(); await parkCursor(); return refreshSmsCommitments({ conn: mockPg, verify, now: at }); };
    expect(await tick()).toMatchObject({ scanned: 25, skipped_no_witness: 25 });
    expect(verify).not.toHaveBeenCalled();
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(after), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: after,
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after });
    // Tick 1: the event page takes the first 25 rows, the target among them;
    // inside the window only the event may ground the check.
    await tick();
    expect(verified()).toContain(target);
    expect(verified()).not.toContain(last);
    expect(verify.mock.calls.every(([, , opts]) => opts.eventOnly === true)).toBe(true);
    // Stamped through the activity read, capped at the commit grace (r20):
    // the event is younger than ten minutes, so the cap holds the watermark.
    expect(new Date((await mockPg('call_commitments').where({ id: target }).first()).sms_context.event_seen_at).getTime())
      .toBe(now.getTime() - 10 * 60 * 1000);
    // Tick 2: never-stamped rows come first, so the page drains the other
    // five (the parked future cursor cannot reach the last row this tick).
    await tick(new Date(now.getTime() + 1000));
    expect(verified()).toContain(last);
    // Hours later the cap has passed the event: one settling tick stamps it
    // fully, then nothing is re-verified until new activity lands — and
    // then the target comes straight back.
    const later = new Date(now.getTime() + 2 * 3600000);
    await mockPg('call_commitments').update({ due_at: new Date(later.getTime() + 3600000) });
    await tick(later);
    await tick(new Date(later.getTime() + 1000));
    expect(verified()).not.toContain(target);
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'en_route', to_status: 'on_site',
      transitioned_at: new Date(later.getTime() - 1000) });
    await mockPg('scheduled_services').where({ id: visit.id }).update({ status: 'on_site' });
    await tick(new Date(later.getTime() + 2000));
    expect(verified()).toContain(target);
  });

  test('Codex #4816 r17: an undated row behind the due cursor is verified on the next tick after a visit event', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const [target] = await mockPg('call_commitments').pluck('id');
    // A cursor already past the target: the due page cannot reach it.
    await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
      .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
    const after = new Date(message.created_at.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(after), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: after,
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    await refreshSmsCommitments({ conn: mockPg, verify, now: new Date(after.getTime() + 1000) });
    expect(verify.mock.calls.map(([row, , opts]) => [row.id, opts.eventOnly])).toEqual([[target, false]]);
  });

  test.each(['revalidation refuses the close', 'the source text changes under the lock', 'the provider fails',
    'new activity lands during the provider backoff', 'an earlier-stamped write commits during the provider backoff',
    'a non-witness evidence source fails'])(
    'Codex #4816 r18/r19: a verdict the transaction does not persist leaves the event unseen for the next tick (%s)', async (cause) => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const [target] = await mockPg('call_commitments').pluck('id');
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(after), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: after,
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after });
    // A stale evidence hash: revalidation refuses the close, as it does for a
    // witness that changed or is locked by another writer.
    const verify = jest.fn(async () => {
      if (['the provider fails', 'new activity lands during the provider backoff', 'an earlier-stamped write commits during the provider backoff'].includes(cause)) {
        return { verdict: 'uncertain', reason: 'provider_failed', evidence_hash: 'x', retry_after: new Date(now.getTime() + 3600000).toISOString() };
      }
      if (cause === 'the source text changes under the lock') {
        await mockPg('sms_log').where({ id: message.id }).update({ message_body: `${message.message_body} (edited)` });
        return { verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null };
      }
      if (cause === 'a non-witness evidence source fails') {
        // Codex #4816 r26: the visit witness loaded but the call source did
        // not; verify settles as incomplete_sources with no retry_after.
        return { verdict: 'uncertain', reason: 'incomplete_sources', failures: ['call'], evidence_hash: 'x', retry_after: null };
      }
      return { verdict: 'fulfilled', record_type: 'visit', record_id: visit.id, quote: 'en route', evidence_hash: 'stale', retry_after: null };
    });
    const conn = cause === 'a non-witness evidence source fails'
      ? new Proxy(mockPg, { apply: (_t, _this, [table, ...rest]) => (table === 'call_log' ? mockPg('call_log_unavailable') : mockPg(table, ...rest)) })
      : mockPg;
    expect(await refreshSmsCommitments({ conn, verify, now })).toMatchObject({ scanned: 1, fulfilled: 0 });
    const row = await mockPg('call_commitments').where({ id: target }).first();
    expect(row.status).toBe('open');
    expect(row.sms_context.event_seen_at).toBeUndefined();
    // The due cursor has moved on; the event page still brings it back.
    await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
      .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
    const parkDue = () => mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
      .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
    let retryAt = new Date(now.getTime() + 1000);
    if (cause === 'the provider fails') {
      // Inside the ten-minute commit grace the fresh event may still bring
      // the row back (verify reuses the stored failure — no model call);
      // once the grace has passed what the failed attempt read, the row
      // yields its event-page slot through the backoff...
      await refreshSmsCommitments({ conn: mockPg, verify, now: new Date(now.getTime() + 11 * 60000) });
      await parkDue();
      verify.mockClear();
      await refreshSmsCommitments({ conn: mockPg, verify, now: new Date(now.getTime() + 12 * 60000) });
      expect(verify).not.toHaveBeenCalled();
      await parkDue();
      // ...and returns, event still unseen, once the retry is due.
      retryAt = new Date(now.getTime() + 3601000);
    }
    if (cause === 'an earlier-stamped write commits during the provider backoff') {
      // Codex #4816 r30: stamped at transaction start, before the failed
      // attempt, committed after it — still new evidence.
      await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'en_route', to_status: 'on_site',
        transitioned_at: new Date(now.getTime() - 500) });
      await mockPg('scheduled_services').where({ id: visit.id }).update({ status: 'on_site' });
    }
    if (cause === 'new activity lands during the provider backoff') {
      // Codex #4816 r21: activity after the failed attempt changes the
      // evidence, so the row comes back before retry_after.
      await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'en_route', to_status: 'on_site',
        transitioned_at: new Date(now.getTime() + 500) });
      await mockPg('scheduled_services').where({ id: visit.id }).update({ status: 'on_site' });
    }
    verify.mockClear();
    await refreshSmsCommitments({ conn: mockPg, verify, now: retryAt });
    expect(verify.mock.calls.map(([r]) => r.id)).toEqual([target]);
  },
  );

  test('Codex #4816 r38: a skipped/no_show transition is not an event the page picks up', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(minutes(5)), window_start: '09:00:00', status: 'no_show',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: minutes(5),
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'no_show', transitioned_at: minutes(5) });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    const tick = async (at) => {
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      return refreshSmsCommitments({ conn: mockPg, verify, now: at });
    };
    expect(await tick(minutes(20))).toMatchObject({ scanned: 0 });
    // A witness status on the same visit is an event.
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'no_show', to_status: 'rescheduled', transitioned_at: minutes(21) });
    expect(await tick(minutes(40))).toMatchObject({ scanned: 1 });
  });

  test('Codex #4816 r49: an automated notice keeps the property snapshotted at send time after its visit moves', async () => {
    const [visit] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Pest Control', scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'confirmed',
      created_at: new Date(message.created_at.getTime() - 86400000) }).returning('id');
    const [notice] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), direction: 'outbound',
      from_phone: message.to_phone, to_phone: message.from_phone, message_body: 'Your appointment is confirmed.',
      message_type: 'confirmation', status: 'delivered', created_at: new Date(message.created_at.getTime() + 1000),
      metadata: JSON.stringify({ scheduled_service_id: visit.id, property_id: context.properties[0].id }) }).returning('id');
    // The visit is switched to another property after the notice went out.
    await mockPg('scheduled_services').where({ id: visit.id }).update({ property_id: randomUUID() });
    const commitment = { kind: 'send_appointment_confirmation', sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(message.created_at.getTime() + 5000));
    const record = evidence.records.find((r) => r.id === notice.id);
    expect(String(record.linked_property_id)).toBe(String(context.properties[0].id));
    expect(admissibleWitness(record, commitment)).toBe(true);
    // A notice with no send-time snapshot cannot vouch for a scoped promise.
    await mockPg('sms_log').where({ id: notice.id }).update({ metadata: JSON.stringify({ scheduled_service_id: visit.id }) });
    const unscoped = (await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(message.created_at.getTime() + 5000)))
      .records.find((r) => r.id === notice.id);
    expect(admissibleWitness(unscoped, commitment)).toBe(false);
  });

  test('Codex #4816 r40: a no-show reschedule_log row (no new date) is not an event; a logged move is', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(minutes(5)), window_start: '09:00:00', status: 'confirmed',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: minutes(5),
    }).returning('id');
    await mockPg('reschedule_log').insert({ scheduled_service_id: visit.id, customer_id: message.customer_id,
      original_date: etDateString(minutes(5)), new_date: null, initiated_by: 'admin', created_at: minutes(5) });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    const tick = async (at) => {
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      return refreshSmsCommitments({ conn: mockPg, verify, now: at });
    };
    expect(await tick(minutes(20))).toMatchObject({ scanned: 0 });
    await mockPg('reschedule_log').insert({ scheduled_service_id: visit.id, customer_id: message.customer_id,
      original_date: etDateString(minutes(5)), new_date: etDateString(new Date(minutes(5).getTime() + 7 * 86400000)),
      initiated_by: 'admin', created_at: minutes(21) });
    expect(await tick(minutes(40))).toMatchObject({ scanned: 1 });
  });

  test('Codex #4816 r38: an uncertain pet report still rings its safety review when the batch repeats the field', async () => {
    const body = 'We have a cat. Not sure whether the dog will be out.';
    message.message_body = body;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: body });
    result.obligations = [];
    result.facts = [
      { field: 'pet_details', quote: 'We have a cat.', value: 'cat', property_id: context.properties[0].id, duration: 'visit_only' },
      { field: 'pet_details', quote: 'Not sure whether the dog will be out.', value: 'dog', property_id: context.properties[0].id, duration: 'visit_only' },
    ];
    await recordMessageOperations(mockPg, message, result, context);
    const outcomes = (await mockPg('sms_log').first()).operational_analysis.facts.map((f) => f.outcome);
    expect(outcomes).toEqual(['pet_needs_review', 'pet_needs_review']);
    expect(NotificationService.notifyAdmin).toHaveBeenCalled();
  });

  test('Codex #4816 r27: the event page counts activity from the effective source time, not the queue row', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const [target] = await mockPg('call_commitments').pluck('id');
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    // A scheduled send: queued at the sms_log row's time, delivered 10 min later.
    await mockPg('call_commitments').update({ sms_context: mockPg.raw("jsonb_set(sms_context, '{source_at}', to_jsonb(?::text))", [minutes(10).toISOString()]) });
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(minutes(5)), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: minutes(5),
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: minutes(5) });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    const tick = async (at) => {
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      verify.mockClear();
      return refreshSmsCommitments({ conn: mockPg, verify, now: at });
    };
    // Activity between enqueue and delivery predates the promise: no event.
    expect(await tick(minutes(12))).toMatchObject({ scanned: 0 });
    // Activity after delivery is a new event: the page picks the row up.
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'en_route', to_status: 'on_site', transitioned_at: minutes(15) });
    expect(await tick(minutes(16))).toMatchObject({ scanned: 1 });
    expect(new Date((await mockPg('call_commitments').where({ id: target }).first()).sms_context.event_seen_at).getTime())
      .toBe(minutes(6).getTime());
  });

  test('Codex #4816 r28: deferred rows move behind untried rows on the event page', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    const seed = await mockPg('call_commitments').first();
    const { id: _id, created_at: _c, updated_at: _u, ...template } = seed;
    await mockPg('call_commitments').insert(Array.from({ length: 29 }, (_, i) => ({ ...template, commitment_key: `${seed.commitment_key}:${i}`,
      evidence: JSON.stringify(seed.evidence), sms_context: JSON.stringify(seed.sms_context) })));
    await mockPg('call_commitments').update({ due_at: null });
    const ids = await mockPg('call_commitments').orderBy('id').pluck('id');
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(after), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: after,
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after });
    // Every revalidation is refused: each attempted row is deferred.
    const verify = jest.fn(async () => ({ verdict: 'fulfilled', record_type: 'visit', record_id: visit.id,
      quote: 'en route', evidence_hash: 'stale', retry_after: null }));
    const tick = async (at) => {
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      verify.mockClear();
      await refreshSmsCommitments({ conn: mockPg, verify, now: at });
      return verify.mock.calls.map(([r]) => r.id);
    };
    const first = await tick(now);
    expect(first).toEqual(ids.slice(0, 25));
    // The five never-tried rows come first on the next tick; the deferred
    // ones stay eligible behind them.
    const second = await tick(new Date(now.getTime() + 1000));
    expect(second.slice(0, 5)).toEqual(ids.slice(25));
    expect((await mockPg('call_commitments').where({ id: ids[0] }).first()).sms_context.event_seen_at).toBeUndefined();
  });

  test('Codex #4816 r32: a provider-failure backoff reached for a previous owner does not hold after a merge', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      property_id: null, quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const [target] = await mockPg('call_commitments').pluck('id');
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    const visitFor = async (customerId, propertyId, at) => {
      const [v] = await mockPg('scheduled_services').insert({ customer_id: customerId, property_id: propertyId, service_type: 'Quarterly Pest Control',
        scheduled_date: etDateString(at), window_start: '09:00:00', status: 'en_route', created_at: new Date(message.created_at.getTime() - 86400000), updated_at: at,
      }).returning('id');
      await mockPg('job_status_history').insert({ job_id: v.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: at });
    };
    const other = { id: randomUUID() };
    await mockPg('customers').insert({ id: other.id, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550105', address_line1: '300 Example Lane', city: 'Sarasota', zip: '34236' });
    const [otherProperty] = await mockPg('customer_properties').insert({ customer_id: other.id, address_line1: '300 Example Lane',
      city: 'Sarasota', zip: '34236', active: true }).returning('id');
    // The new owner's event (minute 3) is older than what the failed attempt
    // read for the old owner (minute 5).
    await visitFor(other.id, otherProperty.id, minutes(3));
    await visitFor(message.customer_id, context.properties[0].id, minutes(5));
    const verify = jest.fn(async (_row, _evidence, { now }) => ({ verdict: 'uncertain', reason: 'provider_failed', evidence_hash: 'x',
      retry_after: new Date(now.getTime() + 3600000).toISOString() }));
    const tick = async (at) => {
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      verify.mockClear();
      await refreshSmsCommitments({ conn: mockPg, verify, now: at });
      return verify.mock.calls.map(([r]) => r.id);
    };
    expect(await tick(minutes(40))).toEqual([target]);
    // Inside the backoff, with nothing new, the row yields its slot.
    expect(await tick(minutes(41))).toEqual([]);
    await mockPg('sms_log').where({ id: message.id }).update({ customer_id: other.id });
    expect(await tick(minutes(42))).toEqual([target]);
  });

  test('Codex #4816 r28: an ownership change resets the event watermark', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      property_id: null, quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const [target] = await mockPg('call_commitments').pluck('id');
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    const tick = async (at) => {
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      verify.mockClear();
      await refreshSmsCommitments({ conn: mockPg, verify, now: at });
      return verify.mock.calls.map(([r]) => r.id);
    };
    const visitFor = async (customerId, propertyId, at) => {
      const [v] = await mockPg('scheduled_services').insert({ customer_id: customerId, property_id: propertyId, service_type: 'Quarterly Pest Control',
        scheduled_date: etDateString(at), window_start: '09:00:00', status: 'en_route', created_at: new Date(message.created_at.getTime() - 86400000), updated_at: at,
      }).returning('id');
      await mockPg('job_status_history').insert({ job_id: v.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: at });
    };
    // The other customer's visit event lands at minute 5, before the old
    // owner's watermark (minute 20) — invisible until ownership moves.
    const other = { id: randomUUID() };
    await mockPg('customers').insert({ id: other.id, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550104', address_line1: '300 Example Lane', city: 'Sarasota', zip: '34236' });
    const [otherProperty] = await mockPg('customer_properties').insert({ customer_id: other.id, address_line1: '300 Example Lane',
      city: 'Sarasota', zip: '34236', active: true }).returning('id');
    await visitFor(other.id, otherProperty.id, minutes(5));
    await visitFor(message.customer_id, context.properties[0].id, minutes(20));
    expect(await tick(minutes(40))).toEqual([target]);
    expect(await tick(minutes(41))).toEqual([]);
    await mockPg('sms_log').where({ id: message.id }).update({ customer_id: other.id });
    expect(await tick(minutes(42))).toEqual([target]);
  });

  test('Codex #4816 r34: a failed visit query defers an in-window row that has only a message witness', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'callback', basis: 'request', due_at: null, property_id: null,
      quote: 'Please call me back', description: 'Please call me back' };
    await recordMessageOperations(mockPg, message, result, context);
    const [target] = await mockPg('call_commitments').pluck('id');
    expect((await mockPg('call_commitments').first()).due_basis).toBe('default_kind');
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    // An admissible call (a message witness: waits for the deadline) and a
    // visit event older than the commit grace, so a stamp would stick.
    await mockPg('call_log').insert({ customer_id: message.customer_id, direction: 'outbound',
      from_phone: numbers.locations.parrish.number, to_phone: message.from_phone, status: 'completed', duration_seconds: 90,
      transcription: 'Returned your call', created_at: minutes(2) });
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(minutes(1)), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: minutes(1),
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: minutes(1) });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    const parkFuture = () => mockPg('system_settings').insert({ key: 'sms_operations.future_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
      .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
    // Tick 1: the loader's visit query fails, so no event witness is seen and
    // the call must wait for the deadline — the row is deferred, not stamped.
    const failingConn = new Proxy(mockPg, { apply: (_t, _this, [table, ...rest]) => (
      table === 'scheduled_services' ? mockPg('scheduled_services_unavailable') : mockPg(table, ...rest)) });
    await parkFuture();
    await refreshSmsCommitments({ conn: failingConn, verify, now: minutes(20) });
    expect(verify).not.toHaveBeenCalled();
    expect((await mockPg('call_commitments').where({ id: target }).first()).sms_context.event_seen_at).toBeUndefined();
    // Tick 2: the query recovers and the event page still brings the row.
    await parkFuture();
    await refreshSmsCommitments({ conn: mockPg, verify, now: minutes(21) });
    expect(verify.mock.calls.map(([r, , opts]) => [r.id, opts.eventOnly])).toEqual([[target, true]]);
  });

  test('Codex #4816 r21: a failed evidence query leaves the visit event pending for the next tick', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const [target] = await mockPg('call_commitments').pluck('id');
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(after), window_start: '09:00:00', status: 'en_route',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: after,
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: after });
    // The visit source query fails outright this tick.
    const failingConn = new Proxy(mockPg, { apply: (target_, thisArg, [table, ...rest]) => (
      table === 'scheduled_services' ? mockPg('scheduled_services_unavailable') : mockPg(table, ...rest)) });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    expect(await refreshSmsCommitments({ conn: failingConn, verify, now })).toMatchObject({ scanned: 1, skipped_no_witness: 0 });
    expect((await mockPg('call_commitments').where({ id: target }).first()).sms_context.event_seen_at).toBeUndefined();
    await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
      .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
    await refreshSmsCommitments({ conn: mockPg, verify, now: new Date(now.getTime() + 1000) });
    expect(verify.mock.calls.map(([r]) => r.id)).toEqual([target]);
  });

  test('Codex #4816 r19/r20: the watermark never passes now minus the commit grace, and keeps microseconds', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon',
      quote: 'You still coming?', description: 'You still coming?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null });
    const [target] = await mockPg('call_commitments').pluck('id');
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    // Park the due cursor past the row before every tick (an empty page
    // wraps it), so only the event page can reach the row.
    const tick = async (at) => {
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      verify.mockClear();
      await refreshSmsCommitments({ conn: mockPg, verify, now: at });
    };
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(minutes(30)), window_start: '09:00:00', status: 'on_site',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: minutes(30),
    }).returning('id');
    // The newer transition, microsecond-stamped as database defaults are.
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'en_route', to_status: 'on_site',
      transitioned_at: mockPg.raw("?::timestamptz + interval '456 microseconds'", [minutes(30)]) });
    await tick(minutes(31));
    expect(verify.mock.calls.map(([r]) => r.id)).toEqual([target]);
    // A transaction that began before that read (transition stamped at
    // minute 25) commits after it. The watermark sits at minute 21, not 30.
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: minutes(25) });
    await tick(new Date(minutes(31).getTime() + 1000));
    expect(verify.mock.calls.map(([r]) => r.id)).toEqual([target]);
    // Once the cap passes both, the watermark is the newest transition with
    // its microseconds, and the same events are never re-selected.
    await tick(minutes(50));
    await tick(new Date(minutes(50).getTime() + 1000));
    expect(verify).not.toHaveBeenCalled();
  });

  test('inside an open window a message witness waits for the deadline: no model call, no bell, then verified once due', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'callback', basis: 'request', due_at: null,
      quote: 'Please call me back', description: 'Please call me back' };
    await recordMessageOperations(mockPg, message, result, context);
    const after = new Date(message.created_at.getTime() + 1000);
    await mockPg('call_log').insert({ customer_id: message.customer_id, direction: 'outbound',
      from_phone: numbers.locations.parrish.number, to_phone: message.from_phone, status: 'completed', duration_seconds: 90,
      transcription: 'Returned your call about the gate code', created_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'not_yet', evidence_hash: 'x', retry_after: null }));
    const early = await refreshSmsCommitments({ conn: mockPg, verify, now: new Date(after.getTime() + 1000) });
    expect(verify).not.toHaveBeenCalled();
    expect(early).toMatchObject({ scanned: 1, fulfilled: 0, skipped_not_due: 1 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    // Past the 4h callback window the same row reaches the model as before.
    await mockPg('system_settings').where({ key: 'sms_operations.fulfillment_cursor' }).del();
    const late = await refreshSmsCommitments({ conn: mockPg, verify, now: new Date(message.created_at.getTime() + 4 * 3600000 + 1000) });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(late).toMatchObject({ scanned: 1, fulfilled: 0, skipped_not_due: 0 });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('Codex #4816 r1: a logged reschedule move is a witness for "schedule_visit" but still goes through the model (service match), never a system-event close', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'schedule_visit', due_at: null,
      quote: 'Can we move to next week?', description: 'Can we move to next week?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const nextWeek = etDateString(new Date(after.getTime() + 7 * 86400000));
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Lawn',
      scheduled_date: nextWeek, window_start: '09:00:00', status: 'confirmed',
      created_at: new Date(message.created_at.getTime() - 1000), updated_at: after,
    }).returning('id');
    await mockPg('reschedule_log').insert({ scheduled_service_id: visit.id, customer_id: message.customer_id,
      original_date: etDateString(message.created_at), new_date: nextWeek, initiated_by: 'admin', created_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'different_service', evidence_hash: 'x', retry_after: null }));
    const outcome = await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('R1 owner ruling 2026-09-24 (settled r10): on-site field progress sends a NULL-due "callback" to the model, which may close it', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'callback', due_at: null,
      quote: 'Can you call me back?', description: 'Can you call me back?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Lawn',
      scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'on_site',
      created_at: new Date(message.created_at.getTime() - 1000),
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'en_route', to_status: 'on_site', transitioned_at: after });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `visit:${visit.id}`,
      quote: 'en route/on site/completed after the request' } });
    const outcome = await refreshSmsCommitments({ conn: mockPg, now });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 1 });
    const commitment = await mockPg('call_commitments').first();
    expect(commitment.status).toBe('fulfilled');
    expect(commitment.fulfillment).toMatchObject({ verdict: 'fulfilled', basis: 'grounded_sms_request_outcome', record_type: 'visit', record_id: visit.id });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('owner ruling 2026-09-24: a NULL-due commitment with no admissible witness is never sent to the model and never bells', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null,
      quote: 'You still coming this morning?', description: 'You still coming this morning?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const now = new Date(message.created_at.getTime() + 2000);
    const outcome = await refreshSmsCommitments({ conn: mockPg, now });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0, skipped_no_witness: 1 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('Codex #4816 r2: a logged reschedule inside the 24h window reaches the model at once (service check), no bell', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'schedule_visit', due_at: null,
      quote: 'Can we move to next week?', description: 'Can we move to next week?' };
    await recordMessageOperations(mockPg, message, result, context);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const nextWeek = etDateString(new Date(after.getTime() + 7 * 86400000));
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Lawn',
      scheduled_date: nextWeek, window_start: '09:00:00', status: 'confirmed',
      created_at: new Date(message.created_at.getTime() - 1000), updated_at: after,
    }).returning('id');
    await mockPg('reschedule_log').insert({ scheduled_service_id: visit.id, customer_id: message.customer_id,
      original_date: etDateString(message.created_at), new_date: nextWeek, initiated_by: 'admin', created_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'different_service', evidence_hash: 'x', retry_after: null }));
    const outcome = await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0, skipped_not_due: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('Codex #4816 r7: a visit cancelled after a cancel ask is evidence for the model, never a no-model close', async () => {
    result.facts = [];
    // Scoped to the property: an unscoped cancel ask is never answered by a
    // cancellation (Codex #4816 r27).
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null, property_id: context.properties[0].id,
      quote: 'Please cancel my appointment', description: 'Please cancel my appointment' };
    await recordMessageOperations(mockPg, message, result, context);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({
      customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
      scheduled_date: etDateString(new Date(after.getTime() + 3 * 86400000)), window_start: '09:00:00', status: 'cancelled',
      created_at: new Date(message.created_at.getTime() - 86400000), updated_at: after,
    }).returning('id');
    await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'cancelled', transitioned_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'model_says_open', evidence_hash: 'x', retry_after: null }));
    const outcome = await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).toHaveBeenCalledTimes(1);
    const cancelled = verify.mock.calls[0][1].records.find((r) => r.type === 'visit');
    expect(cancelled).toMatchObject({ id: visit.id, status: 'cancelled' });
    expect(cancelled.text).toContain('cancelled after the request');
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0 });
  });

  test('R2 rules 1–3: an invoice paid via a settled payment after a payment "other" question reaches the model at once — money landing never closes an ask on its own', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null, property_id: null,
      quote: 'What is the Zelle number?', description: 'What is the Zelle number?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(),
      invoice_number: 'WPC-2026-0407', title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]',
      status: 'paid', paid_at: after, created_at: new Date(message.created_at.getTime() - 86400000) }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }), created_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'model_says_open', evidence_hash: 'x', retry_after: null }));
    const outcome = await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][1].records.find((r) => r.type === 'payment')).toMatchObject({ payment_source: 'invoice', invoice_id: invoice.id });
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('R2 rule 3: a payment whose settled_event_at predates the request is not evidence even though the invoice\'s own paid_at falls after it', async () => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0410',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    // The invoice write looks like it lands after the request, but the
    // underlying payment actually settled BEFORE it — rule 3 keys off the
    // payment's own settlement, never the invoice's paid_at stamp alone.
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(before),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: before.toISOString() }), created_at: before });
    const commitment = { kind: 'other', description: 'Did you receive my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(after.getTime() + 1000));
    expect(evidence.records.filter((r) => r.type === 'payment')).toHaveLength(0);
  });

  test('R2 rule 3: an ACH row created before the request but settled after it (settled_event_at, never created_at) still counts', async () => {
    const before = new Date(message.created_at.getTime() - 86400000);
    const after = new Date(message.created_at.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0414',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    // Inserted while still 'processing' (created_at predates the request);
    // the webhook flips it to paid in place without touching created_at.
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }), created_at: before, updated_at: after });
    const commitment = { kind: 'other', description: 'Did my ACH payment go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(after.getTime() + 1000));
    expect(evidence.records.filter((r) => r.type === 'payment' && r.payment_source === 'invoice').map((r) => r.invoice_id)).toEqual([invoice.id]);
  });

  test('R2 rule 4: a staff-recorded ledger prepayment with no invoice is loaded as payment evidence the model may weigh', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null, property_id: null,
      quote: 'Did you receive my Zelle prepayment?', description: 'Did you receive my Zelle prepayment?' };
    await recordMessageOperations(mockPg, message, result, context);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    // No metadata.settled_event_at — the real write never sets one (it is
    // inserted already 'paid', with no async settlement lag), so this also
    // covers the COALESCE-to-created_at fallback.
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 200, status: 'paid', payment_date: etDateString(after),
      description: 'Account credit prepayment — zelle', metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'zelle' }), created_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'model_says_open', evidence_hash: 'x', retry_after: null }));
    const outcome = await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).toHaveBeenCalledTimes(1);
    const ledger = verify.mock.calls[0][1].records.find((r) => r.type === 'payment');
    expect(ledger).toMatchObject({ payment_source: 'ledger' });
    expect(ledger.text).toContain('Payment of $200.00 by Zelle recorded');
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('R2 rule 4: a payment linked to an invoice is invoice-source evidence, never double-counted on the ledger leg', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0411',
      title: 'Quarterly Pest Control', total: 50, subtotal: 50, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 50, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }), created_at: after });
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 200, status: 'paid', payment_date: etDateString(after),
      description: 'Account credit prepayment — cash', metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'cash' }), created_at: after });
    const commitment = { kind: 'other', description: 'Did you receive my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(after.getTime() + 1000));
    const payments = evidence.records.filter((r) => r.type === 'payment');
    expect(payments.filter((r) => r.payment_source === 'invoice')).toHaveLength(1);
    expect(payments.filter((r) => r.payment_source === 'ledger')).toHaveLength(1);
  });

  test('R2 rule 5: money a third-party payer settles is not the customer\'s own payment (invoices.payer_id, payments.payer_id and payments.metadata.payer_id)', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const [payer] = await mockPg('payers').insert({ display_name: 'Synthetic Property Manager' }).returning('id');
    const [payerInvoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0412',
      title: 'Termite Bond', total: 400, subtotal: 400, line_items: '[]', status: 'paid', paid_at: after, payer_id: payer.id }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 400, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: payerInvoice.id, settled_event_at: after.toISOString() }), created_at: after });
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 300, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ payer_id: String(payer.id) }), created_at: after });
    // The payer column that customer-keyed payment readers exclude (waves-billing invariant 12).
    await mockPg('payments').insert({ customer_id: message.customer_id, payer_id: payer.id, amount: 200, status: 'paid',
      payment_date: etDateString(after), metadata: JSON.stringify({}), created_at: after });
    const commitment = { kind: 'other', description: 'Did you receive my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(after.getTime() + 1000));
    expect(evidence.records.filter((r) => r.type === 'payment')).toHaveLength(0);
  });

  test('R2 rule 6: for a customer with a property history, a property-scoped ask takes the invoice\'s own visit property and an unlinked ledger payment, never a payment for another property', async () => {
    await giveFormerProperty(message.customer_id);
    const [former] = await mockPg('customer_properties').where({ customer_id: message.customer_id, active: false }).pluck('id');
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null, property_id: context.properties[0].id,
      quote: 'Did you receive my payment?', description: 'Did you receive my payment?' };
    await recordMessageOperations(mockPg, message, result, context);
    const before = new Date(message.created_at.getTime() - 86400000);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [visit] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Pest Control', scheduled_date: etDateString(after), window_start: '09:00:00', status: 'completed', created_at: before }).returning('id');
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0413',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after, scheduled_service_id: visit.id }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }), created_at: after });
    // An unlinked ledger prepayment, same customer, tied to no property at all.
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 50, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'cash' }), created_at: after });
    // A payment toward a visit at the customer's former property.
    const [elsewhere] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: former,
      service_type: 'Quarterly Pest Control', scheduled_date: etDateString(after), window_start: '09:00:00', status: 'completed', created_at: before }).returning('id');
    const [elsewhereInvoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0414',
      title: 'Quarterly Pest Control', total: 95, subtotal: 95, line_items: '[]', status: 'paid', paid_at: after, scheduled_service_id: elsewhere.id }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 95, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: elsewhereInvoice.id, settled_event_at: after.toISOString() }), created_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'model_says_open', evidence_hash: 'x', retry_after: null }));
    const outcome = await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(verify).toHaveBeenCalledTimes(1);
    const paymentRecords = verify.mock.calls[0][1].records.filter((r) => r.type === 'payment');
    const linked = paymentRecords.find((r) => r.invoice_id === invoice.id);
    const other = paymentRecords.find((r) => r.invoice_id === elsewhereInvoice.id);
    const ledger = paymentRecords.find((r) => r.payment_source === 'ledger');
    expect(linked.property_id).toBe(context.properties[0].id);
    expect(other.property_id).toBe(former);
    expect(ledger.property_id).toBeNull();
    const scopedAsk = { kind: 'other', sms_context: { property_id: context.properties[0].id, money_answerable: true } };
    expect(admissibleWitness(linked, scopedAsk)).toBe(true);
    expect(admissibleWitness(ledger, scopedAsk)).toBe(true);
    expect(admissibleWitness(other, scopedAsk)).toBe(false);
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0 });
  });

  test('R2 rule 8: revalidation re-reads the payment under lock — a payment reversed since the check never grounds a fulfilled verdict', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null,
      quote: 'Did you receive my payment?', description: 'Did you receive my payment?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 200, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'cash' }), created_at: after }).returning('id');
    const commitment = { kind: 'other', description: 'Did you receive my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.type === 'payment');
    expect(witness).toMatchObject({ payment_source: 'ledger', id: payment.id });
    const verdict = { verdict: 'fulfilled', record_type: 'payment', record_id: payment.id, payment_source: 'ledger', quote: witness.text,
      evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
    await mockPg.transaction(async (trx) => {
      expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(true);
    });
    // A refund lands between the check and the close: revalidation fails closed.
    await mockPg('payments').where({ id: payment.id }).update({ status: 'refunded' });
    await mockPg.transaction(async (trx) => {
      expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(false);
    });
  });

  test('R2 rule 8: an invoice-source payment locks its settling payments row; a dispute holding or reversing it fails the close', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0802',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id }), created_at: after }).returning('id');
    const commitment = { kind: 'other', description: 'Did you receive my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.type === 'payment' && r.payment_source === 'invoice');
    expect(witness).toMatchObject({ id: payment.id, invoice_id: invoice.id });
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
    expect(grounded).toMatchObject({ verdict: 'fulfilled', record_id: payment.id, linked_record_type: 'invoice', linked_record_id: invoice.id });
    const verdict = { ...grounded, evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
    await mockPg.transaction(async (trx) => {
      expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(true);
    });
    // A dispute holding the payments row (it updates payments before the invoice): no wait, no close.
    const disputer = await mockPg.transaction();
    try {
      await disputer('payments').where({ id: payment.id }).forUpdate().first('id');
      await mockPg.transaction(async (trx) => {
        expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(false);
      });
    } finally { await disputer.rollback(); }
    // The dispute commits the reversal: the reread evidence no longer matches.
    await mockPg('payments').where({ id: payment.id }).update({ status: 'disputed' });
    await mockPg.transaction(async (trx) => {
      expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(false);
    });
  });

  test('R2 rule 10: an invoice paid on an Eastern evening reads as that Eastern day, not the next UTC day', async () => {
    const at = new Date(Math.max(message.created_at.getTime() + 1000, Date.parse('2026-01-01T00:00:00Z')));
    // 9:30 PM Eastern on the day after the text is already the next UTC day.
    const evening = new Date(`${etDateString(new Date(at.getTime() + 86400000))}T21:30:00-05:00`);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0801',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: evening }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(evening),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: evening.toISOString() }), created_at: evening });
    const commitment = { kind: 'other', description: 'Did you receive my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(evening.getTime() + 1000));
    const row = evidence.records.find((r) => r.type === 'payment' && r.payment_source === 'invoice');
    expect(row.text).toContain(`received ${etDateString(evening)}`);
    expect(row.text).not.toContain(evening.toISOString().slice(0, 10));
  });

  test('Codex #4996 r1: a cash, check or Zelle payment recorded against a self-pay invoice is that invoice\'s evidence at its visit\'s property, not an unlinked ledger row', async () => {
    const [visit] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Pest Control', scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'completed',
      created_at: new Date(message.created_at.getTime() - 86400000) }).returning('id');
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0901',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'sent', scheduled_service_id: visit.id,
      stripe_payment_intent_id: 'pi_retired_pay_page' }).returning('id');
    // What recordManualPayment (invoice-manual-payment.js) writes for a
    // self-pay invoice with no credit applied, in ONE transaction: the
    // invoice's paid and recorded stamps, its PaymentIntent cleared, and a
    // ledger row that names no invoice.
    const [manual] = await mockPg.transaction(async (trx) => {
      await trx('invoices').where({ id: invoice.id }).update({ status: 'paid', paid_at: trx.fn.now(), payment_method: 'check',
        payment_recorded_at: trx.fn.now(), stripe_payment_intent_id: null });
      return trx('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid',
        description: 'Invoice WPC-2026-0901 — check', payment_date: etDateString(new Date()) }).returning('id');
    });
    // A prepayment recorded on its own stays an unlinked ledger row.
    const [prepayment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 40, status: 'paid',
      payment_date: etDateString(new Date()), metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'cash' }),
      created_at: new Date(Date.now() + 1000) }).returning('id');
    const commitment = { kind: 'other', description: 'Did you get my check?',
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(Date.now() + 60000));
    const payments = evidence.records.filter((r) => r.type === 'payment');
    const linked = payments.find((r) => r.payment_source === 'invoice');
    expect(linked).toMatchObject({ id: manual.id, invoice_id: invoice.id, property_id: context.properties[0].id });
    // The tender rides on the invoice this payment settled.
    expect(linked.text).toContain('Payment of $125.00 by check toward invoice WPC-2026-0901');
    expect(admissibleWitness(linked, commitment)).toBe(true);
    expect(payments.filter((r) => r.payment_source === 'ledger').map((r) => r.id)).toEqual([prepayment.id]);
  });

  test('Codex #4996 r1: a staff note typed on a ledger payment (a name, phone number, email) never reaches the model', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 200, status: 'paid', payment_date: etDateString(after),
      description: 'Account credit prepayment — zelle (from Pat Example 941-555-0123 pat.example@example.invalid)',
      metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'zelle' }), created_at: after });
    const commitment = { kind: 'other', description: 'Did you receive my Zelle?',
      sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(evidence.records.find((r) => r.payment_source === 'ledger').text).toBe(`Payment of $200.00 by Zelle recorded ${etDateString(after)}`);
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    await verifySmsFulfillment(commitment, evidence, { now });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    const prompt = JSON.stringify(dispatchWithFallback.mock.calls[0]);
    for (const note of ['Pat Example', '941-555-0123', 'pat.example@example.invalid']) expect(prompt).not.toContain(note);
    expect(prompt).toContain('by Zelle');
  });

  test('Codex #4996 r1: an invoice payment reads as its number, title and settled amount, dated when the money settled — not when a late webhook stamped the invoice paid', async () => {
    const settled = new Date(message.created_at.getTime() + 1000);
    const stamped = new Date(settled.getTime() + 2 * 86400000);
    const now = new Date(stamped.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0902',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: stamped }).returning('id');
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 118.75, status: 'paid', payment_date: etDateString(settled),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: settled.toISOString() }), created_at: stamped }).returning('id');
    const commitment = { kind: 'other', description: 'Did my $118.75 payment go through?',
      sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.payment_source === 'invoice');
    expect(witness.text).toBe(`Payment of $118.75 toward invoice WPC-2026-0902 (Quarterly Pest Control) received ${etDateString(settled)}; the invoice is paid in full`);
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
    expect(grounded).toMatchObject({ verdict: 'fulfilled', record_id: payment.id, linked_record_type: 'invoice', linked_record_id: invoice.id });
    expect(new Date(grounded.matched_at).getTime()).toBe(settled.getTime());
  });

  test('Codex #4996 r1: a payment on another customer\'s account never settles this customer\'s invoice', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const otherCustomer = randomUUID();
    await mockPg('customers').insert({ id: otherCustomer, first_name: 'Other', last_name: 'Fixture', phone: '+12025550199',
      address_line1: '300 Example Lane', city: 'Sarasota', zip: '34236' });
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0903',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    const settledRow = (customerId) => ({ customer_id: customerId, amount: 125, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }), created_at: after });
    await mockPg('payments').insert(settledRow(otherCustomer));
    const commitment = { kind: 'other', description: 'Did you receive my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    expect((await loadSmsFulfillmentEvidence(mockPg, commitment, message, now)).records.filter((r) => r.type === 'payment')).toEqual([]);
    const [own] = await mockPg('payments').insert(settledRow(message.customer_id)).returning('id');
    expect((await loadSmsFulfillmentEvidence(mockPg, commitment, message, now)).records.filter((r) => r.type === 'payment'))
      .toMatchObject([{ id: own.id, invoice_id: invoice.id }]);
  });

  test('Codex #4996 r1/r12: a combined balance charge is not evidence (its partial refunds are parked off its rows); a row naming no invoice still links by its PaymentIntent', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const invoiceRow = (number, pi) => ({ customer_id: message.customer_id, token: randomUUID(), invoice_number: number,
      title: 'Quarterly Pest Control', total: 60, subtotal: 60, line_items: '[]', status: 'paid', paid_at: after, stripe_payment_intent_id: pi });
    // The third invoice shares the combined PaymentIntent with no allocation row of its own.
    const [first, second, , legacy] = await mockPg('invoices').insert([invoiceRow('WPC-2026-0911', 'pi_combined'),
      invoiceRow('WPC-2026-0912', 'pi_combined'), invoiceRow('WPC-2026-0913', 'pi_combined'), invoiceRow('WPC-2026-0914', 'pi_legacy')]).returning('id');
    // One settlement instant for every allocation of the combined charge.
    const paymentRow = (pi, metadata) => ({ customer_id: message.customer_id, amount: 60, status: 'paid', payment_date: etDateString(after),
      stripe_payment_intent_id: pi, metadata: JSON.stringify({ ...metadata, settled_event_at: after.toISOString() }), created_at: after });
    // pay-combined.js books one row per invoice the charge covers, each marked combined_payment.
    const combined = { combined_payment: true, combined_anchor_invoice_id: first.id };
    const [, , legacyPaid] = await mockPg('payments').insert([paymentRow('pi_combined', { ...combined, invoice_id: first.id }),
      paymentRow('pi_combined', { ...combined, invoice_id: second.id }), paymentRow('pi_legacy', {})]).returning('id');
    const commitment = { kind: 'other', description: 'Did both payments go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    for (let read = 0; read < 2; read += 1) {
      const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
      expect(Object.fromEntries(evidence.records.filter((r) => r.type === 'payment').map((r) => [r.invoice_id, r.id])))
        .toEqual({ [legacy.id]: legacyPaid.id });
    }
  });

  test('Codex #4996 r1: a deposit received after the question is payment evidence at its estimate\'s property; pending, refunding, refunded and earlier deposits, and other customers\', are not', async () => {
    const before = new Date(message.created_at.getTime() - 1000);
    const after = new Date(message.created_at.getTime() + 1000);
    const otherCustomer = randomUUID();
    await mockPg('customers').insert({ id: otherCustomer, first_name: 'Other', last_name: 'Fixture', phone: '+12025550199',
      address_line1: '300 Example Lane', city: 'Sarasota', zip: '34236' });
    const [estimate, foreign] = await mockPg('estimates').insert([
      { customer_id: message.customer_id, property_id: context.properties[0].id, status: 'accepted', service_interest: 'Termite' },
      { customer_id: otherCustomer, status: 'accepted', service_interest: 'Lawn' }]).returning('id');
    const deposit = (estimateId, status, receivedAt) => ({ estimate_id: estimateId, amount: 150, status, received_at: receivedAt,
      stripe_payment_intent_id: `pi_deposit_${randomUUID()}` });
    const [received, credited] = await mockPg('estimate_deposits').insert([{ ...deposit(estimate.id, 'received', after), amount: 49, card_surcharge: 1.42 },
      deposit(estimate.id, 'credited', after)]).returning('id');
    await mockPg('estimate_deposits').insert([deposit(estimate.id, 'pending', null), deposit(estimate.id, 'refunding', after),
      deposit(estimate.id, 'refunded', after), deposit(estimate.id, 'received', before), deposit(foreign.id, 'received', after)]);
    const commitment = { kind: 'other', description: 'Did my deposit go through?',
      sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(after.getTime() + 1000));
    const deposits = evidence.records.filter((r) => r.payment_source === 'deposit');
    expect(deposits.map((r) => r.id).sort()).toEqual([received.id, credited.id].sort());
    const byId = Object.fromEntries(deposits.map((r) => [r.id, r]));
    // A card deposit shows the surcharge and the charged total its statement carries.
    expect(byId[received.id]).toMatchObject({ estimate_id: estimate.id, property_id: context.properties[0].id,
      text: `Deposit of $49.00 plus a $1.42 card surcharge ($50.42 charged) on the Termite estimate received ${etDateString(after)}` });
    expect(byId[credited.id].text).toBe(`Deposit of $150.00 on the Termite estimate received ${etDateString(after)}`);
    expect(admissibleWitness(byId[received.id], commitment)).toBe(true);
  });

  test('Codex #4996 r1: a deposit witness holds its estimate at close — an estimate writer holding it, the estimate passing to another customer, or a refund starting fails the close', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const otherCustomer = randomUUID();
    await mockPg('customers').insert({ id: otherCustomer, first_name: 'Other', last_name: 'Fixture', phone: '+12025550199',
      address_line1: '300 Example Lane', city: 'Sarasota', zip: '34236' });
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, status: 'accepted', service_interest: 'Termite' }).returning('id');
    const [deposit] = await mockPg('estimate_deposits').insert({ estimate_id: estimate.id, amount: 150, status: 'received', received_at: after,
      stripe_payment_intent_id: `pi_deposit_${randomUUID()}` }).returning('id');
    const commitment = { kind: 'other', description: 'Did my deposit go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.payment_source === 'deposit');
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
    expect(grounded).toMatchObject({ verdict: 'fulfilled', record_id: deposit.id, payment_source: 'deposit',
      linked_record_type: 'estimate', linked_record_id: estimate.id });
    const verdict = { ...grounded, evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
    const closes = () => mockPg.transaction((trx) => revalidateSmsFulfillment(trx, commitment, message, verdict, now));
    expect(await closes()).toBe(true);
    const writer = await mockPg.transaction();
    try {
      await writer('estimates').where({ id: estimate.id }).forUpdate().first('id');
      expect(await closes()).toBe(false);
    } finally { await writer.rollback(); }
    await mockPg('estimates').where({ id: estimate.id }).update({ customer_id: otherCustomer });
    expect(await closes()).toBe(false);
    await mockPg('estimates').where({ id: estimate.id }).update({ customer_id: message.customer_id });
    expect(await closes()).toBe(true);
    await mockPg('estimate_deposits').where({ id: deposit.id }).update({ status: 'refunding' });
    expect(await closes()).toBe(false);
  });

  test('Codex #4996 r1: payment legs are capped on their own — a full ledger leg beside deposits is complete; one leg past its cap truncates and the other legs are cut at its floor', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const at = (seconds) => new Date(after.getTime() + seconds * 1000);
    const ledger = (seconds) => ({ customer_id: message.customer_id, amount: 10, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'cash' }), created_at: at(seconds) });
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, status: 'accepted', service_interest: 'Termite' }).returning('id');
    const deposit = (seconds) => ({ estimate_id: estimate.id, amount: 150, status: 'received', received_at: at(seconds),
      stripe_payment_intent_id: `pi_deposit_${seconds}` });
    await mockPg('payments').insert(Array.from({ length: 50 }, (_, i) => ledger(10 + i)));
    await mockPg('estimate_deposits').insert([1, 2, 3, 70, 71, 72].map(deposit));
    const commitment = { kind: 'other', description: 'Did my payments go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const now = at(120);
    const complete = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(complete.failures).toEqual([]);
    expect(complete.records.filter((r) => r.type === 'payment')).toHaveLength(56);
    // A 51st ledger row, older than the rest: that leg keeps seconds 10–59,
    // so deposits from before second 10 are cut with it.
    await mockPg('payments').insert(ledger(9));
    const truncated = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(truncated.failures).toEqual(['payment_truncated']);
    const kept = truncated.records.filter((r) => r.type === 'payment');
    expect(kept.filter((r) => r.payment_source === 'ledger')).toHaveLength(50);
    expect(kept.filter((r) => r.payment_source === 'deposit').map((r) => new Date(r.received_at).getTime()).sort((a, b) => a - b))
      .toEqual([70, 71, 72].map((seconds) => at(seconds).getTime()));
  });

  test('Codex #4996 r3 pre-push: two installments toward one invoice after the question are two witnesses, each its own payment', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 60000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0962',
      title: 'Termite Bond', total: 300, subtotal: 300, line_items: '[]', status: 'sent' }).returning('id');
    const installment = (amount, at) => ({ customer_id: message.customer_id, amount, status: 'paid', payment_date: etDateString(at),
      metadata: JSON.stringify({ invoice_id: invoice.id }), created_at: at });
    const [first, second] = await mockPg('payments').insert([installment(100, after), installment(150, new Date(after.getTime() + 30000))]).returning('id');
    const commitment = { kind: 'other', description: 'Did you get my $100 payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witnesses = evidence.records.filter((r) => r.payment_source === 'invoice');
    expect(witnesses.map((r) => r.id)).toEqual([second.id, first.id]);
    expect(new Set(witnesses.map((r) => r.ref)).size).toBe(2);
    expect(witnesses.find((r) => r.id === first.id).text).toContain('Payment of $100.00 toward invoice WPC-2026-0962');
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: `payment:${first.id}`, quote: 'Payment of $100.00' }, evidence, commitment);
    expect(grounded).toMatchObject({ verdict: 'fulfilled', record_id: first.id, linked_record_type: 'invoice', linked_record_id: invoice.id });
  });

  test('Codex #4996 r4 pre-push: a partial refund is shown to the model and fails a close it races; money refunded in full is never evidence', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0971',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id }), created_at: after }).returning('id');
    // Refunded in full but left 'paid': never money landing.
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 40, refund_amount: 40, refund_status: 'full', status: 'paid',
      payment_date: etDateString(after), metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'cash' }), created_at: after });
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, status: 'accepted', service_interest: 'Termite' }).returning('id');
    await mockPg('estimate_deposits').insert({ estimate_id: estimate.id, amount: 150, refunded_amount: 50, status: 'received', received_at: after,
      stripe_payment_intent_id: 'pi_deposit_partly_refunded' });
    const commitment = { kind: 'other', description: 'Did my payment go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const payments = evidence.records.filter((r) => r.type === 'payment');
    expect(payments.map((r) => r.payment_source).sort()).toEqual(['deposit', 'invoice']);
    expect(payments.find((r) => r.payment_source === 'deposit').text).toContain('; $50.00 of it refunded');
    const witness = payments.find((r) => r.payment_source === 'invoice');
    expect(witness.text).not.toContain('refunded');
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
    const verdict = { ...grounded, evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
    const closes = () => mockPg.transaction((trx) => revalidateSmsFulfillment(trx, commitment, message, verdict, now));
    expect(await closes()).toBe(true);
    // A partial refund lands between the check and the close.
    await mockPg('payments').where({ id: payment.id }).update({ refund_amount: 25, refund_status: 'partial' });
    expect(await closes()).toBe(false);
    const recheck = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(recheck.records.find((r) => r.id === payment.id).text).toContain('; $25.00 of it refunded');
  });

  test('Codex #4996 r3: a partial payment on an invoice still open is money landing, and reads as partial', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0961',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'sent' }).returning('id');
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 50, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id }), created_at: after }).returning('id');
    const commitment = { kind: 'other', description: 'Did you get my $50?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.payment_source === 'invoice');
    expect(witness).toMatchObject({ id: payment.id, invoice_id: invoice.id,
      text: `Payment of $50.00 toward invoice WPC-2026-0961 (Quarterly Pest Control) received ${etDateString(after)}` });
    expect(witness).not.toHaveProperty('paid_in_full');
    expect(admissibleWitness(witness, commitment)).toBe(true);
    expect(evidence.records.filter((r) => r.payment_source === 'ledger')).toEqual([]);
  });

  test('Codex #4996 r8 pre-push: a visit prepayment stamp is a balance, not a receipt — neither the stamp nor its application at completion is evidence', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const completedAt = new Date(message.created_at.getTime() + 2 * 3600000);
    const now = new Date(completedAt.getTime() + 1000);
    // Stamped after the question, then applied to its invoice at completion (complete-scheduled-service.js).
    const [visit] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Pest Control', scheduled_date: etDateString(completedAt), window_start: '09:00:00', status: 'completed',
      prepaid_amount: 125, prepaid_method: 'cash', prepaid_at: after, created_at: new Date(message.created_at.getTime() - 86400000) }).returning('id');
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0952',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: completedAt,
      scheduled_service_id: visit.id }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(completedAt),
      description: 'Prepaid credit applied to invoice WPC-2026-0952', created_at: completedAt,
      metadata: JSON.stringify({ invoice_id: invoice.id, scheduled_service_id: visit.id, source: 'scheduled_service_prepaid', method: 'cash' }) });
    // A staff-recorded payment whose method was typed free-form: counted, but the text never carries the typed method.
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 40, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ method: 'Zelle from Pat Example 941-555-0123' }), created_at: after });
    const commitment = { kind: 'other', description: 'Did you get my cash payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const payments = evidence.records.filter((r) => r.type === 'payment');
    expect(payments.map((r) => r.payment_source)).toEqual(['ledger']);
    expect(payments[0].text).toBe(`Payment of $40.00 recorded ${etDateString(after)}`);
    expect(JSON.stringify(evidence.records)).not.toContain('941-555-0123');
  });

  test('Codex #4996 r8/r9: a payment shows the invoice amount beside the surcharged charge and what paid it — the card, the saved method, or the bank — and an untitled invoice shows its service', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-1001',
      title: null, service_type: 'Termite Treatment', total: 100, subtotal: 100, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    // The saved card the monthly dues charge ran on; the payment row carries no snapshot of its own.
    const [savedCard, savedBank] = await mockPg('payment_methods').insert([{ customer_id: message.customer_id, stripe_payment_method_id: `pm_synthetic_${randomUUID()}`,
      card_brand: 'MASTERCARD', last_four: '5454', method_type: 'card' },
    { customer_id: message.customer_id, stripe_payment_method_id: `pm_synthetic_${randomUUID()}`, method_type: 'ach', bank_last_four: '4321' }]).returning('id');
    // Stripe rows carry the settlement moment their writers stamp from Stripe.
    const stamped = (metadata) => JSON.stringify({ ...metadata, settled_event_at: after.toISOString() });
    const card = (extra) => ({ customer_id: message.customer_id, status: 'paid', payment_date: etDateString(after), processor: 'stripe', created_at: after,
      ...extra, metadata: stamped(JSON.parse(extra.metadata || '{}')) });
    const [, dues, bank, savedBankDues] = await mockPg('payments').insert([
      card({ amount: 102.90, base_amount_cents: 10000, surcharge_amount_cents: 290, stripe_payment_intent_id: 'pi_card_invoice',
        card_brand: 'visa', card_last_four: '4242', metadata: JSON.stringify({ invoice_id: invoice.id, payment_method: 'card' }) }),
      card({ amount: 92.57, base_amount_cents: 9000, surcharge_amount_cents: 257, stripe_payment_intent_id: 'pi_card_dues',
        payment_method_id: savedCard.id, metadata: JSON.stringify({ billed_month: '2026-09' }) }),
      card({ amount: 60, stripe_payment_intent_id: 'pi_bank', card_last_four: '6789', metadata: JSON.stringify({ payment_method: 'us_bank_account' }) }),
      // A bank autopay charge on a saved ACH method: the digits live in the method's own bank column (Codex #4996 r12).
      card({ amount: 45, stripe_payment_intent_id: 'pi_saved_bank', payment_method_id: savedBank.id, metadata: JSON.stringify({ billed_month: '2026-09' }) })]).returning('id');
    const commitment = { kind: 'other', description: 'Did my $100 termite payment go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(evidence.records.find((r) => r.payment_source === 'invoice').text)
      .toBe(`Payment of $102.90 ($100.00 plus a $2.90 card surcharge) by Visa ending 4242 toward invoice WPC-2026-1001 (Termite Treatment) received ${etDateString(after)}; the invoice is paid in full`);
    const ledger = Object.fromEntries(evidence.records.filter((r) => r.payment_source === 'ledger').map((r) => [r.id, r]));
    expect(ledger[dues.id].text)
      .toBe(`Payment of $92.57 ($90.00 plus a $2.57 card surcharge) by Mastercard ending 5454 recorded ${etDateString(after)} (monthly plan charge for 2026-09)`);
    expect(ledger[bank.id].text).toBe(`Payment of $60.00 by bank account (ACH) ending 6789 recorded ${etDateString(after)}`);
    expect(ledger[savedBankDues.id].text).toBe(`Payment of $45.00 by bank account (ACH) ending 4321 recorded ${etDateString(after)} (monthly plan charge for 2026-09)`);
    // The tender reaches the model only as text, never as fields of its own.
    for (const record of evidence.records.filter((r) => r.type === 'payment')) {
      for (const field of ['method', 'method_type', 'card_brand', 'last_four']) expect(record).not.toHaveProperty(field);
    }
  });

  test('Codex #4996 r9 review: a reconciled payment reads its tender from the invoice it settled; an earlier installment on an invoice never borrows the invoice\'s tender', async () => {
    const at = (seconds) => new Date(message.created_at.getTime() + seconds * 1000);
    const now = at(10);
    const invoiceRow = (number, extra) => ({ customer_id: message.customer_id, token: randomUUID(), invoice_number: number,
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: at(3), ...extra });
    // Staff settled one invoice after the fact through the reconcile route (admin-payments-reconcile.js), and the
    // other with a check (recordManualPayment) after a Stripe installment that left no tender on its own row.
    const [reconciled, installments] = await mockPg('invoices').insert([invoiceRow('WPC-2026-0997', { payment_method: 'zelle' }),
      invoiceRow('WPC-2026-0998', { payment_method: 'check', payment_recorded_at: at(3) })]).returning('id');
    const row = (amount, createdAt, metadata) => ({ customer_id: message.customer_id, amount, status: 'paid', payment_date: etDateString(createdAt),
      created_at: createdAt, metadata: JSON.stringify(metadata) });
    const [reconciledPaid, installment, settling] = await mockPg('payments').insert([
      row(125, at(2), { invoice_id: reconciled.id, source: 'admin_payment_reconcile' }),
      row(50, at(1), { invoice_id: installments.id }),
      row(75, at(3), {})]).returning('id');
    const commitment = { kind: 'other', description: 'Did you get my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const text = Object.fromEntries(evidence.records.filter((r) => r.type === 'payment').map((r) => [r.id, r.text]));
    expect(text[reconciledPaid.id]).toContain('Payment of $125.00 by Zelle toward invoice WPC-2026-0997');
    expect(text[settling.id]).toContain('Payment of $75.00 by check toward invoice WPC-2026-0998');
    expect(text[installment.id]).toContain('Payment of $50.00 toward invoice WPC-2026-0998');
  });

  test('Codex #4996 r10: an annual-prepay invoice takes its property from the estimate its term came from, and a scoped close holds the term and that estimate', async () => {
    await giveFormerProperty(message.customer_id);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const propertyId = context.properties[0].id;
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: propertyId,
      status: 'accepted', service_interest: 'Pest Control' }).returning('id');
    // No visit and no setup-fee claim: only the term ties this invoice to a property.
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-1002',
      title: 'Annual prepay', total: 600, subtotal: 600, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    const [term] = await mockPg('annual_prepay_terms').insert({ customer_id: message.customer_id, term_start: '2026-10-01', term_end: '2027-09-30',
      source_estimate_id: estimate.id, prepay_invoice_id: invoice.id }).returning('id');
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 600, status: 'paid', payment_date: etDateString(after),
      created_at: after, metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }) }).returning('id');
    const commitment = { kind: 'other', description: 'Did my annual payment go through?', sms_context: { property_id: propertyId, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.id === payment.id);
    expect(witness).toMatchObject({ invoice_id: invoice.id, property_id: propertyId });
    expect(admissibleWitness(witness, commitment)).toBe(true);
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
    const verdict = { ...grounded, evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
    const closes = () => mockPg.transaction((trx) => revalidateSmsFulfillment(trx, commitment, message, verdict, now));
    expect(await closes()).toBe(true);
    for (const [table, id] of [['annual_prepay_terms', term.id], ['estimates', estimate.id]]) {
      const writer = await mockPg.transaction();
      try {
        await writer(table).where({ id }).forUpdate().first('id');
        expect(await closes()).toBe(false);
      } finally { await writer.rollback(); }
    }
  });

  test('Codex #4996 r11: a Customer 360 prepay for a direct series takes its property from the series visit its setup-fee claim names, and a scoped close holds that visit', async () => {
    await giveFormerProperty(message.customer_id);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const propertyId = context.properties[0].id;
    const [seriesRoot] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: propertyId,
      service_type: 'Rodent Bait Stations', scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'confirmed',
      created_at: new Date(message.created_at.getTime() - 86400000) }).returning('id');
    // No visit on the invoice and no estimate on the claim: the series root is the only link (secure-appointment-plans.js).
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-1003',
      title: 'Rodent annual prepay', total: 480, subtotal: 480, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    await mockPg('setup_fee_claims').insert({ invoice_id: invoice.id, scheduled_service_id: seriesRoot.id, amount: 99 });
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 480, status: 'paid', payment_date: etDateString(after),
      created_at: after, metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }) }).returning('id');
    const commitment = { kind: 'other', description: 'Did my prepayment go through?', sms_context: { property_id: propertyId, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.id === payment.id);
    expect(witness).toMatchObject({ invoice_id: invoice.id, property_id: propertyId });
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
    const verdict = { ...grounded, evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
    const closes = () => mockPg.transaction((trx) => revalidateSmsFulfillment(trx, commitment, message, verdict, now));
    expect(await closes()).toBe(true);
    const writer = await mockPg.transaction();
    try {
      await writer('scheduled_services').where({ id: seriesRoot.id }).forUpdate().first('id');
      expect(await closes()).toBe(false);
    } finally { await writer.rollback(); }
  });

  test('Codex #4996 r11: money no link ties to a property belongs to the customer\'s only property, and still counts for a scoped ask once they have had another', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const propertyId = context.properties[0].id;
    // An office invoice with no visit, and the monthly autopay on no invoice.
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-1004',
      title: 'Service call', total: 95, subtotal: 95, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    const row = (amount, metadata) => ({ customer_id: message.customer_id, amount, status: 'paid', payment_date: etDateString(after),
      created_at: after, metadata: JSON.stringify({ ...metadata, settled_event_at: after.toISOString() }) });
    const [office, autopay] = await mockPg('payments').insert([row(95, { invoice_id: invoice.id }),
      row(89, { billed_month: '2026-09' })]).returning('id');
    const scoped = { kind: 'other', description: 'Did my payment go through?', sms_context: { property_id: propertyId, source_at: message.created_at.toISOString(), money_answerable: true } };
    const unscoped = { ...scoped, sms_context: { property_id: null, source_at: scoped.sms_context.source_at } };
    const payments = async (commitment) => Object.fromEntries((await loadSmsFulfillmentEvidence(mockPg, commitment, message, now)).records
      .filter((r) => r.type === 'payment').map((r) => [r.id, r]));
    const only = await payments(scoped);
    for (const id of [office.id, autopay.id]) {
      expect(only[id].property_id).toBe(propertyId);
      expect(admissibleWitness(only[id], scoped)).toBe(true);
    }
    // An unscoped ask attributes nothing: it needs no property.
    expect((await payments(unscoped))[autopay.id].property_id).toBeNull();
    // Once the customer has had another property, a payment with no link is
    // no longer attributed to either, but nothing ties it to the other one,
    // so it still counts (owner ruling 2026-09-27).
    await giveFormerProperty(message.customer_id);
    const history = await payments(scoped);
    for (const id of [office.id, autopay.id]) {
      expect(history[id].property_id).toBeNull();
      expect(admissibleWitness(history[id], scoped)).toBe(true);
    }
  });

  test('Codex #4996 r9 review: a payment naming its invoice stays on it even when another invoice\'s manual stamp shares its instant', async () => {
    const at = new Date(message.created_at.getTime() + 1000);
    const now = new Date(at.getTime() + 1000);
    // Fixed ids put the stamped invoice first in id order, so only the link ranking can pick the named one.
    const stamped = 'aaaaaaaa-0000-4000-8000-000000000001';
    const named = 'ffffffff-0000-4000-8000-000000000002';
    const invoiceRow = (id, number, extra) => ({ id, customer_id: message.customer_id, token: randomUUID(), invoice_number: number,
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: at, ...extra });
    await mockPg('invoices').insert([invoiceRow(stamped, 'WPC-2026-0999', { payment_recorded_at: at }), invoiceRow(named, 'WPC-2026-1000', {})]);
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(at),
      created_at: at, metadata: JSON.stringify({ invoice_id: named, source: 'admin_payment_reconcile' }) }).returning('id');
    const commitment = { kind: 'other', description: 'Did you get my payment?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(evidence.records.filter((r) => r.type === 'payment').map((r) => [r.id, r.invoice_id])).toEqual([[payment.id, named]]);
  });

  test('Codex #4996 r13 pre-push: a Stripe row counts only from Stripe\'s own settlement moment — a /confirm repair recorded after the question for money that landed before it never passes as new', async () => {
    const landed = new Date(message.created_at.getTime() - 3 * 86400000);
    const repaired = new Date(message.created_at.getTime() + 1000);
    const now = new Date(repaired.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-1005',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: repaired }).returning('id');
    // Booked after the question with no settlement moment: its charge could not be read.
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(repaired),
      processor: 'stripe', stripe_payment_intent_id: 'pi_repaired', created_at: repaired, metadata: JSON.stringify({ invoice_id: invoice.id }) }).returning('id');
    // Money staff record at the same moment lands when it is recorded.
    const [cash] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 40, status: 'paid', payment_date: etDateString(repaired),
      created_at: repaired, metadata: JSON.stringify({ method: 'cash' }) }).returning('id');
    const commitment = { kind: 'other', description: 'Did my payment go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const ids = async () => (await loadSmsFulfillmentEvidence(mockPg, commitment, message, now)).records.filter((r) => r.type === 'payment').map((r) => r.id);
    expect(await ids()).toEqual([cash.id]);
    // The succeeded webhook stamps Stripe's moment: before the question, so it still never counts.
    const stamp = (at) => mockPg('payments').where({ id: payment.id })
      .update({ metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: at.toISOString() }) });
    await stamp(landed);
    expect(await ids()).toEqual([cash.id]);
    // Money that truly landed after the question counts once its moment is recorded.
    await stamp(repaired);
    expect((await ids()).sort()).toEqual([payment.id, cash.id].sort());
  });

  test('Codex #4996 r9: a no-show or late-cancellation fee is not payment evidence — the webhook books it when it runs, with no settlement time of its own', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const invoiceRow = (number, title) => ({ customer_id: message.customer_id, token: randomUUID(), invoice_number: number,
      title, total: 50, subtotal: 50, line_items: '[]', status: 'paid', paid_at: after });
    const [cardHoldFee, appointmentFee, service] = await mockPg('invoices').insert([invoiceRow('WPC-2026-0991', 'One-time visit — no-show fee'),
      invoiceRow('WPC-2026-0992', 'Late-cancellation fee'), invoiceRow('WPC-2026-0993', 'Quarterly Pest Control')]).returning('id');
    // Booked by a redelivered webhook after the question, for captures that landed before it.
    const payment = (metadata) => ({ customer_id: message.customer_id, amount: 50, status: 'paid', payment_date: etDateString(after),
      processor: 'stripe', stripe_payment_intent_id: `pi_${randomUUID()}`, created_at: after,
      metadata: JSON.stringify({ ...metadata, settled_event_at: after.toISOString() }) });
    const [, , , paid] = await mockPg('payments').insert([
      payment({ purpose: 'card_hold_no_show_fee', invoice_id: cardHoldFee.id, reason: 'no_show' }),
      payment({ purpose: 'appointment_card_no_show_fee', invoice_id: appointmentFee.id }),
      // A fee's partial-refund marker names no invoice; it is still a fee.
      payment({ purpose: 'appointment_card_no_show_fee' }),
      payment({ invoice_id: service.id })]).returning('id');
    const commitment = { kind: 'other', description: 'Did my payment go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    expect(evidence.records.filter((r) => r.type === 'payment').map((r) => [r.id, r.payment_source])).toEqual([[paid.id, 'invoice']]);
  });

  test('Codex #4996 r9: a payment with a refund in flight is not evidence, and a refund starting after the check fails the close', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0994',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    const metadata = { invoice_id: invoice.id, settled_event_at: after.toISOString() };
    const [payment] = await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      processor: 'stripe', stripe_payment_intent_id: 'pi_refund_in_flight', created_at: after, metadata: JSON.stringify(metadata) }).returning('id');
    const commitment = { kind: 'other', description: 'Did my payment go through?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.id === payment.id);
    const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
    const verdict = { ...grounded, evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
    const closes = () => mockPg.transaction((trx) => revalidateSmsFulfillment(trx, commitment, message, verdict, now));
    expect(await closes()).toBe(true);
    // What StripeService.refund persists before it calls Stripe; the row stays 'paid' until Stripe answers.
    const inFlight = { ...metadata, pending_refund_key: `refund_pay_${payment.id}_rest_0`, pending_refund_request: 'rest',
      pending_refund_at: now.toISOString() };
    await mockPg('payments').where({ id: payment.id }).update({ metadata: JSON.stringify(inFlight) });
    expect((await loadSmsFulfillmentEvidence(mockPg, commitment, message, now)).records.filter((r) => r.type === 'payment')).toEqual([]);
    expect(await closes()).toBe(false);
    // Stripe rejected the refund outright: the marker is cleared and the payment stands.
    await mockPg('payments').where({ id: payment.id }).update({ metadata: JSON.stringify(metadata) });
    expect(await closes()).toBe(true);
  });

  test('Codex #4996 r9: a close on a property-scoped ask holds the visit or setup-claim estimate that ties the payment to the property', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const propertyId = context.properties[0].id;
    const [visit] = await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: propertyId,
      service_type: 'Quarterly Pest Control', scheduled_date: etDateString(message.created_at), window_start: '09:00:00', status: 'completed',
      created_at: new Date(message.created_at.getTime() - 86400000) }).returning('id');
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: propertyId,
      status: 'accepted', service_interest: 'Rodent' }).returning('id');
    const invoiceRow = (number, extra) => ({ customer_id: message.customer_id, token: randomUUID(), invoice_number: number,
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after, ...extra });
    const [visitInvoice, setupInvoice] = await mockPg('invoices').insert([invoiceRow('WPC-2026-0995', { scheduled_service_id: visit.id }),
      invoiceRow('WPC-2026-0996', { title: 'Rodent setup' })]).returning('id');
    const [claim] = await mockPg('setup_fee_claims').insert({ invoice_id: setupInvoice.id, estimate_id: estimate.id, amount: 125 }).returning('id');
    const paymentRow = (invoiceId) => ({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      created_at: after, metadata: JSON.stringify({ invoice_id: invoiceId, settled_event_at: after.toISOString() }) });
    const [visitPaid, setupPaid] = await mockPg('payments').insert([paymentRow(visitInvoice.id), paymentRow(setupInvoice.id)]).returning('id');
    const closer = (sms_context, paymentId) => async () => {
      const commitment = { kind: 'other', description: 'Did my payment go through?', sms_context: { ...sms_context, source_at: message.created_at.toISOString(), money_answerable: true } };
      const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
      const witness = evidence.records.find((r) => r.id === paymentId);
      const grounded = groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: witness.text }, evidence, commitment);
      const verdict = { ...grounded, evidence_hash: fulfillmentFingerprint(commitment, evidence).evidenceHash };
      return mockPg.transaction((trx) => revalidateSmsFulfillment(trx, commitment, message, verdict, now));
    };
    const held = async (table, id, run) => {
      const writer = await mockPg.transaction();
      try {
        await writer(table).where({ id }).forUpdate().first('id');
        return await run();
      } finally { await writer.rollback(); }
    };
    const scopedVisit = closer({ property_id: propertyId }, visitPaid.id);
    const scopedSetup = closer({ property_id: propertyId }, setupPaid.id);
    expect(await scopedVisit()).toBe(true);
    expect(await scopedSetup()).toBe(true);
    // A geocode review repointing the visit, or an estimate writer, holds the row mid-close.
    expect(await held('scheduled_services', visit.id, scopedVisit)).toBe(false);
    expect(await held('setup_fee_claims', claim.id, scopedSetup)).toBe(false);
    expect(await held('estimates', estimate.id, scopedSetup)).toBe(false);
    // An unscoped ask depends on no property, so it takes no such lock.
    expect(await held('scheduled_services', visit.id, closer({ property_id: null }, visitPaid.id))).toBe(true);
  });

  test('Codex #4996 r5: a setup-only invoice from an estimate is scoped to the estimate\'s property through its setup-fee claim', async () => {
    await giveFormerProperty(message.customer_id);
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
      status: 'accepted', service_interest: 'Rodent' }).returning('id');
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0981',
      title: 'Rodent setup', total: 199, subtotal: 199, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    await mockPg('setup_fee_claims').insert({ invoice_id: invoice.id, estimate_id: estimate.id, amount: 199 });
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 199, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id }), created_at: after });
    const commitment = { kind: 'other', description: 'Did the setup payment go through?', sms_context: { property_id: context.properties[0].id, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const witness = evidence.records.find((r) => r.payment_source === 'invoice');
    expect(witness).toMatchObject({ invoice_id: invoice.id, property_id: context.properties[0].id });
    expect(admissibleWitness(witness, commitment)).toBe(true);
  });

  test('Codex #4996 r2: a customer-level Stripe charge such as the monthly autopay is payment evidence; one an invoice claims by its PaymentIntent, or names through a dispute, counts once, on the invoice', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const invoiceRow = (number, pi) => ({ customer_id: message.customer_id, token: randomUUID(), invoice_number: number,
      title: 'Quarterly Pest Control', total: 89, subtotal: 89, line_items: '[]', status: 'paid', paid_at: after, stripe_payment_intent_id: pi });
    // The second invoice's PaymentIntent was cleared when a dispute reopened it; the won dispute restored its payment.
    const [claimed, disputed] = await mockPg('invoices').insert([invoiceRow('WPC-2026-0931', 'pi_invoice'),
      invoiceRow('WPC-2026-0932', null)]).returning('id');
    const stripeRow = (pi, metadata) => ({ customer_id: message.customer_id, amount: 89, status: 'paid', payment_date: etDateString(after),
      processor: 'stripe', stripe_payment_intent_id: pi, metadata: JSON.stringify({ ...metadata, settled_event_at: after.toISOString() }), created_at: after });
    const [autopay, claimedPaid, disputedPaid] = await mockPg('payments').insert([
      // StripeService.charge stamps the month it collects for, and no type; a retry keeps the original month.
      stripeRow('pi_autopay', { base_amount: 89, card_surcharge: 0, idempotency_key: 'monthly:synthetic:2026-08', billed_month: '2026-08' }),
      stripeRow('pi_invoice', {}),
      stripeRow('pi_disputed', { dispute_id: 'dp_synthetic', dispute_invoice_id: disputed.id })]).returning('id');
    const commitment = { kind: 'other', description: "Did this month's autopay go through?", sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const ledger = evidence.records.filter((r) => r.payment_source === 'ledger');
    expect(ledger.map((r) => r.id)).toEqual([autopay.id]);
    expect(ledger[0]).toMatchObject({ property_id: null, text: `Payment of $89.00 recorded ${etDateString(after)} (monthly plan charge for 2026-08)` });
    expect(admissibleWitness(ledger[0], commitment)).toBe(true);
    expect(Object.fromEntries(evidence.records.filter((r) => r.payment_source === 'invoice').map((r) => [r.invoice_id, r.id])))
      .toEqual({ [claimed.id]: claimedPaid.id, [disputed.id]: disputedPaid.id });
  });

  describe('Codex #4996 r1: money landing puts a payment question on the event page ahead of the cursors', () => {
    let target;
    let verify;
    const minutes = (m) => new Date(message.created_at.getTime() + m * 60000);
    const tick = async (at) => {
      // A due cursor already past the target: only the event page can reach it.
      await mockPg('system_settings').insert({ key: 'sms_operations.fulfillment_cursor', value: 'ffffffff-ffff-4fff-bfff-ffffffffffff', category: 'sms_operations' })
        .onConflict('key').merge({ value: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      verify.mockClear();
      return refreshSmsCommitments({ conn: mockPg, verify, now: at });
    };
    beforeEach(async () => {
      result.facts = [];
      result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, basis: 'request', due_at: null, due_text: 'sometime soon', property_id: null,
        quote: 'Did you get my payment?', description: 'Did you get my payment?' };
      await recordMessageOperations(mockPg, message, result, context);
      await mockPg('call_commitments').update({ due_at: null });
      [target] = await mockPg('call_commitments').pluck('id');
      verify = jest.fn(async () => ({ verdict: 'open', reason: 'no_answer', evidence_hash: 'x', retry_after: null }));
    });

    test.each([
      ['a paid payment', (at) => mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(at),
        metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'zelle' }), created_at: at, updated_at: at })],
      ['a received estimate deposit', async (at) => {
        const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, status: 'accepted', service_interest: 'Termite' }).returning('id');
        await mockPg('estimate_deposits').insert({ estimate_id: estimate.id, amount: 150, status: 'received', received_at: at, updated_at: at,
          stripe_payment_intent_id: `pi_deposit_${randomUUID()}` });
      }],
    ])('%s', async (_label, land) => {
      expect(await tick(minutes(1))).toMatchObject({ scanned: 0 });
      await land(minutes(2));
      expect(await tick(minutes(3))).toMatchObject({ scanned: 1 });
      expect(verify.mock.calls.map(([row]) => row.id)).toEqual([target]);
      expect(verify.mock.calls[0][1].records.filter((r) => r.type === 'payment')).toHaveLength(1);
    });

    test('a late webhook flipping an ACH payment to paid counts from the flip, not its settlement stamp the watermark already passed', async () => {
      await mockPg('call_commitments').where({ id: target }).update({ sms_context: mockPg.raw(
        "jsonb_set(jsonb_set(sms_context, '{event_seen_at}', to_jsonb(?::text)), '{event_seen_customer_id}', to_jsonb(?::text))",
        [minutes(5).toISOString(), message.customer_id]) });
      const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0921',
        title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: minutes(30),
        stripe_payment_intent_id: 'pi_ach' }).returning('id');
      // Inserted 'processing' an hour before the question; settled at minute
      // 2; the webhook that flips it lands at minute 30.
      await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(minutes(2)),
        stripe_payment_intent_id: 'pi_ach', metadata: JSON.stringify({ invoice_id: invoice.id, payment_state: 'paid', settled_event_at: minutes(2).toISOString() }),
        created_at: minutes(-60), updated_at: minutes(30) });
      expect(await tick(minutes(31))).toMatchObject({ scanned: 1 });
      expect(verify.mock.calls[0][1].records.find((r) => r.type === 'payment')).toMatchObject({ invoice_id: invoice.id, payment_source: 'invoice' });
    });

    test('Codex #4996 r4: money landing wakes only a row that can cite it, never a callback or report beside it', async () => {
      const { id: _id, created_at: _c, updated_at: _u, ...seed } = await mockPg('call_commitments').where({ id: target }).first();
      const [callback] = await mockPg('call_commitments').insert({ ...seed, kind: 'callback', commitment_key: `${seed.commitment_key}:callback`,
        description: 'Please call me back', evidence: JSON.stringify(seed.evidence), sms_context: JSON.stringify(seed.sms_context) }).returning('id');
      await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(minutes(2)),
        metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'zelle' }), created_at: minutes(2), updated_at: minutes(2) });
      expect(await tick(minutes(3))).toMatchObject({ scanned: 1 });
      expect(verify.mock.calls.map(([row]) => row.id)).toEqual([target]);
      expect(verify.mock.calls.map(([row]) => row.id)).not.toContain(callback.id);
    });

    test('Codex #4996 r6: an ask money can never answer (a refund request) is stamped so at intake and never woken by money', async () => {
      expect((await mockPg('call_commitments').where({ id: target }).first()).sms_context).toMatchObject({ money_answerable: true });
      // A second text from the same customer asks for a refund.
      const refundText = { ...message, id: randomUUID(), message_body: 'Please refund the double charge' };
      await mockPg('sms_log').insert(refundText);
      await recordMessageOperations(mockPg, refundText, { dropped: 0, facts: [], obligations: [{ ...result.obligations[0],
        quote: 'Please refund the double charge', description: 'Refund the double charge', answered_by_payment: false }] }, await loadMessageContext(mockPg, refundText));
      const refund = await mockPg('call_commitments').where({ sms_log_id: refundText.id }).first();
      expect(refund.sms_context).toMatchObject({ money_answerable: false });
      await mockPg('call_commitments').update({ due_at: null });
      await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(minutes(2)),
        metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'zelle' }), created_at: minutes(2), updated_at: minutes(2) });
      expect(await tick(minutes(3))).toMatchObject({ scanned: 1 });
      expect(verify.mock.calls.map(([row]) => row.id)).toEqual([target]);
    });

    test('an ask recorded without the extraction\'s judgement is never woken by money', async () => {
      await mockPg('call_commitments').where({ id: target }).update({ sms_context: mockPg.raw("sms_context - 'money_answerable'") });
      await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(minutes(2)),
        metadata: JSON.stringify({ source: 'account_credit_prepayment', method: 'zelle' }), created_at: minutes(2), updated_at: minutes(2) });
      expect(await tick(minutes(3))).toMatchObject({ scanned: 0 });
    });

    test('another customer\'s payment, a fee, a refund in flight, and a deposit being refunded, are not events', async () => {
      const otherCustomer = randomUUID();
      await mockPg('customers').insert({ id: otherCustomer, first_name: 'Other', last_name: 'Fixture', phone: '+12025550199',
        address_line1: '300 Example Lane', city: 'Sarasota', zip: '34236' });
      const paid = (customerId, metadata) => ({ customer_id: customerId, amount: 125, status: 'paid', payment_date: etDateString(minutes(2)),
        created_at: minutes(2), updated_at: minutes(2), metadata: JSON.stringify(metadata) });
      await mockPg('payments').insert([paid(otherCustomer, {}), paid(message.customer_id, { purpose: 'card_hold_no_show_fee' }),
        paid(message.customer_id, { pending_refund_key: 'refund_pay_synthetic_rest_0' }), paid(message.customer_id, { combined_payment: true })]);
      const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, status: 'accepted', service_interest: 'Termite' }).returning('id');
      await mockPg('estimate_deposits').insert({ estimate_id: estimate.id, amount: 150, status: 'refunding', received_at: minutes(2), updated_at: minutes(2),
        stripe_payment_intent_id: `pi_deposit_${randomUUID()}` });
      expect(await tick(minutes(3))).toMatchObject({ scanned: 0 });
    });
  });

  test('R2 rule 2: a non-payment "other" question is never answered by an unrelated invoice payment — the extraction did not mark it, so the payment is no witness and costs no model call', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, due_at: null, property_id: null,
      quote: 'Can my son be there for the visit?', description: 'Can my son be there for the visit?' };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0408',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: after }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(after),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: after.toISOString() }), created_at: after });
    const verify = jest.fn(async () => ({ verdict: 'open', reason: 'unrelated_payment', evidence_hash: 'x', retry_after: null }));
    expect((await mockPg('call_commitments').first()).sms_context).toMatchObject({ money_answerable: false });
    const outcome = await refreshSmsCommitments({ conn: mockPg, now, verify });
    expect(verify).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('R2: an invoice paid before the request is not payment evidence', async () => {
    const before = new Date(message.created_at.getTime() - 1000);
    const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: 'WPC-2026-0409',
      title: 'Quarterly Pest Control', total: 125, subtotal: 125, line_items: '[]', status: 'paid', paid_at: before }).returning('id');
    await mockPg('payments').insert({ customer_id: message.customer_id, amount: 125, status: 'paid', payment_date: etDateString(before),
      metadata: JSON.stringify({ invoice_id: invoice.id, settled_event_at: before.toISOString() }), created_at: before });
    const commitment = { kind: 'other', description: 'What is the Zelle number?', sms_context: { property_id: null, source_at: message.created_at.toISOString(), money_answerable: true } };
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(message.created_at.getTime() + 2000));
    expect(evidence.records.filter((r) => r.type === 'payment')).toHaveLength(0);
  });

  test.each([
    ['an unscoped ask, one active property', null, false],
    ['an unscoped ask, two active properties', null, false],
    ['an ask scoped to the cancelled visit\'s property', 'scoped', true],
  ])('Codex #4816 r14–r27: a cancellation answers a cancel ask only when its property was resolved (%s)',
    async (label, scope, admissible) => {
      result.facts = [];
      result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: true, due_at: null,
        property_id: scope === 'scoped' ? context.properties[0].id : null,
        quote: 'Please cancel my appointment', description: 'Please cancel my appointment' };
      if (label.includes('two active')) {
        await mockPg('customer_properties').insert({ id: randomUUID(), customer_id: message.customer_id,
          address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236', active: true });
      }
      await recordMessageOperations(mockPg, message, result, context);
      const [commitment] = await mockPg('call_commitments').select('*');
      expect(commitment.sms_context.property_id).toBe(scope === 'scoped' ? context.properties[0].id : null);
      expect(commitment.sms_context).not.toHaveProperty('sole_property_id');
      const after = new Date(message.created_at.getTime() + 1000);
      const [visit] = await mockPg('scheduled_services').insert({
        customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
        scheduled_date: etDateString(new Date(after.getTime() + 3 * 86400000)), window_start: '09:00:00', status: 'cancelled',
        created_at: new Date(message.created_at.getTime() - 86400000), updated_at: after,
      }).returning('id');
      await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'cancelled', transitioned_at: after });
      const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, new Date(after.getTime() + 1000));
      const record = evidence.records.find((r) => r.type === 'visit');
      expect(admissibleWitness(record, commitment, evidence.records)).toBe(admissible);
    },
  );

  // Owner ruling 2026-09-28 (reverses R3, 2026-09-24): any text a person sends,
  // or a call back a person places, after a general `other` ask closes it —
  // no model judges whether it was enough, so the bell means nobody responded.
  const generalAsk = async (quote, dueInMs = 1000) => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, quote, description: quote,
      due_at: dueInMs == null ? null : new Date(message.created_at.getTime() + dueInMs).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    return new Date(message.created_at.getTime() + 1000);
  };
  const staffText = async (body, created_at, extra = {}) => (await mockPg('sms_log').insert({ ...message, id: randomUUID(),
    direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_body: body, message_type: 'manual',
    admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', created_at, ...extra }).returning('id'))[0];
  const outboundCall = async (created_at, extra = {}) => (await mockPg('call_log').insert({ customer_id: message.customer_id,
    direction: 'outbound', from_phone: numbers.locations.parrish.number, to_phone: message.from_phone, status: 'completed',
    duration_seconds: 120, transcription: 'Talked it through with the customer.', v2_extraction_status: 'valid',
    ai_extraction_enriched: { meta: { is_voicemail: false } }, created_at, ...extra }).returning('id'))[0];

  test('owner ruling 2026-09-28 (reverses R3): the split-billing ask "separate the charges" closes on the person\'s "Done" reply, with no model call and no bell', async () => {
    const after = await generalAsk('Can you separate the charges under two payment methods?', null);
    await mockPg('call_commitments').update({ due_at: null, due_basis: null });
    const reply = await staffText('Done: your card is now the Auto Pay method.', after);
    const outcome = await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 1000) });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ scanned: 1, fulfilled: 1 });
    const row = await mockPg('call_commitments').first();
    expect(row.status).toBe('fulfilled');
    expect(row.fulfillment).toMatchObject({ verdict: 'fulfilled', basis: 'person_reply', record_type: 'sms', record_id: reply.id, quote: null });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('owner ruling 2026-09-28: a DUE general ask closes at its deadline on whatever a person replied, instead of ringing', async () => {
    const after = await generalAsk('I thought it was 125 a quarter or something');
    await staffText('You got it, let us know if you want to swap to annual prepay', after);
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 2000) })).toMatchObject({ scanned: 1, fulfilled: 1 });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('owner ruling 2026-09-28: inside the window a reply waits for the deadline (R1), then closes the ask without a bell', async () => {
    const after = await generalAsk('Did you treat my house yesterday?', 3600000);
    await staffText('Currently en route!', after);
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 1000) })).toMatchObject({ skipped_not_due: 1, fulfilled: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    const due = new Date((await mockPg('call_commitments').first()).due_at);
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(due.getTime() + 300000) })).toMatchObject({ fulfilled: 1 });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('Codex #5169 r1 P1: a text with no person\'s mark never closes a general ask — the composer\'s stamp does', async () => {
    const after = await generalAsk("What's the Zelle number?");
    const reply = await staffText('The Zelle number is 941-555-0101.', after, { admin_user_id: null });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `sms:${reply.id}`, quote: 'The Zelle number is 941-555-0101.' } });
    const now = new Date(after.getTime() + 2000);
    expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    await mockPg('sms_log').where({ id: reply.id }).update({ metadata: JSON.stringify({ human_authored: true }) });
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 1000) })).toMatchObject({ fulfilled: 1 });
    // The model saw the unmarked text once; the marked one closed without it.
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('owner ruling 2026-09-28: a call back that reached the customer closes a general ask; a robocall, a short call, voicemail, an unprocessed call or an unanswered card call never does', async () => {
    const after = await generalAsk('Do you want to assess or should I contact a rodent specialist?');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    const now = new Date(after.getTime() + 10000);
    const at = (seconds) => new Date(after.getTime() + seconds * 1000);
    await outboundCall(at(0), { source: 'collections_voice' });
    await outboundCall(at(1), { source: 'tech-click', duration_seconds: 30 });
    // Codex #5220 r1 P1: the staff leg ran 60 s or more, but the customer never talked.
    await outboundCall(at(2), { source: 'admin-click', ai_extraction_enriched: { meta: { is_voicemail: true } } });
    await outboundCall(at(3), { source: 'admin-click', v2_extraction_status: null, ai_extraction_enriched: null });
    await outboundCall(at(4), { source: 'admin-callback', metadata: { customer_leg: { status: 'no-answer', duration_seconds: 0 } } });
    expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const staffCall = await outboundCall(at(5), { source: 'admin-callback', metadata: { customer_leg: { status: 'completed', duration_seconds: 90 } } });
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 1000) })).toMatchObject({ fulfilled: 1 });
    expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ basis: 'person_reply', record_type: 'call', record_id: staffCall.id });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('owner ruling 2026-09-28: a text a person queued before the ask and that went out after it is no reply; one queued after it is', async () => {
    const after = await generalAsk('Did you treat my house yesterday?');
    const now = new Date(after.getTime() + 2000);
    const scheduledText = async (queuedAt) => {
      const queue = await staffText('We will be there Tuesday.', queuedAt, { scheduled_for: after, status: 'sent' });
      return staffText('We will be there Tuesday.', after, { metadata: { scheduled_sms_log_id: queue.id, human_authored: true } });
    };
    await scheduledText(new Date(message.created_at.getTime() - 60000));
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const reply = await scheduledText(new Date(message.created_at.getTime() + 500));
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 1000) })).toMatchObject({ fulfilled: 1 });
    expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ basis: 'person_reply', record_type: 'sms' });
    expect([reply.id]).toContain((await mockPg('call_commitments').first()).fulfillment.record_id);
  });

  describe('owner 2026-10-03: a customer who texted for a call back and then spoke with a person by phone was answered', () => {
    const callbackAsk = async ({ basis = 'request', quote = 'Can someone call me back?' } = {}) => {
      result.facts = [];
      result.obligations[0] = { ...result.obligations[0], kind: 'callback', basis, answered_by_payment: false, quote,
        description: 'call the customer back', due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
      await recordMessageOperations(mockPg, message, result, context);
      return new Date(message.created_at.getTime() + 1000);
    };
    const callIn = async (created_at, extra = {}) => (await mockPg('call_log').insert({ customer_id: message.customer_id,
      direction: 'inbound', from_phone: message.from_phone, to_phone: numbers.locations.parrish.number, status: 'completed',
      answered_by: 'human', duration_seconds: 59, transcription: 'Customer called about the gate code.',
      metadata: { ended_at: new Date(created_at.getTime() + 70000).toISOString() }, created_at, ...extra }).returning('id'))[0];

    test('a call in a person answered closes the ask at its deadline, with no model call and no bell', async () => {
      const after = await callbackAsk();
      const call = await callIn(after);
      const outcome = await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) });
      expect(outcome).toMatchObject({ scanned: 1, fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ basis: 'person_reply', record_type: 'call', record_id: call.id });
      expect(dispatchWithFallback).not.toHaveBeenCalled();
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    });

    test('voicemail, an unfinished call, a sandbox call or a call with no end after the text never closes it; a later answered call closes the alert that rang', async () => {
      const actualNotifications = jest.requireActual('../services/notification-service');
      NotificationService.notifyAdmin.mockImplementation(actualNotifications.notifyAdmin.bind(actualNotifications));
      const after = await callbackAsk();
      dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
      await callIn(after, { answered_by: 'voicemail' });
      await callIn(after, { status: 'in-progress' });
      await callIn(after, { source: 'voice_relay_sandbox' });
      // A row recovered after the call was over: Twilio's end stamp is before the text.
      await callIn(after, { metadata: { ended_at: new Date(message.created_at.getTime() - 60000).toISOString() } });
      // A recovered row with no end stamp has no trustworthy end.
      await callIn(after, { metadata: { source: 'twilio_recording_status_recovered' } });
      // A call-sheet import marks every row answered and carries no Twilio end stamp.
      await callIn(after, { metadata: null, duration_seconds: null });
      const now = new Date(after.getTime() + 120000);
      const evidence = await loadSmsFulfillmentEvidence(mockPg, await mockPg('call_commitments').first(), message, now);
      expect(evidence.records.filter((r) => r.type === 'call')).toHaveLength(0);
      expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ scanned: 1, fulfilled: 0 });
      expect(await mockPg('notifications').whereNull('done_at')).toHaveLength(1);
      const call = await callIn(new Date(now.getTime() + 60000));
      await mockPg('system_settings').where({ key: 'sms_operations.fulfillment_cursor' }).del();
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 300000) })).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ record_type: 'call', record_id: call.id });
      expect(await mockPg('notifications').whereNull('done_at')).toHaveLength(0);
    });

    test('a call that began before the text never answers it, whatever happened on it after', async () => {
      const after = await callbackAsk();
      const at = (ms) => new Date(message.created_at.getTime() + ms).toISOString();
      const before = new Date(message.created_at.getTime() - 30000);
      // The text came while the phone rang, while the customer was held, or
      // after the staff came back: the call still began before it.
      await callIn(before, { metadata: { ended_at: at(90000) } });
      await callIn(before, { metadata: { ended_at: at(400000), conference_path: { hold: { phase: 'voicemail', open_at: at(-10000), voicemail_at: at(290000) } } } });
      await callIn(before, { metadata: { ended_at: at(120000), conference_path: { hold: { phase: 'returned', open_at: at(-20000) } } } });
      await outboundCall(before, { source: 'admin-callback',
        metadata: { ended_at: at(160000), customer_leg: { status: 'completed', duration_seconds: 163 } } });
      // A row inserted after the call was over, or first written by a
      // status callback mid-call, does not say when the call began.
      await callIn(new Date(message.created_at.getTime() + 200000), { metadata: { source: 'twilio_recording_status_recovered', ended_at: at(150000) } });
      await callIn(new Date(message.created_at.getTime() + 5000), { metadata: { source: 'status_callback', inserted_on_status: 'ringing', ended_at: at(150000) } });
      const now = new Date(after.getTime() + 600000);
      const evidence = await loadSmsFulfillmentEvidence(mockPg, await mockPg('call_commitments').first(), message, now);
      expect(evidence.records.filter((r) => r.type === 'call')).toHaveLength(0);
      // A call in that began after the text counts even if the hold later sent it to voicemail.
      const spoke = await callIn(new Date(message.created_at.getTime() + 300000),
        { metadata: { ended_at: at(700000), conference_path: { hold: { phase: 'voicemail', open_at: at(360000), voicemail_at: at(660000) } } } });
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 300000) })).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ record_type: 'call', record_id: spoke.id });
    });

    test('a short staff call back that reached the customer closes the ask', async () => {
      const after = await callbackAsk();
      const short = await outboundCall(after, { source: 'admin-click', duration_seconds: 40 });
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ basis: 'person_reply', record_id: short.id });
      expect(dispatchWithFallback).not.toHaveBeenCalled();
    });

    test('a callback-card attempt closes the ask only once its customer leg completed for 60 s', async () => {
      const after = await callbackAsk();
      const card = await outboundCall(after, { source: 'admin-callback', metadata: { callback_policy: 'card' } });
      // Before the customer leg's result arrives, not even the model may cite it.
      dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `call:${card.id}`, quote: 'Talked it through with the customer.' } });
      const now = new Date(after.getTime() + 120000);
      expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ fulfilled: 0 });
      expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
      expect((await mockPg('call_commitments').first()).sms_context.fulfillment_check).toMatchObject({ verdict: 'uncertain', reason: 'invalid_witness' });
      await mockPg('call_log').where({ id: card.id }).update({ metadata: { callback_policy: 'card', customer_leg: { status: 'completed', duration_seconds: 75 } } });
      await mockPg('system_settings').where({ key: 'sms_operations.fulfillment_cursor' }).del();
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 60000) })).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ basis: 'person_reply', record_id: card.id });
      expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    });

    test('a callback-card call that reached voicemail is never a witness, even with both legs over 60 s', async () => {
      const after = await callbackAsk();
      const card = await outboundCall(after, { source: 'admin-callback', ai_extraction_enriched: { meta: { is_voicemail: true } },
        metadata: { callback_policy: 'card', customer_leg: { status: 'completed', duration_seconds: 75 } } });
      dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `call:${card.id}`, quote: 'Talked it through with the customer.' } });
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 0 });
      expect((await mockPg('call_commitments').first()).sms_context.fulfillment_check).toMatchObject({ verdict: 'uncertain', reason: 'invalid_witness' });
    });

    test('a call back that a cached "open" verdict judged is closed now, with no model call', async () => {
      const after = await callbackAsk();
      await outboundCall(after, { source: 'admin-callback', metadata: { customer_leg: { status: 'completed', duration_seconds: 163 } } });
      const now = new Date(after.getTime() + 120000);
      const row = await mockPg('call_commitments').first();
      const current = { ...row, sms_context: { ...row.sms_context, customer_id: message.customer_id } };
      const { evidenceHash } = fulfillmentFingerprint(current, await loadSmsFulfillmentEvidence(mockPg, current, message, now));
      await mockPg('call_commitments').where({ id: row.id }).update({ sms_context: { ...row.sms_context,
        fulfillment_check: { verdict: 'open', evidence_hash: evidenceHash, retry_after: null } } });
      expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ fulfilled: 1 });
      expect(dispatchWithFallback).not.toHaveBeenCalled();
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    });

    test('a call-back text that names an email address is still answered by the call', async () => {
      const after = await callbackAsk({ quote: 'Call me back about the email I sent from me@example.com' });
      const call = await callIn(after);
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ record_type: 'call', record_id: call.id });
    });

    test('a promise Waves texted to call back is kept by the customer calling in and talking to a person (owner 2026-12-26)', async () => {
      const after = await callbackAsk({ basis: 'promise' });
      const short = await callIn(after); // 59 seconds
      const open = await mockPg('call_commitments').first();
      const evidence = await loadSmsFulfillmentEvidence(mockPg, open, message, new Date(after.getTime() + 120000));
      expect(admissibleWitness(evidence.records.find((r) => r.id === short.id), open, evidence.records)).toBe(false);
      const voicemail = { metadata: { ended_at: new Date(after.getTime() + 90000).toISOString(), conference_path: { hold: { voicemail_at: new Date(after.getTime() + 20000).toISOString() } } } };
      await callIn(after, { duration_seconds: 90, recording_duration_seconds: 80, ...voicemail });
      await callIn(after, { duration_seconds: 90, recording_duration_seconds: 80, processing_status: 'spam' });
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 0 });
      const call = await callIn(after, { duration_seconds: 90, recording_duration_seconds: 80 });
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ record_type: 'call', record_id: call.id });
    });

    test('a promise Waves texted to call back is not kept by a call back later marked spam, and is by a settled one', async () => {
      const after = await callbackAsk({ basis: 'promise' });
      const leg = { source: 'admin-callback', duration_seconds: 178, metadata: { customer_leg: { status: 'completed', duration_seconds: 163 } } };
      const back = await outboundCall(after, { ...leg, processing_status: 'spam' });
      const read = async () => replyFulfillment(await loadSmsFulfillmentEvidence(mockPg, await mockPg('call_commitments').first(), message,
        new Date(after.getTime() + 120000)), await mockPg('call_commitments').first());
      expect(await read()).toBeNull();
      await mockPg('call_log').where({ id: back.id }).update({ processing_status: 'processed' });
      expect(await read()).toMatchObject({ verdict: 'fulfilled', record_id: back.id });
    });

    test('a promise Waves texted to call back is kept by an email a person sent, never by one the lead agent sent itself', async () => {
      const after = await callbackAsk({ basis: 'promise' });
      const saved = [process.env.GATE_EMAIL_OPERATIONAL_ACTIONS, process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE];
      process.env.GATE_EMAIL_OPERATIONAL_ACTIONS = 'true';
      process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE = new Date(after.getTime() - 86400000).toISOString();
      try {
        await mockPg('customers').where({ id: message.customer_id }).update({ email: 'texted@example.invalid' });
        const [sent] = await mockPg('emails').insert({ gmail_id: 'g-sent', gmail_thread_id: 't-sent', from_address: 'office@wavespestcontrol.com',
          to_address: 'texted@example.invalid', cc_address: '', bcc_address: '', label_ids: JSON.stringify(['SENT']), subject: 'Your question',
          body_text: 'Here is the answer you were waiting for.', received_at: after }).returning('id');
        const [inbox] = await mockPg('emails').insert({ gmail_id: 'g-in', gmail_thread_id: 't-sent', from_address: 'texted@example.invalid',
          label_ids: JSON.stringify(['INBOX']), draft_gmail_id: 'auto_sent:g-sent', received_at: new Date(after.getTime() - 60000) }).returning('id');
        const now = new Date(after.getTime() + 120000);
        const auto = await loadSmsFulfillmentEvidence(mockPg, await mockPg('call_commitments').first(), message, now);
        expect(auto.records.filter((r) => r.type === 'email_reply')).toHaveLength(0);
        await mockPg('emails').where({ id: inbox.id }).update({ draft_gmail_id: null });
        expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ fulfilled: 1 });
        expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ record_type: 'email_reply', record_id: sent.id });
      } finally {
        ['GATE_EMAIL_OPERATIONAL_ACTIONS', 'GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE'].forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
      }
    });

    // Any contact from a person closes it (owner 2026-12-28), by text or email ask alike.
    const sent = async (table, row) => (await mockPg(table).insert(row).returning('id'))[0];
    const portalMessage = async (at, extra = {}) => {
      const thread = await mockPg('conversations').where({ customer_id: message.customer_id, channel: 'portal' }).first('id')
        || await sent('conversations', { customer_id: message.customer_id, channel: 'portal', our_endpoint_id: 'portal' });
      return sent('messages', { conversation_id: thread.id, channel: 'portal', direction: 'outbound', author_type: 'admin', body: 'Hello', created_at: at, ...extra });
    };
    const staffText = (at, extra = {}) => sent('sms_log', { customer_id: message.customer_id, direction: 'outbound', from_phone: message.to_phone,
      to_phone: message.from_phone, message_body: 'Hello', message_type: 'manual', status: 'delivered', metadata: { human_authored: 'true' }, created_at: at, ...extra });
    const staffEmail = async (at, extra = {}) => {
      await mockPg('customers').where({ id: message.customer_id }).update({ email: 'texted@example.invalid' });
      return sent('emails', { gmail_id: 'g-any', gmail_thread_id: 't-any', from_address: 'office@wavespestcontrol.com', to_address: 'texted@example.invalid',
        cc_address: '', bcc_address: '', label_ids: JSON.stringify(['SENT']), subject: 'Hello', body_text: 'Here is your answer.', received_at: at, ...extra });
    };
    test.each([['portal_message', portalMessage], ['sms', staffText], ['email_reply', staffEmail]])(
      'a %s a person sent closes the ask at its deadline, with no model call and no bell', async (type, send) => {
        const after = await callbackAsk();
        const record = await send(after);
        expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 1 });
        expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ basis: 'person_reply', record_type: type, record_id: record.id });
        expect(dispatchWithFallback).not.toHaveBeenCalled();
        expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
      });

    test('an automatic text or email, the Waves AI in the portal, a call nobody answered and anything sent before the ask leave it open', async () => {
      const after = await callbackAsk();
      const before = new Date(message.created_at.getTime() - 60000);
      dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
      await staffText(after, { message_type: 'appointment_reminder', metadata: {} });
      await staffText(after, { metadata: {} });
      await portalMessage(after, { author_type: 'agent' });
      // An email the lead agent sent by itself: its thread's inbound row carries the stamp.
      await staffEmail(after);
      await sent('emails', { gmail_id: 'g-asked', gmail_thread_id: 't-any', from_address: 'texted@example.invalid', label_ids: JSON.stringify(['INBOX']),
        draft_gmail_id: 'auto_sent:g-any', received_at: before });
      await portalMessage(before);
      await staffText(before);
      await outboundCall(after, { source: 'admin-callback', status: 'no-answer', duration_seconds: 0, ai_extraction_enriched: null, v2_extraction_status: null });
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 0 });
      expect((await mockPg('call_commitments').first()).status).toBe('open');
    });

    test('an email ask for a call back reads the calls in a person answered too', async () => {
      await callbackAsk();
      const call = await callIn(new Date(message.created_at.getTime() + 1000));
      const row = await mockPg('call_commitments').first();
      const email = { ...row, sms_context: { ...row.sms_context, channel: 'email' } };
      const evidence = await loadSmsFulfillmentEvidence(mockPg, email, message, new Date(message.created_at.getTime() + 120000));
      expect(replyFulfillment(evidence, email)).toMatchObject({ verdict: 'fulfilled', record_id: call.id });
    });

    test('a staff call back that reached the customer closes the ask with no model call; outbound rows keep their old fields', async () => {
      const after = await callbackAsk();
      const staffCall = await outboundCall(after, { source: 'admin-callback', duration_seconds: 178,
        metadata: { customer_leg: { status: 'completed', duration_seconds: 163 } } });
      const now = new Date(after.getTime() + 120000);
      const evidence = await loadSmsFulfillmentEvidence(mockPg, await mockPg('call_commitments').first(), message, now);
      // No direction or answered_by on an outbound row: the evidence hash of
      // an ask with no call in is unchanged by this rule.
      expect(evidence.records.find((r) => r.type === 'call')).not.toHaveProperty('direction');
      expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ basis: 'person_reply', record_type: 'call', record_id: staffCall.id });
      expect(dispatchWithFallback).not.toHaveBeenCalled();
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    });

    test('a completed outbound call with no proof a person reached the customer still goes to the model', async () => {
      const after = await callbackAsk();
      await outboundCall(after, { source: 'collections_voice' });
      dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
      expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 120000) })).toMatchObject({ fulfilled: 0 });
      expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    });
  });

  test('Codex #5169 r1 P2: a general ask that names an email address still closes on a person\'s reply', async () => {
    const after = await generalAsk('Is sample.customer@example.com the email on my account?');
    await staffText('Yes, that is the email we have on file.', after);
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 2000) })).toMatchObject({ scanned: 1, fulfilled: 1 });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('owner ruling 2026-09-28: an automated notice never closes a general ask, even when the model cites it', async () => {
    const after = await generalAsk("What's the Zelle number?");
    const notice = await staffText('Your appointment is confirmed for Tuesday.', after, { message_type: 'confirmation', admin_user_id: null });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `sms:${notice.id}`, quote: 'Your appointment is confirmed for Tuesday.' } });
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 2000) })).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('staff-promise plan (2026-09-28): a promise naming a day is due 8 PM ET that day, and its bell says a promise is owed', async () => {
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual',
      admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', message_body: 'Gonna knock out your quarterly spray tomorrow' };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    const tomorrow = etDateString(addETDays(message.created_at, 1));
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, basis: 'promise', promise_firm: true,
      quote: message.message_body, description: 'knock out your quarterly spray tomorrow', due_text: 'tomorrow', due_date: tomorrow };
    await recordMessageOperations(mockPg, message, result, context);
    const row = await mockPg('call_commitments').first();
    expect(new Date(row.due_at).toISOString()).toBe(parseETDateTime(`${tomorrow}T20:00`).toISOString());
    expect(row.due_basis).toBe('default_kind');
    // The completion check reads the promised day (due_at is a UTC instant).
    expect(row.sms_context).toMatchObject({ basis: 'promise', due_date: tomorrow });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    await refreshSmsCommitments({ conn: mockPg, now: new Date(new Date(row.due_at).getTime() + 60000) });
    // Owner audit 2026-10-01: the bell names the customer and quotes the promise —
    // the slice of the text that matches this promise's description (#6056).
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('alert', 'Comms — follow up with Synthetic Fixture',
      expect.stringContaining('We said “knock out your quarterly spray tomorrow”'), expect.objectContaining({ bell: true }));
  });

  test('Codex #5248 r2: the promised item sent by an automated text closes a general staff promise', async () => {
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual',
      admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', message_body: "Ok, we'll get the prep guide today" };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, basis: 'promise', promise_firm: true,
      quote: message.message_body, description: 'get the prep guide today', due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const after = new Date(message.created_at.getTime() + 1000);
    const [guide] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_type: 'prep_guide', admin_user_id: null,
      message_body: 'Your treatment prep guide: portal.example.invalid/prep', created_at: after }).returning('id');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `sms:${guide.id}`, quote: 'Your treatment prep guide' } });
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 2000) })).toMatchObject({ scanned: 1, fulfilled: 1 });
    expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ record_type: 'sms', record_id: guide.id });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test.each([false, true])('owner ruling 2026-09-28 (Codex #5248 r3): a promise kept after its deadline rings the bell, then clears (bell suppressed: %s)', async (suppressed) => {
    const actualNotifications = jest.requireActual('../services/notification-service');
    NotificationService.notifyAdmin.mockImplementation(suppressed
      ? async () => ({ id: null, suppressed: true })
      : actualNotifications.notifyAdmin.bind(actualNotifications));
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual',
      admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', message_body: "Ok, we'll get the prep guide today" };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    const dueAt = new Date(message.created_at.getTime() + 1000);
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, basis: 'promise', promise_firm: true,
      quote: message.message_body, description: 'get the prep guide today', due_at: dueAt.toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    // The guide goes out after the deadline, and no tick ran in between.
    const late = new Date(dueAt.getTime() + 60000);
    const [guide] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_type: 'prep_guide', admin_user_id: null,
      message_body: 'Your treatment prep guide: portal.example.invalid/prep', created_at: late }).returning('id');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `sms:${guide.id}`, quote: 'Your treatment prep guide' } });
    const first = await refreshSmsCommitments({ conn: mockPg, now: new Date(late.getTime() + 2000) });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('alert', 'Comms — follow up with Synthetic Fixture',
      expect.stringContaining('done only after the promised time'), expect.objectContaining({ bell: true,
        detail: expect.stringContaining('only after the promised deadline'),
        metadata: expect.objectContaining({ verification: 'kept_late' }) }));
    if (suppressed) {
      // No bell row to find next tick, so the row closes now.
      expect(first).toMatchObject({ fulfilled: 1 });
      expect((await mockPg('call_commitments').first()).status).toBe('fulfilled');
      return;
    }
    expect(first).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(await mockPg('notifications').whereNull('read_at')).toHaveLength(1);
    await mockPg('system_settings').where({ key: 'sms_operations.fulfillment_cursor' }).del();
    const second = await refreshSmsCommitments({ conn: mockPg, now: new Date(late.getTime() + 5 * 60000) });
    expect(second).toMatchObject({ fulfilled: 1 });
    // The system closed it on proof: the bell is done, not only read.
    expect(await mockPg('notifications').whereNull('done_at')).toHaveLength(0);
    expect((await mockPg('call_commitments').first()).fulfillment).toMatchObject({ record_type: 'sms', record_id: guide.id });
    expect(await mockPg('notifications')).toHaveLength(1);
    expect(await mockPg('notifications').whereNull('read_at')).toHaveLength(0);
  });

  test('owner ruling 2026-09-28: a promise staff texted is kept by doing it — a later text carrying no person mark (a bare manual type) never closes it; the model judges', async () => {
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual',
      admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', message_body: "Ok, we'll get the prep guide today" };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, basis: 'promise',
      quote: message.message_body, description: "we'll get the prep guide today", due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    expect((await mockPg('call_commitments').first()).sms_context).toMatchObject({ basis: 'promise' });
    const after = new Date(message.created_at.getTime() + 1000);
    await mockPg('sms_log').insert({ ...message, id: randomUUID(), admin_user_id: null, message_body: 'Thanks!', created_at: after });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 2000) })).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  // Owner 2026-10-01 (false overdue bells). A promise staff made ("let us
  // shift this") that the office then resolved by a text of its own, which
  // the customer thumbed-up, rang as still owed.
  test('owner 2026-10-01: a promise staff texted is closed by a LATER staff-authored text in the thread, with no model call and no bell', async () => {
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual',
      admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', message_body: "You're right, let us shift this" };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, basis: 'promise',
      quote: message.message_body, description: 'let us shift this', due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const after = new Date(message.created_at.getTime() + 1000);
    const [resolution] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_body: 'No change: your inspection is Thursday.', created_at: after }).returning('id');
    // The customer's thumbs-up is no evidence either way.
    await mockPg('sms_log').insert({ ...message, id: randomUUID(), direction: 'inbound', from_phone: message.to_phone, to_phone: message.from_phone,
      message_type: 'sms', admin_user_id: null, status: 'received', message_body: '👍', created_at: new Date(after.getTime() + 1000) });
    const counts = await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 5000) });
    expect(counts).toMatchObject({ scanned: 1, fulfilled: 1 });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    const row = await mockPg('call_commitments').first();
    expect(row.status).toBe('fulfilled');
    expect(row.fulfillment).toMatchObject({ basis: 'person_text_after_promise', record_type: 'sms', record_id: resolution.id });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('owner 2026-10-01: an AUTOMATED text (not person-authored) after a staff promise does not close it', async () => {
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual',
      admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'delivered', message_body: "You're right, let us shift this" };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, basis: 'promise',
      quote: message.message_body, description: 'let us shift this', due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const after = new Date(message.created_at.getTime() + 1000);
    await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_type: 'appointment_reminder', admin_user_id: null,
      message_body: 'Reminder: your visit is Thursday.', created_at: after });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(after.getTime() + 2000) })).toMatchObject({ scanned: 1, fulfilled: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
  });

  test('owner ruling 2026-09-28: intake stamps the ask\'s basis, no longer reply_answerable; money_answerable is unchanged', async () => {
    await generalAsk("What's the Zelle number?");
    const { sms_context: smsContext } = await mockPg('call_commitments').first();
    expect(smsContext).toMatchObject({ basis: 'request', money_answerable: false });
    expect(smsContext).not.toHaveProperty('reply_answerable');
  });

  test('owner ruling 2026-09-28: a person_reply verdict re-proves its reply when it commits; a reply that changed since never closes', async () => {
    const after = await generalAsk('Can you separate the charges under two payment methods?');
    const reply = await staffText('Done', after);
    const now = new Date(after.getTime() + 2000);
    const row = await mockPg('call_commitments').first();
    const evidence = await loadSmsFulfillmentEvidence(mockPg, row, message, now);
    const verdict = await verifySmsFulfillment(row, evidence, { now });
    expect(verdict).toMatchObject({ verdict: 'fulfilled', basis: 'person_reply', record_type: 'sms', record_id: reply.id });
    expect(await mockPg.transaction((trx) => revalidateSmsFulfillment(trx, row, message, verdict, now))).toBe(true);
    await mockPg('sms_log').where({ id: reply.id }).update({ status: 'failed' });
    expect(await mockPg.transaction((trx) => revalidateSmsFulfillment(trx, row, message, verdict, now))).toBe(false);
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test.each([
    ['callback', 4], ['send_appointment_confirmation', 4],
    ['schedule_visit', 24], ['send_estimate', 24], ['other', 24],
    ['send_report', 24], ['send_paperwork', 24], ['technician_follow_up', 24],
  ])('R5 owner ruling 2026-09-24: a %s request with no stated due_at gets a %ih default deadline (due_basis default_kind)', async (kind, hours) => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind, basis: 'request', due_at: null,
      quote: `Please handle this ${kind} request`, description: `Please handle this ${kind} request` };
    await recordMessageOperations(mockPg, message, result, context);
    const row = await mockPg('call_commitments').first();
    expect(row.due_basis).toBe('default_kind');
    expect(new Date(row.due_at).getTime()).toBe(message.created_at.getTime() + hours * 3600000);
  });

  test('R5: any promise-basis obligation gets a 48h default deadline regardless of kind (owner ruling 2026-09-24, late)', async () => {
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: 'callback', basis: 'promise', due_at: null,
      quote: "I'll call you back", description: "I'll call you back" };
    await recordMessageOperations(mockPg, message, result, context);
    const row = await mockPg('call_commitments').first();
    expect(row.due_basis).toBe('default_kind');
    expect(new Date(row.due_at).getTime()).toBe(message.created_at.getTime() + 48 * 3600000);
  });

  test('R5: a stated due_at keeps due_basis "stated" and is never overridden by the per-kind default', async () => {
    result.facts = [];
    const stated = new Date(message.created_at.getTime() + 3600000).toISOString();
    result.obligations[0] = { ...result.obligations[0], kind: 'callback', basis: 'request', due_at: stated,
      quote: 'Call me back at 5pm', description: 'Call me back at 5pm' };
    await recordMessageOperations(mockPg, message, result, context);
    const row = await mockPg('call_commitments').first();
    expect(row.due_basis).toBe('stated');
    expect(new Date(row.due_at).toISOString()).toBe(stated);
  });

  test('reading a bell leaves work open and an open bell stays the one standing row, however old', async () => {
    const actualNotifications = jest.requireActual('../services/notification-service');
    NotificationService.notifyAdmin.mockImplementation(actualNotifications.notifyAdmin.bind(actualNotifications));
    result.obligations[0].due_at = new Date(message.created_at.getTime() + 1000).toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const verify = jest.fn().mockResolvedValue({ verdict: 'open' });
    const now = new Date(message.created_at.getTime() + 2000);
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    const first = await mockPg('notifications').first();
    expect(first.read_at).toBeNull();
    await mockPg('notifications').where({ id: first.id }).update({ read_at: now });
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    expect(await mockPg('notifications')).toHaveLength(1);
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    await mockPg('notifications').where({ id: first.id }).update({ created_at: new Date(Date.now() - 25 * 3600000) });
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    // A promise rings once: the open row of a day ago is refreshed, never joined by a second row.
    expect(await mockPg('notifications')).toHaveLength(1);
    expect((await mockPg('call_commitments').first()).status).toBe('open');
  });

  test('a merge updates bell ownership of an old open bell', async () => {
    const actualNotifications = jest.requireActual('../services/notification-service');
    NotificationService.notifyAdmin.mockImplementation(actualNotifications.notifyAdmin.bind(actualNotifications));
    result.obligations[0].due_at = new Date(message.created_at.getTime() + 1000).toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const verify = jest.fn().mockResolvedValue({ verdict: 'open' });
    const now = new Date(message.created_at.getTime() + 2000);
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    const oldBell = await mockPg('notifications').first();
    await mockPg('notifications').where({ id: oldBell.id }).update({ created_at: new Date(Date.now() - 25 * 3600000) });
    const winner = randomUUID();
    await mockPg('customers').insert({ id: winner, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550103', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
    await mockPg('sms_log').where({ id: message.id }).update({ customer_id: winner });
    await refreshSmsCommitments({ conn: mockPg, verify, now });
    const bells = await mockPg('notifications');
    expect(bells).toHaveLength(1);
    for (const bell of bells) {
      expect(bell.link).toBe(`/admin/customers?customerId=${winner}&tab=comms`);
      expect(bell.metadata.customerId).toBe(winner);
    }
    // The one alert left open is the surviving customer's.
    expect(bells.filter((bell) => !bell.done_at).map((bell) => bell.metadata.dedupeKey)).toEqual([`sms-commitment-customer:${winner}`]);
  });

  test('suppressed estimate sends and manual acceptance are not delivery witnesses', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const base = { customer_id: message.customer_id, property_id: context.properties[0].id,
      status: 'sent', service_interest: 'Quarterly lawn', sent_at: after };
    const [delivered] = await mockPg('estimates').insert({ ...base, sent_at: null,
      estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    await mockPg('estimates').insert([
      { ...base, price_locked_by: null, accepted_at: null, estimate_data: {} },
      { ...base, price_locked_by: 'manual_accept', accepted_at: after, estimate_data: {} },
      { ...base, price_locked_by: null, accepted_at: null,
        estimate_data: { deliveryState: { lastDeliveredAt: new Date(message.created_at.getTime() - 1000).toISOString() } } },
    ]);
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    expect(evidence.records.filter((r) => r.type === 'estimate').map((r) => r.id)).toEqual([delivered.id]);
  });

  test('thirty deleted-customer messages cannot block the next active customer', async () => {
    await mockPg('customers').where({ id: message.customer_id }).update({ deleted_at: new Date() });
    await mockPg('sms_log').insert(Array.from({ length: 29 }, () => ({ ...message, id: randomUUID() })));
    const customerId = randomUUID();
    await mockPg('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550103', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
    const active = { ...message, id: randomUUID(), customer_id: customerId, from_phone: '+12025550103',
      to_phone: numbers.locations.parrish.number, created_at: new Date(message.created_at.getTime() + 1000) };
    await mockPg('sms_log').insert(active);
    process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE = new Date(message.created_at.getTime() - 1000).toISOString();
    const extract = jest.fn().mockResolvedValue({ facts: [], obligations: [], dropped: 0 });
    const outcome = await runSmsOperationalActions({ conn: mockPg, extract, now: new Date(active.created_at.getTime() + 1000) });
    expect(outcome).toEqual({ processed: 1, failed: 0, skipped: 0 });
    expect(extract).toHaveBeenCalledTimes(1);
    expect((await mockPg('sms_log').where({ id: active.id }).first()).operational_analysis).not.toBeNull();
  });

  test('rollback refuses to destroy recorded SMS obligations and analysis', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    await expect(migration.down(mockPg)).rejects.toThrow('disable the gate');
    expect(await mockPg('call_commitments')).toHaveLength(1);
  });

  test.each([
    ['lead FK', 'fk', false, false, true],
    ['lead mirror', 'mirror', false, false, true],
    ['conflicting unknown owner', 'fk', true, false, false],
    ['phone only', 'none', false, false, false],
    ['archived lead', 'fk', false, true, false],
  ])('commercial estimate ownership: %s', async (_label, link, conflict, archived, matches) => {
    const after = new Date(message.created_at.getTime() + 1000);
    const [lead] = await mockPg('leads').insert({ customer_id: message.customer_id,
      phone: message.from_phone, status: 'estimate_sent', deleted_at: archived ? after : null }).returning('id');
    const data = { deliveryState: { lastDeliveredAt: after.toISOString() }, ...(link === 'mirror' ? { lead_id: lead.id } : {}) };
    const [estimate] = await mockPg('estimates').insert({ customer_id: null, property_id: null,
      customer_phone: message.from_phone, status: 'sent', service_interest: 'Commercial lawn',
      address: '100 Example Lane, Sarasota, FL 34236', estimate_data: data }).returning('id');
    if (link === 'fk') await mockPg('leads').where({ id: lead.id }).update({ estimate_id: estimate.id });
    if (conflict) await mockPg('leads').insert({ customer_id: null, phone: message.from_phone,
      status: 'estimate_sent', estimate_id: estimate.id });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    const candidates = evidence.records.filter((row) => row.type === 'estimate');
    expect(candidates.map((row) => row.id)).toEqual(matches ? [estimate.id] : []);
    if (matches) {
      const commitment = { kind: 'send_estimate', sms_context: { source_at: message.created_at,
        property_id: context.properties[0].id } };
      expect(admissibleWitness(candidates[0], commitment)).toBe(true);
      await mockPg('customer_properties').where({ id: context.properties[0].id }).update({ address_line2: 'Unit 2' });
      const changed = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
      expect(admissibleWitness(changed.records.find((row) => row.id === estimate.id), commitment)).toBe(false);
    }
  });

  test.each(['send_report', 'send_paperwork'])('staff can close verified %s and stop its rolling bell', async (kind) => {
    const actualNotifications = jest.requireActual('../services/notification-service');
    NotificationService.notifyAdmin.mockImplementation(actualNotifications.notifyAdmin.bind(actualNotifications));
    message.message_body = kind === 'send_report' ? 'Please send the report.' : 'Please send the paperwork.';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind, quote: message.message_body,
      description: message.message_body, due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const now = new Date(message.created_at.getTime() + 2000);
    await refreshSmsCommitments({ conn: mockPg, now, verify: async () => ({ verdict: 'uncertain' }) });
    const [row] = await listSmsCommitments(mockPg, { customerId: message.customer_id, now });
    expect(row).toMatchObject({ kind, overdue: true });
    expect(await listOpenCommitments(mockPg)).toEqual([]);
    expect((await mockPg('notifications').first()).read_at).toBeNull();
    await applySmsCommitmentUpdate(mockPg, row.id, { customerId: message.customer_id, action: 'fulfill', reviewedBy: randomUUID() });
    expect(await mockPg('call_commitments').first()).toMatchObject({ status: 'fulfilled', human_state: 'confirmed' });
    expect((await mockPg('notifications').first()).read_at).not.toBeNull();
    const audits = await mockPg('audit_log').where({ action: 'sms.commitment.fulfill' });
    expect(audits).toHaveLength(1);
    expect(audits[0].actor_type).toBe('technician');
    expect(await listSmsCommitments(mockPg, { customerId: message.customer_id })).toEqual([]);
    expect(await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 25 * 3600000) })).toMatchObject({ scanned: 0 });
    expect(await mockPg('notifications')).toHaveLength(1);
  });

  test.each(['cancelled', 'bounced', 'changed_text'])('changed completion evidence stays open: %s', async (change) => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    const isVisit = change === 'cancelled';
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], kind: isVisit ? 'schedule_visit' : 'send_appointment_confirmation',
      quote: isVisit ? 'Schedule the visit' : 'Send confirmation to synthetic@example.invalid', due_at: after.toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    const table = isVisit ? 'scheduled_services' : 'email_messages';
    const [witness] = await mockPg(table).insert(isVisit ? {
      customer_id: message.customer_id, property_id: context.properties[0].id,
      service_type: 'Quarterly Lawn', scheduled_date: etDateString(now), window_start: '09:00:00', status: 'confirmed', created_at: after,
    } : { recipient_type: 'customer', recipient_id: message.customer_id, recipient_email_snapshot: 'synthetic@example.invalid',
      status: 'delivered', sent_at: after, delivered_at: after, text_snapshot: 'Your appointment is confirmed' }).returning('id');
    const type = isVisit ? 'visit' : 'email_delivery';
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `${type}:${witness.id}`,
      quote: isVisit ? 'Quarterly Lawn' : 'Your appointment is confirmed' } });
    const verify = async (row, evidence, opts) => {
      const verdict = await verifySmsFulfillment(row, evidence, opts);
      expect(verdict.verdict).toBe('fulfilled');
      await mockPg(table).where({ id: witness.id }).update(isVisit ? { status: 'cancelled' }
        : change === 'bounced' ? { status: 'bounced', bounced_at: now } : { text_snapshot: 'Please ignore the prior confirmation' });
      return verdict;
    };
    expect(await refreshSmsCommitments({ conn: mockPg, now, verify })).toMatchObject({ fulfilled: 0 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('a busy estimate witness skips without waiting under the customer lock and can close later', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    result.facts = [];
    result.obligations[0].due_at = after.toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const commitment = await mockPg('call_commitments').first();
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id,
      property_id: context.properties[0].id, status: 'sent', service_interest: 'Lawn',
      estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled',
      record_ref: `estimate:${estimate.id}`, quote: 'Lawn' } });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const verdict = await verifySmsFulfillment(commitment, evidence, { now });
    expect(verdict.verdict).toBe('fulfilled');
    const estimateWriter = await mockPg.transaction();
    try {
      await estimateWriter('estimates').where({ id: estimate.id }).forUpdate().first();
      await mockPg.transaction(async (trx) => {
        await trx.raw("SET LOCAL lock_timeout = '500ms'");
        await trx('customers').where({ id: message.customer_id }).forUpdate().first();
        expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(false);
      });
    } finally {
      await estimateWriter.rollback();
    }
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ fulfilled: 1 });
    expect((await mockPg('call_commitments').first()).status).toBe('fulfilled');
  });

  test('a lead-addressed proposal cannot close while the lead that owns it is being deleted', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const now = new Date(after.getTime() + 1000);
    result.facts = [];
    result.obligations[0].due_at = after.toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const commitment = await mockPg('call_commitments').first();
    // An unowned commercial proposal: the estimate carries no customer_id and
    // is this customer's only through the lead that names it.
    const [estimate] = await mockPg('estimates').insert({ customer_id: null,
      property_id: context.properties[0].id, status: 'sent', service_interest: 'Lawn',
      estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    const [lead] = await mockPg('leads').insert({ customer_id: message.customer_id, estimate_id: estimate.id }).returning('id');
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled',
      record_ref: `estimate:${estimate.id}`, quote: 'Lawn' } });
    const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
    const verdict = await verifySmsFulfillment(commitment, evidence, { now });
    expect(verdict.verdict).toBe('fulfilled');
    const leadDeleter = await mockPg.transaction();
    try {
      // The soft delete holds the lead row; the estimate it points at is
      // untouched, so only a lock on the lead itself can fence this verdict.
      await leadDeleter('leads').where({ id: lead.id }).forUpdate().first();
      await mockPg.transaction(async (trx) => {
        await trx.raw("SET LOCAL lock_timeout = '500ms'");
        await trx('customers').where({ id: message.customer_id }).forUpdate().first();
        expect(await revalidateSmsFulfillment(trx, commitment, message, verdict, now)).toBe(false);
      });
    } finally {
      await leadDeleter.rollback();
    }
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(await refreshSmsCommitments({ conn: mockPg, now })).toMatchObject({ fulfilled: 1 });
    expect((await mockPg('call_commitments').first()).status).toBe('fulfilled');
  });

  test.each(['failed', 'undelivered', 'unattributed'])('outbound %s during extraction cannot create a promise', async (status) => {
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone,
      message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'sent', message_body: "I'll send the estimate" };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], quote: message.message_body, basis: 'promise' };
    await mockPg('sms_log').where({ id: message.id }).update(status === 'unattributed' ? { admin_user_id: null } : { status });
    expect(await recordMessageOperations(mockPg, message, result, context)).toEqual({ skipped: 'source_changed' });
    expect(await mockPg('call_commitments')).toEqual([]);
    expect((await mockPg('sms_log').first()).operational_analysis).toBeNull();
  });

  test.each(['failed', 'undelivered'])('a captured outbound promise still follows up after %s', async (status) => {
    message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone,
      message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104', status: 'sent', message_body: "I'll send the estimate" };
    await mockPg('sms_log').where({ id: message.id }).update(message);
    context = await loadMessageContext(mockPg, message);
    result.facts = [];
    result.obligations[0] = { ...result.obligations[0], quote: message.message_body, basis: 'promise',
      due_at: new Date(message.created_at.getTime() + 1000).toISOString() };
    await recordMessageOperations(mockPg, message, result, context);
    await mockPg('sms_log').where({ id: message.id }).update({ status });
    const verify = jest.fn(async () => ({ verdict: 'open' }));
    await refreshSmsCommitments({ conn: mockPg, now: new Date(message.created_at.getTime() + 2000), verify });
    expect(verify).toHaveBeenCalledTimes(1);
    expect((await mockPg('call_commitments').first()).status).toBe('open');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('alert', expect.any(String), expect.any(String),
      expect.objectContaining({ metadata: expect.objectContaining({ triggerKey: 'sms_operational_followup' }) }));
  });

  test('disabled automation keeps recorded open work readable', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    process.env.GATE_SMS_COMMITMENT_FOLLOWUP = 'false';
    expect(await listSmsCommitments(mockPg, { customerId: message.customer_id })).toHaveLength(1);
  });

  test.each([
    ['100 Example Ln, Sarasota, FL 34236, USA', true],
    ['100 Example Lane, Sarasota, FL, 34236', true],
    ['100 Example Lane, Sarasota, 34236', true],
    ['100 Example Lane, Another City, FL 34236', false],
    ['100 Example Lane, Unit 2, Sarasota, FL 34236', false],
  ])('formatted estimate address is property scoped: %s', async (address, allowed) => {
    const after = new Date(message.created_at.getTime() + 1000);
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id,
      address, service_interest: 'Lawn', estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    expect(admissibleWitness(evidence.records.find((r) => r.id === estimate.id), { kind: 'send_estimate',
      sms_context: { source_at: message.created_at, property_id: context.properties[0].id } })).toBe(allowed);
  });

  test.each([
    ['100 Example Lane, Sarasota, FL', null, '34285', false],
    ['100 Example Lane, FL, 34236', 'Sarasota', null, false],
    ['100 Example Lane', 'Sarasota', '34236', false],
    ['100 Example Lane, Sarasota, FL', null, null, false],
    ['100 Example Lane, Sarasota, FL', 'Sarasota', null, true],
    ['100 Example Lane, FL, 34236', null, '34236', true],
    ['100 Example Lane', null, null, true],
  ])('estimate locality needs shared evidence: %s / %s / %s', async (address, city, zip, allowed) => {
    await mockPg('customer_properties').where({ id: context.properties[0].id }).update({ city, zip });
    const after = new Date(message.created_at.getTime() + 1000);
    const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id,
      address, service_interest: 'Lawn', estimate_data: { deliveryState: { lastDeliveredAt: after.toISOString() } } }).returning('id');
    const evidence = await loadSmsFulfillmentEvidence(mockPg, {}, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    expect(admissibleWitness(evidence.records.find((r) => r.id === estimate.id), { kind: 'send_estimate',
      sms_context: { source_at: message.created_at, property_id: context.properties[0].id } })).toBe(allowed);
  });

  test('unrelated recurring schedules cannot truncate a scoped completion witness', async () => {
    const after = new Date(message.created_at.getTime() + 1000);
    const otherProperty = randomUUID();
    await mockPg('customer_properties').insert({ id: otherProperty, customer_id: message.customer_id,
      address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236', active: true });
    const base = { customer_id: message.customer_id, service_type: 'Lawn', status: 'confirmed',
      scheduled_date: etDateString(after), window_start: '09:00:00' };
    await mockPg('scheduled_services').insert(Array.from({ length: 60 }, () => ({ ...base,
      property_id: otherProperty, created_at: after })));
    await mockPg('scheduled_services').insert(Array.from({ length: 60 }, () => ({ ...base,
      property_id: context.properties[0].id, created_at: new Date(message.created_at.getTime() - 1000) })));
    const [visit] = await mockPg('scheduled_services').insert({ ...base, property_id: context.properties[0].id,
      created_at: after }).returning('id');
    const evidence = await loadSmsFulfillmentEvidence(mockPg, { kind: 'schedule_visit',
      sms_context: { property_id: context.properties[0].id } }, message, new Date(after.getTime() + 1000));
    expect(evidence.failures).toEqual([]);
    expect(evidence.records.filter((r) => r.type === 'visit').map((r) => r.id)).toEqual([visit.id]);
  });

  test('a human dismissal during verification wins over the stale automatic verdict', async () => {
    result.obligations[0].due_at = new Date(message.created_at.getTime() + 1000).toISOString();
    await recordMessageOperations(mockPg, message, result, context);
    const row = await mockPg('call_commitments').first();
    await refreshSmsCommitments({ conn: mockPg, now: new Date(message.created_at.getTime() + 2000), verify: async () => {
      await applySmsCommitmentUpdate(mockPg, row.id, { customerId: message.customer_id, action: 'dismiss', reviewedBy: randomUUID() });
      return { verdict: 'fulfilled' };
    } });
    expect((await mockPg('call_commitments').first()).status).toBe('dismissed');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('staff closure preserves source ownership, archive and disabled-gate fences', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    const row = await mockPg('call_commitments').first();
    const update = { customerId: message.customer_id, action: 'fulfill', reviewedBy: randomUUID() };
    await expect(applySmsCommitmentUpdate(mockPg, row.id, { ...update, customerId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await mockPg('customers').where({ id: message.customer_id }).update({ deleted_at: new Date() });
    await expect(applySmsCommitmentUpdate(mockPg, row.id, update)).rejects.toMatchObject({ status: 409 });
    await mockPg('customers').where({ id: message.customer_id }).update({ deleted_at: null });
    process.env.GATE_SMS_COMMITMENT_FOLLOWUP = 'false';
    await expect(applySmsCommitmentUpdate(mockPg, row.id, update)).rejects.toMatchObject({ status: 409 });
    expect((await mockPg('call_commitments').first()).status).toBe('open');
  });

  test('a missing critical closure audit rolls back the human verdict', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    const row = await mockPg('call_commitments').first();
    await mockPg.schema.renameTable('audit_log', 'audit_log_unavailable');
    try {
      await expect(applySmsCommitmentUpdate(mockPg, row.id, { customerId: message.customer_id,
        action: 'fulfill', reviewedBy: randomUUID() })).rejects.toThrow();
      expect(await mockPg('call_commitments').first()).toMatchObject({ status: 'open', human_state: null });
    } finally {
      await mockPg.schema.renameTable('audit_log_unavailable', 'audit_log');
    }
  });

  test('changing the commitment gate during extraction retries before any profile or ledger write', async () => {
    process.env.GATE_SMS_COMMITMENT_FOLLOWUP = 'false';
    expect(await recordMessageOperations(mockPg, message, result, context)).toEqual({ skipped: 'gate_changed' });
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('call_commitments')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis).toBeNull();
    context = await loadMessageContext(mockPg, message);
    expect(context.captureCommitments).toBe(false);
    await recordMessageOperations(mockPg, message, { ...result, obligations: [] }, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect(await mockPg('call_commitments')).toHaveLength(0);
  });


  describe('owner report 2026-10-22: the later thread settles a follow-up, and one text rings one alert', () => {
    const STAFF = '00000000-0000-4000-8000-000000000104';
    const isThread = (request) => request.promptVersion.endsWith(':thread');
    const at = (ms) => new Date(message.created_at.getTime() + ms);
    const DAY = 24 * 3600 * 1000;
    const addCommitment = async (over = {}) => (await mockPg('call_commitments').insert({ sms_log_id: message.id,
      commitment_key: randomUUID(), party: 'waves', kind: 'send_report', description: 'send the service report', channel: 'sms',
      due_at: at(3600000), due_basis: 'default_kind', source: 'ai', extractor_version: 'test',
      evidence: JSON.stringify([{ quote: 'can you help me with the Service Report?', sms_log_id: message.id, matched: true, speaker: 'caller' }]),
      sms_context: { basis: 'request', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at },
      ...over }).returning('*'))[0];
    const text = (body, { direction = 'inbound', ms, ...over } = {}) => mockPg('sms_log').insert({ id: randomUUID(), customer_id: message.customer_id,
      direction, message_body: body, created_at: at(ms), status: direction === 'inbound' ? 'received' : 'sent',
      from_phone: direction === 'inbound' ? message.from_phone : message.to_phone,
      to_phone: direction === 'inbound' ? message.to_phone : message.from_phone,
      ...(direction === 'outbound' ? { message_type: 'manual', admin_user_id: STAFF } : {}), ...over }).returning('id').then(([row]) => row.id);
    // The customer's one open alert, listing the given follow-ups.
    const staleAlert = (ids) => mockPg('notifications').insert({ id: randomUUID(), recipient_type: 'admin', category: 'alert',
      title: 'Comms — send Synthetic Fixture the report', body: 'old',
      metadata: JSON.stringify({ dedupeKey: `sms-commitment-customer:${message.customer_id}`, triggerKey: 'sms_operational_followup',
        customerId: message.customer_id, sms_log_id: message.id, commitment_id: ids[0], commitment_ids: ids }) }).returning('id').then(([row]) => row.id);
    // Record checks say "cannot tell"; the thread lane answers as the test sets it.
    const answer = (thread) => dispatchWithFallback.mockImplementation(async (policy, request) => (isThread(request)
      ? { ok: true, json: thread } : { ok: true, json: { verdict: 'uncertain', record_ref: null, quote: null } }));
    const threadCalls = () => dispatchWithFallback.mock.calls.filter(([, request]) => isThread(request));
    const now = () => at(3 * DAY);

    beforeEach(async () => {
      await mockPg('sms_log').where({ id: message.id }).update({ message_body: 'can you help me with the Service Report?' });
      message.message_body = 'can you help me with the Service Report?';
    });

    test('the real case: the customer later says they got the report, so the follow-up closes and its alert is done', async () => {
      const ask = await addCommitment();
      const promise = await addCommitment({ party: 'waves', description: 'get it to you tonite',
        sms_context: { basis: 'promise', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at } });
      await text('Yes, get it to you tonite', { direction: 'outbound', ms: 60000 });
      await text('We sent it out this morning to the email on file', { direction: 'outbound', ms: DAY + 3600000 });
      const confirmation = await text('Got the report! Thanks for your help!', { ms: 2 * DAY });
      const alertId = await staleAlert([ask.id]);
      answer({ verdict: 'completed', record_ref: `sms:${confirmation}`, quote: 'Got the report!' });
      expect(await refreshSmsCommitments({ conn: mockPg, now: now() })).toMatchObject({ fulfilled: 2 });
      for (const row of [ask, promise]) {
        const closed = await mockPg('call_commitments').where({ id: row.id }).first();
        expect(closed.status).toBe('fulfilled');
        expect(closed.fulfillment).toMatchObject({ basis: 'thread_confirmation', witness: 'customer', record_id: confirmation, quote: 'Got the report!' });
        expect(closed.fulfillment.note).toContain(confirmation);
      }
      const alert = await mockPg('notifications').where({ id: alertId }).first();
      expect(alert.done_at).not.toBeNull();
      expect(alert.resolution).toContain('The text follow-up was done');
      // Nothing re-raised "can't tell if it was done" (a quiet refresh of the open alert while the other promise
      // settled is not a ring).
      expect(NotificationService.notifyAdmin.mock.calls.filter(([, , body]) => /can't tell/.test(body))).toHaveLength(0);
      expect(NotificationService.notifyAdmin.mock.calls.every(([, , , opts]) => opts.dedupeOpenOnly === true && opts.ringOnRefresh() === false)).toBe(true);
    });

    test('Codex #6415 r7: inside an open window a visit event earns the check, but a later text cannot close it early', async () => {
      const due = at(5 * DAY);
      const ask = await addCommitment({ kind: 'other', due_at: due, due_basis: 'stated' });
      const [visit] = await mockPg('scheduled_services').insert({
        customer_id: message.customer_id, property_id: context.properties[0].id, service_type: 'Quarterly Pest Control',
        scheduled_date: etDateString(at(DAY)), window_start: '09:00:00', status: 'en_route',
        created_at: new Date(message.created_at.getTime() - DAY), updated_at: at(DAY),
      }).returning('id');
      await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: at(DAY) });
      const confirmation = await text('Got the report! Thanks for your help!', { ms: 2 * DAY });
      answer({ verdict: 'completed', record_ref: `sms:${confirmation}`, quote: 'Got the report!' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      // The event-only record check ran; the thread check waited.
      expect(dispatchWithFallback.mock.calls.some(([, request]) => !isThread(request))).toBe(true);
      expect(threadCalls()).toHaveLength(0);
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('open');
      // After the deadline the same text closes it.
      await refreshSmsCommitments({ conn: mockPg, now: new Date(due.getTime() + 60000) });
      expect(threadCalls()).toHaveLength(1);
      expect(await mockPg('call_commitments').where({ id: ask.id }).first()).toMatchObject({ status: 'fulfilled',
        fulfillment: expect.objectContaining({ basis: 'thread_confirmation' }) });
    });

    test('a staff text queued before the source text, delivered after it, never closes the follow-up', async () => {
      const ask = await addCommitment();
      const queued = await text('We sent it out this morning to the email on file', { direction: 'outbound', ms: -3600000, status: 'scheduled' });
      const sent = await text('We sent it out this morning to the email on file', { direction: 'outbound', ms: DAY,
        metadata: JSON.stringify({ scheduled_sms_log_id: queued }) });
      answer({ verdict: 'completed', record_ref: `sms:${sent}`, quote: 'We sent it out this morning' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      // The queued text is not in the thread, so nothing grounds a close.
      expect(threadCalls().every(([, request]) => !request.text.includes(sent))).toBe(true);
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('open');
    });

    test('Codex #6415 security: one customer gets at most three new thread calls a tick; the rest wait for the next tick', async () => {
      const asks = [];
      for (let i = 0; i < 5; i += 1) asks.push(await addCommitment({ description: `send the service report ${i}` }));
      await text('Any update?', { ms: DAY });
      answer({ verdict: 'not_completed', record_ref: null, quote: null });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect(threadCalls()).toHaveLength(3);
      // Next tick, same thread: the three checked rows reuse their verdict; the other two are checked now.
      await refreshSmsCommitments({ conn: mockPg, now: at(3 * DAY + 600000) });
      expect(threadCalls()).toHaveLength(5);
      const rows = await mockPg('call_commitments').whereIn('id', asks.map((a) => a.id));
      expect(rows.every((row) => row.status === 'open' && row.sms_context.thread_check?.verdict === 'open')).toBe(true);
    });

    test('a person\'s later text saying it was sent closes the follow-up too', async () => {
      const ask = await addCommitment();
      const sent = await text('We sent it out this morning to the email on file', { direction: 'outbound', ms: DAY });
      answer({ verdict: 'completed', record_ref: `sms:${sent}`, quote: 'We sent it out this morning' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect(await mockPg('call_commitments').where({ id: ask.id }).first()).toMatchObject({ status: 'fulfilled',
        fulfillment: expect.objectContaining({ basis: 'thread_confirmation', witness: 'waves_staff' }) });
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    });

    test('a thread that does not settle it leaves it open and still rings once; an unchanged thread is not asked again', async () => {
      const ask = await addCommitment();
      await text('Yes, get it to you tonite', { direction: 'outbound', ms: 60000 });
      await text('Any update?', { ms: DAY });
      answer({ verdict: 'not_completed', record_ref: null, quote: null });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      await refreshSmsCommitments({ conn: mockPg, now: at(3 * DAY + 600000) });
      expect(threadCalls()).toHaveLength(1);
      const row = await mockPg('call_commitments').where({ id: ask.id }).first();
      expect(row.status).toBe('open');
      expect(row.sms_context.thread_check).toMatchObject({ verdict: 'open' });
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(2);
      // A new text changes the thread, so it is read again.
      const late = await text('Got it, thank you', { ms: 3 * DAY + 900000 });
      answer({ verdict: 'completed', record_ref: `sms:${late}`, quote: 'Got it, thank you' });
      await refreshSmsCommitments({ conn: mockPg, now: at(3 * DAY + 1800000) });
      expect(threadCalls()).toHaveLength(2);
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('fulfilled');
    });

    test('a quote the cited text does not contain, a staff promise of future work, and an automated notice never close it', async () => {
      const ask = await addCommitment();
      const promiseOnly = await text('We will send it tonight', { direction: 'outbound', ms: 60000 });
      await text('Your appointment is tomorrow', { direction: 'outbound', ms: 70000, message_type: 'appointment_reminder', admin_user_id: null });
      answer({ verdict: 'completed', record_ref: `sms:${promiseOnly}`, quote: 'I sent the report' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('open');
      const [request] = threadCalls().at(-1).slice(1);
      expect(request.text).toContain('We will send it tonight');
      expect(request.text).not.toContain('Your appointment is tomorrow');
    });

    test('a customer\'s later text that says they did not get it is shown to the model after the staff text', async () => {
      await addCommitment();
      await text('We sent it out this morning', { direction: 'outbound', ms: DAY });
      await text('I did not get anything', { ms: DAY + 3600000 });
      answer({ verdict: 'not_completed', record_ref: null, quote: null });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      const prompt = threadCalls().at(-1)[1].text;
      expect(prompt.indexOf('We sent it out this morning')).toBeLessThan(prompt.indexOf('I did not get anything'));
    });

    test('a text that arrives while the model runs stops the close and the follow-up is read again', async () => {
      const ask = await addCommitment();
      const confirmation = await text('Got the report', { ms: DAY });
      dispatchWithFallback.mockImplementation(async (policy, request) => {
        if (!isThread(request)) return { ok: true, json: { verdict: 'uncertain', record_ref: null, quote: null } };
        // Stamped after the tick's `now`: the re-check must still see it.
        await text('Wait, I cannot open it', { ms: 3 * DAY + 1000 });
        return { ok: true, json: { verdict: 'completed', record_ref: `sms:${confirmation}`, quote: 'Got the report' } };
      });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('open');
    });


    test('the thread check runs on the fastStructured policy', async () => {
      await addCommitment();
      await text('Got the report', { ms: DAY });
      answer({ verdict: 'not_completed', record_ref: null, quote: null });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect(threadCalls().at(-1)[0]).toBe(require('../config/models').TEXT_POLICIES.fastStructured);
    });

    test('recruiting texts are never thread evidence', async () => {
      const ask = await addCommitment();
      await text('Got the report', { ms: DAY, message_type: 'job_applicant_reply' });
      await text('Interview confirmed', { direction: 'outbound', ms: DAY, message_type: 'job_interview_confirmation' });
      answer({ verdict: 'completed', record_ref: 'sms:none', quote: 'Got the report' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect(threadCalls()).toHaveLength(0);
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('open');
    });

    test('an undated follow-up closes from the thread too (no deadline, no record witness)', async () => {
      const ask = await addCommitment({ due_at: null, due_basis: null });
      const confirmation = await text('Got the report, thanks', { ms: DAY });
      answer({ verdict: 'completed', record_ref: `sms:${confirmation}`, quote: 'Got the report' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect(await mockPg('call_commitments').where({ id: ask.id }).first()).toMatchObject({ status: 'fulfilled',
        fulfillment: expect.objectContaining({ basis: 'thread_confirmation' }) });
      // An undated row that the thread does not settle stays open and silent.
      const other = await addCommitment({ due_at: null, due_basis: null, commitment_key: randomUUID() });
      answer({ verdict: 'not_completed', record_ref: null, quote: null });
      await mockPg('call_commitments').where({ id: ask.id }).update({ status: 'open', fulfillment: null });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect((await mockPg('call_commitments').where({ id: other.id }).first()).status).toBe('open');
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    });

    test('only the conversation with the source number counts: another phone on the account never closes it', async () => {
      const ask = await addCommitment();
      await text('Got the report', { ms: DAY, from_phone: '+12025550999' });
      await text('We sent it out this morning', { direction: 'outbound', ms: DAY, to_phone: '+12025550999' });
      answer({ verdict: 'completed', record_ref: 'sms:none', quote: 'Got the report' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect(threadCalls()).toHaveLength(0);
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('open');
      // The source number itself does count.
      const own = await text('Got the report, thanks', { ms: DAY + 1000 });
      answer({ verdict: 'completed', record_ref: `sms:${own}`, quote: 'Got the report' });
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('fulfilled');
    });

    test('a close by the records stands as before: the thread is not consulted and a later complaint does not reopen it', async () => {
      const row = await addCommitment({ kind: 'send_appointment_confirmation', description: 'send the confirmation',
        sms_context: { basis: 'request', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at } });
      const confirmation = await text('Your appointment is confirmed', { direction: 'outbound', ms: 60000, status: 'delivered' });
      await text('I never got a confirmation', { ms: 2 * DAY });
      dispatchWithFallback.mockImplementation(async (policy, request) => ({ ok: true, json: isThread(request)
        ? { verdict: 'not_completed', record_ref: null, quote: null }
        : { verdict: 'fulfilled', record_ref: `sms:${confirmation}`, quote: 'Your appointment is confirmed' } }));
      await refreshSmsCommitments({ conn: mockPg, now: now() });
      expect(threadCalls()).toHaveLength(0);
      expect((await mockPg('call_commitments').where({ id: row.id }).first()).status).toBe('fulfilled');
    });

    describe('a failed record check still reaches the thread', () => {
      const failed = { verdict: 'uncertain', reason: 'provider_failed', retry_after: new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString() };

      test('a later customer confirmation closes it despite the cached failure', async () => {
        const ask = await addCommitment();
        const confirmation = await text('Got the report, thanks', { ms: DAY });
        answer({ verdict: 'completed', record_ref: `sms:${confirmation}`, quote: 'Got the report' });
        await refreshSmsCommitments({ conn: mockPg, now: now(), verify: async () => failed });
        expect((await mockPg('call_commitments').where({ id: ask.id }).first()).status).toBe('fulfilled');
      });

      test('when the thread cannot settle it either, the failed verdict and its retry stay', async () => {
        const ask = await addCommitment();
        await text('Any update?', { ms: DAY });
        answer({ verdict: 'not_completed', record_ref: null, quote: null });
        const calls = [];
        const verify = async () => { calls.push(1); return failed; };
        await refreshSmsCommitments({ conn: mockPg, now: now(), verify });
        const row = await mockPg('call_commitments').where({ id: ask.id }).first();
        expect(row.status).toBe('open');
        expect(row.sms_context.fulfillment_check).toMatchObject({ reason: 'provider_failed' });
        expect(row.sms_context.thread_check).toMatchObject({ verdict: 'open' });
      });
    });

    test.each([['first', 'second'], ['second', 'first']])('the shared alert says "can\'t tell" whichever promise is scanned first (%s uncertain, then %s)', async (uncertainOne) => {
      await mockPg('sms_log').where({ id: message.id }).update({ direction: 'outbound', message_type: 'manual', admin_user_id: STAFF, status: 'sent',
        from_phone: message.to_phone, to_phone: message.from_phone, message_body: 'Adam will be out there and will call you' });
      Object.assign(message, { direction: 'outbound', message_body: 'Adam will be out there and will call you' });
      const promiseContext = { basis: 'promise', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at };
      const a = await addCommitment({ kind: 'other', description: 'will be out there', sms_context: promiseContext });
      const b = await addCommitment({ kind: 'other', description: 'will call you', sms_context: promiseContext });
      const unsure = uncertainOne === 'first' ? a : b;
      await refreshSmsCommitments({ conn: mockPg, now: now(), verifyThread: async () => null,
        verify: async (row) => ({ verdict: row.id === unsure.id ? 'uncertain' : 'open' }) });
      // However the rows were scanned, the last copy for the customer's one alert is "can't tell".
      const last = NotificationService.notifyAdmin.mock.calls.at(-1);
      expect(last[3].dedupeKey).toBe(`sms-commitment-customer:${message.customer_id}`);
      expect(last[3].metadata.verification).toBe('uncertain');
      expect(last[2]).toContain("can't tell if it was done");
    });

    test('the refreshed shared alert reads a scheduled text as its actual delivery (time and words)', async () => {
      await mockPg('sms_log').where({ id: message.id }).update({ direction: 'outbound', message_type: 'manual', admin_user_id: STAFF, status: 'sent',
        from_phone: message.to_phone, to_phone: message.from_phone, message_body: 'queued words' });
      const deliveredAt = at(6 * 3600000);
      await mockPg('sms_log').insert({ id: randomUUID(), customer_id: message.customer_id, direction: 'outbound', message_type: 'manual',
        admin_user_id: STAFF, status: 'sent', from_phone: message.to_phone, to_phone: message.from_phone, message_body: 'Adam will come and will call you about the account number',
        created_at: deliveredAt, metadata: JSON.stringify({ scheduled_sms_log_id: message.id }) });
      const promiseContext = { basis: 'promise', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at };
      const a = await addCommitment({ kind: 'other', description: 'will come', sms_context: promiseContext });
      const b = await addCommitment({ kind: 'other', description: 'will call you', sms_context: promiseContext });
      await staleAlert([a.id, b.id]);
      NotificationService.notifyAdmin.mockClear();
      await applySmsCommitmentUpdate(mockPg, a.id, { customerId: message.customer_id, action: 'fulfill', reviewedBy: randomUUID() });
      const [, , , refreshed] = NotificationService.notifyAdmin.mock.calls[0];
      const when = deliveredAt.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      expect(refreshed.detail).toContain(`on ${when} ET`);
      expect(refreshed.metadata.billing).toBe(true); // the delivered words, not the queued ones or the promise's own
      expect(refreshed.metadata.commitment_ids).toEqual([b.id]);
    });

    test('settling one sibling keeps the late wording when the remaining promise was kept late', async () => {
      const ctx = { basis: 'promise', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at };
      const settling = await addCommitment({ kind: 'other', description: 'will be out there', sms_context: ctx });
      // Kept, but after its deadline: the records show it done, the row has not closed yet.
      const late = await addCommitment({ kind: 'other', description: 'will call you', due_at: at(3600000),
        sms_context: { ...ctx, fulfillment_check: { verdict: 'fulfilled', matched_at: at(2 * 3600000).toISOString(), record_type: 'sms' } } });
      await staleAlert([settling.id, late.id]);
      NotificationService.notifyAdmin.mockClear();
      await applySmsCommitmentUpdate(mockPg, settling.id, { customerId: message.customer_id, action: 'fulfill', reviewedBy: randomUUID() });
      const [, , body, refreshed] = NotificationService.notifyAdmin.mock.calls[0];
      expect(refreshed.metadata.verification).toBe('kept_late');
      expect(refreshed.metadata.commitment_ids).toEqual([late.id]);
      expect(body).toContain('done only after the promised time');
      expect(body).not.toContain('nothing on record');
    });

    test('a non-settling staff update marks the customer alert read, not done', async () => {
      const a = await addCommitment();
      const b = await addCommitment({ commitment_key: randomUUID() });
      const alert = await staleAlert([a.id, b.id]);
      await mockPg.transaction((trx) => closeSmsCommitmentAlerts(trx, { commitmentId: a.id, smsLogId: message.id, settled: false }, { read_at: trx.fn.now() }));
      expect(await mockPg('notifications').where({ id: alert }).first()).toMatchObject({ done_at: null, read_at: expect.any(Date) });
    });

    test('one text with two promises rings one alert that names both, and closes it only when both are done', async () => {
      await mockPg('sms_log').where({ id: message.id }).update({ direction: 'outbound', message_type: 'manual', admin_user_id: STAFF, status: 'sent',
        from_phone: message.to_phone, to_phone: message.from_phone,
        message_body: "Ok, Adam will be out there and he'll look into how we can resolve it as well" });
      Object.assign(message, { direction: 'outbound', message_body: "Ok, Adam will be out there and he'll look into how we can resolve it as well" });
      const promiseContext = { basis: 'promise', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at };
      const first = await addCommitment({ kind: 'other', description: 'will be out there', sms_context: promiseContext,
        evidence: JSON.stringify([{ quote: "Adam will be out there and he'll look into how we can resolve it", sms_log_id: message.id, matched: true, speaker: 'agent' }]) });
      const second = await addCommitment({ kind: 'other', description: "he'll look into how we can resolve it", sms_context: promiseContext,
        evidence: JSON.stringify([{ quote: "Adam will be out there and he'll look into how we can resolve it", sms_log_id: message.id, matched: true, speaker: 'agent' }]) });
      const customerKey = `sms-commitment-customer:${message.customer_id}`;
      // The real alert service writes the rows; the mock still records each call.
      const actual = jest.requireActual('../services/notification-service');
      NotificationService.notifyAdmin.mockImplementation(actual.notifyAdmin.bind(actual));
      await refreshSmsCommitments({ conn: mockPg, now: now(), verify: async () => ({ verdict: 'open' }), verifyThread: async () => null });
      const calls = NotificationService.notifyAdmin.mock.calls;
      expect(calls).toHaveLength(2);
      // Both rows are checked, but they share one alert key (one row per customer).
      expect(new Set(calls.map(([, , , opts]) => opts.dedupeKey))).toEqual(new Set([customerKey]));
      const [, title, body, opts] = calls[0];
      expect(title).toBe('Comms — follow up with Synthetic Fixture');
      // Both promises are named (either order; the headline is cut at the character limit).
      expect(body).toMatch(/will be/);
      expect(body).toContain("he'll look into");
      expect(opts.detail).toContain('Synthetic Fixture');
      expect(opts.detail).toContain("• “he'll look into how we can resolve it”");
      expect(opts.detail).toContain('2 follow-ups from this one text are still open');
      expect(opts.metadata.commitment_ids).toEqual(expect.arrayContaining([first.id, second.id]));
      // One row for the customer lists both promises.
      const standing = await mockPg('notifications').whereNull('done_at').select('id', 'metadata');
      expect(standing).toHaveLength(1);
      expect(standing[0].metadata.dedupeKey).toBe(customerKey);
      const alert = standing[0].id;
      // The alert stays open until the last promise is finished.
      NotificationService.notifyAdmin.mockClear();
      await applySmsCommitmentUpdate(mockPg, first.id, { customerId: message.customer_id, action: 'fulfill', reviewedBy: randomUUID() });
      // It is rewritten to the promise still open: same key, an open-row refresh only, and it does not ring again.
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      const [, , refreshedBody, refreshed] = NotificationService.notifyAdmin.mock.calls[0];
      expect(refreshed).toMatchObject({ dedupeKey: customerKey, dedupeOpenOnly: true });
      expect(refreshed.ringOnRefresh()).toBe(false);
      expect(refreshed.metadata.commitment_ids).toEqual([second.id]);
      expect(refreshedBody).toContain("he'll look into");
      expect(refreshedBody).not.toMatch(/will be out there/);
      expect(refreshed.detail).not.toContain('follow-ups from this one');
      // The state follows the promise still open, not the one that settled.
      expect(refreshed.metadata.verification).toBe('open');
      expect(refreshedBody).not.toContain('promised time');
      expect(refreshed.detail).not.toContain('only after the promised');
      const rewritten = await mockPg('notifications').where({ id: alert }).first();
      expect(rewritten).toMatchObject({ done_at: null, body: refreshedBody });
      expect(rewritten.metadata.commitment_ids).toEqual([second.id]);
      const person = randomUUID();
      await applySmsCommitmentUpdate(mockPg, second.id, { customerId: message.customer_id, action: 'dismiss', reviewedBy: person });
      expect(await mockPg('notifications').where({ id: alert }).first()).toMatchObject({ done_by: `sms-commitments:${person}`, resolution: 'Follow-up dismissed by staff' });
    });

    describe('one alert for each customer (owner 2026-11-16)', () => {
      const HOUR = 3600000;
      const customerKey = (customerId = message.customer_id) => `sms-commitment-customer:${customerId}`;
      // Another text from the same customer, with its own follow-up.
      const anotherText = async (body, { ms, due, kind = 'callback' }) => {
        const id = await text(body, { ms });
        const promise = await addCommitment({ sms_log_id: id, kind, description: body.toLowerCase(), due_at: at(due),
          evidence: JSON.stringify([{ quote: body, sms_log_id: id, matched: true, speaker: 'caller' }]),
          sms_context: { basis: 'request', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: at(ms) } });
        return { id, promise };
      };
      const gateText = () => anotherText('Please call me back about the gate', { ms: 2 * HOUR, due: 5 * HOUR });
      const tick = (ms) => refreshSmsCommitments({ conn: mockPg, now: at(ms), verify: async () => ({ verdict: 'open' }), verifyThread: async () => null });
      const openAlerts = () => mockPg('notifications').where({ recipient_type: 'admin' }).whereNull('done_at').orderBy('created_at');
      const alertRow = (id) => mockPg('notifications').where({ id }).first();
      const markRead = (id) => mockPg('notifications').where({ id }).update({ read_at: new Date() });
      // What each write did: a ring is a fresh row, or a refresh that rang.
      const rings = async () => (await Promise.all(NotificationService.notifyAdmin.mock.results.map((result) => result.value)))
        .filter((written) => !written.deduped || written.rung).length;
      // An alert still keyed on the customer a text belonged to before a merge (a merge moves its link and customer
      // to the survivor, not its key), listing promises of this customer.
      const formerOwner = randomUUID();
      const formerAlert = (smsLogId, ids, over = {}) => mockPg('notifications').insert({ id: randomUUID(), recipient_type: 'admin', category: 'alert',
        title: 'Comms — send Synthetic Fixture the report', body: 'old', link: `/admin/customers?customerId=${message.customer_id}&tab=comms`,
        metadata: JSON.stringify({ dedupeKey: customerKey(formerOwner), triggerKey: 'sms_operational_followup', customerId: message.customer_id,
          sms_log_id: smsLogId, commitment_id: ids[0], commitment_ids: ids }), ...over }).returning('id').then(([row]) => row.id);

      beforeEach(() => {
        // The real alert service writes the rows; the mock still records each call.
        const actual = jest.requireActual('../services/notification-service');
        NotificationService.notifyAdmin.mockImplementation(actual.notifyAdmin.bind(actual));
      });

      test('two texts ring one alert: the second joins it with a ring, and a later check of either changes nothing', async () => {
        const first = await addCommitment();
        const { promise: second } = await gateText();
        // Only the first follow-up is due.
        await tick(90 * 60000);
        const [alert, ...more] = await openAlerts();
        expect(more).toHaveLength(0);
        expect(alert.metadata).toMatchObject({ dedupeKey: customerKey(), customerId: message.customer_id, commitment_ids: [first.id] });
        expect(alert.title).toBe('Comms — send Synthetic Fixture the report');
        expect(alert.read_at).toBeNull();
        // A person reads it. The next check of the same promise leaves the row as it is.
        await mockPg('notifications').where({ id: alert.id }).update({ read_at: new Date(), created_at: at(-DAY) });
        const read = await alertRow(alert.id);
        await tick(100 * 60000);
        expect(await alertRow(alert.id)).toEqual(read);
        // The follow-up from the second text is due: it joins the same alert, first in the list. The alert is unread
        // again and back at the top of the bell.
        NotificationService.notifyAdmin.mockClear();
        await tick(6 * HOUR);
        expect(await rings()).toBe(1);
        const [joined, ...others] = await openAlerts();
        expect(others).toHaveLength(0);
        expect(joined.id).toBe(alert.id);
        expect(joined.metadata.commitment_ids).toEqual([second.id, first.id]);
        expect(joined.read_at).toBeNull();
        expect(joined.created_at.getTime()).toBeGreaterThan(read.created_at.getTime());
        expect(joined.title).toBe('Comms — follow up with Synthetic Fixture');
        expect(joined.body).toContain('“Please call me back about the gate”');
        expect(joined.body).toContain('and 1 more — nothing on record shows them done.');
        expect(joined.detail).toContain('Synthetic Fixture: asked in 2 texts.');
        expect(joined.detail).toContain('• “Please call me back about the gate” (');
        expect(joined.detail).toContain('2 follow-ups from 2 texts are still open.');
        expect(joined.detail).not.toContain('Requested or promised in the');
        // Read again: later checks of both promises keep the row, its order and its read state.
        await markRead(alert.id);
        const settled = await alertRow(alert.id);
        NotificationService.notifyAdmin.mockClear();
        await tick(7 * HOUR);
        expect(await rings()).toBe(0);
        expect(await alertRow(alert.id)).toEqual(settled);
      });

      test('a finished follow-up leaves the alert without a ring, and the alert closes with the last one', async () => {
        const first = await addCommitment();
        const { promise: second } = await gateText();
        await tick(6 * HOUR);
        const [alert] = await openAlerts();
        await markRead(alert.id);
        const person = randomUUID();
        NotificationService.notifyAdmin.mockClear();
        await applySmsCommitmentUpdate(mockPg, second.id, { customerId: message.customer_id, action: 'fulfill', reviewedBy: person });
        expect(await rings()).toBe(0);
        const left = await alertRow(alert.id);
        expect(left).toMatchObject({ done_at: null, title: 'Comms — send Synthetic Fixture the report' });
        expect(left.read_at).not.toBeNull();
        expect(left.metadata.commitment_ids).toEqual([first.id]);
        expect(left.detail).not.toContain('follow-ups from');
        expect(left.detail).toContain('Requested or promised in the');
        await applySmsCommitmentUpdate(mockPg, first.id, { customerId: message.customer_id, action: 'dismiss', reviewedBy: person });
        expect(await alertRow(alert.id)).toMatchObject({ done_by: `sms-commitments:${person}`, resolution: 'Follow-up dismissed by staff' });
        expect(await openAlerts()).toHaveLength(0);
      });

      test('alerts still keyed on a former owner fold into one without a ring: the unread one stands', async () => {
        const first = await addCommitment();
        const { id: gateId, promise: second } = await gateText();
        // The newer alert was read; the older one was not.
        const readAlert = await formerAlert(message.id, [first.id], { read_at: new Date(), created_at: at(-HOUR) });
        const unreadAlert = await formerAlert(gateId, [second.id], { created_at: at(-2 * HOUR) });
        const before = await alertRow(unreadAlert);
        await tick(6 * HOUR);
        expect(await rings()).toBe(0);
        const [alert, ...more] = await openAlerts();
        expect(more).toHaveLength(0);
        expect(alert.id).toBe(unreadAlert);
        expect(alert.metadata).toMatchObject({ dedupeKey: customerKey(), commitment_ids: [second.id, first.id] });
        expect(alert.metadata.rungAt).toBeUndefined();
        expect(alert.read_at).toBeNull();
        expect(alert.created_at).toEqual(before.created_at);
        expect(alert.title).toBe('Comms — follow up with Synthetic Fixture');
        expect(await alertRow(readAlert)).toMatchObject({ done_by: 'supersede', resolution: 'Replaced by one alert for this customer' });
      });

      test('an unread alert of a former owner keeps the customer alert unread when it folds in', async () => {
        const first = await addCommitment();
        const { id: gateId, promise: second } = await gateText();
        await tick(90 * 60000);
        const [alert] = await openAlerts();
        await markRead(alert.id);
        const old = await formerAlert(gateId, [second.id]);
        NotificationService.notifyAdmin.mockClear();
        await tick(6 * HOUR);
        // The second follow-up was on an open alert already, so nothing rings; the person had not read it.
        expect(await rings()).toBe(0);
        const [standing, ...more] = await openAlerts();
        expect(more).toHaveLength(0);
        expect(standing.id).toBe(alert.id);
        expect(standing.read_at).toBeNull();
        expect(standing.metadata.commitment_ids).toEqual([first.id, second.id]);
        expect((await alertRow(old)).resolution).toBe('Replaced by one alert for this customer');
      });

      test('Done on the customer alert settles the follow-ups it lists and no other', async () => {
        const first = await addCommitment();
        const { promise: second } = await gateText();
        const { promise: later } = await anotherText('Can you send the invoice next week', { ms: 3 * HOUR, due: 3 * DAY, kind: 'send_paperwork' });
        await tick(6 * HOUR);
        const [alert] = await openAlerts();
        // Both were due at the same check: the one checked last leads.
        expect([...alert.metadata.commitment_ids].sort()).toEqual([first.id, second.id].sort());
        // A person's Done in the bell, then the settle step the Done route runs.
        await mockPg('notifications').where({ id: alert.id }).update({ done_at: new Date(), done_by: STAFF, read_at: new Date() });
        expect(await settleCommitmentsForDoneAlert(mockPg, alert.id, { reviewedBy: STAFF })).toBe(2);
        for (const promise of [first, second]) {
          expect(await mockPg('call_commitments').where({ id: promise.id }).first()).toMatchObject({ status: 'fulfilled', reviewed_by: STAFF });
        }
        expect((await mockPg('call_commitments').where({ id: later.id }).first()).status).toBe('open');
        // The follow-ups are closed, so the Done is the workflow's: a person cannot reopen the alert.
        expect((await alertRow(alert.id)).done_by).toBe(`sms-commitments:${STAFF}`);
        NotificationService.notifyAdmin.mockClear();
        await tick(7 * HOUR);
        expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
        expect(await openAlerts()).toHaveLength(0);
      });

      test('a merge moves the alert to the surviving customer without a ring', async () => {
        const first = await addCommitment();
        await tick(2 * HOUR);
        const [alert] = await openAlerts();
        await markRead(alert.id);
        const winner = randomUUID();
        await mockPg('customers').insert({ id: winner, first_name: 'Synthetic', last_name: 'Winner',
          phone: '+12025550103', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
        await mockPg('sms_log').where({ id: message.id }).update({ customer_id: winner });
        NotificationService.notifyAdmin.mockClear();
        await tick(3 * HOUR);
        expect(await rings()).toBe(0);
        const [moved, ...more] = await openAlerts();
        expect(more).toHaveLength(0);
        expect(moved).toMatchObject({ id: alert.id, link: `/admin/customers?customerId=${winner}&tab=comms`, title: 'Comms — send Synthetic Winner the report' });
        expect(moved.metadata).toMatchObject({ dedupeKey: customerKey(winner), customerId: winner, commitment_ids: [first.id] });
        expect(moved.read_at).not.toBeNull();
      });

      test('a merge also moves a closed alert that lists the follow-up to the surviving customer', async () => {
        const first = await addCommitment();
        await tick(2 * HOUR);
        const [alert] = await openAlerts();
        // A person's Done whose settle step did not run: the row is closed, the follow-up is still open.
        await mockPg('notifications').where({ id: alert.id }).update({ done_at: new Date(), done_by: STAFF, read_at: new Date() });
        const winner = randomUUID();
        await mockPg('customers').insert({ id: winner, first_name: 'Synthetic', last_name: 'Winner',
          phone: '+12025550103', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
        await mockPg('sms_log').where({ id: message.id }).update({ customer_id: winner });
        NotificationService.notifyAdmin.mockClear();
        await tick(3 * HOUR);
        // The follow-up is still overdue and no alert is open: the surviving customer gets a fresh one.
        expect(await rings()).toBe(1);
        const [fresh, ...more] = await openAlerts();
        expect(more).toHaveLength(0);
        expect(fresh.metadata).toMatchObject({ dedupeKey: customerKey(winner), customerId: winner, commitment_ids: [first.id] });
        // The closed row opens the surviving profile too, not the retired one.
        const closed = await alertRow(alert.id);
        expect(closed.done_at).not.toBeNull();
        expect(closed.link).toBe(`/admin/customers?customerId=${winner}&tab=comms`);
        expect(closed.metadata.customerId).toBe(winner);
      });

      test('the retention sweep holds the customer alert while a follow-up it lists is open', async () => {
        const first = await addCommitment();
        await tick(2 * HOUR);
        const [alert] = await openAlerts();
        const { LIVE_CHECKS } = require('../services/admin-alert-retention');
        expect([...await LIVE_CHECKS.promiseOpen(mockPg, [alert])]).toEqual([alert.id]);
        await mockPg('call_commitments').where({ id: first.id }).update({ status: 'dismissed' });
        expect([...await LIVE_CHECKS.promiseOpen(mockPg, [alert])]).toEqual([]);
      });
    });
  });


  describe('three false alarms on the text follow-up alert (owner audit 2026-10-24)', () => {
    const STAFF = '00000000-0000-4000-8000-000000000104';
    const OTHER_PHONE = '+12025550177';
    const after = () => new Date(message.created_at.getTime() + 1000);
    const callbackCommitment = () => ({ kind: 'callback', party: 'waves', evidence: [{ quote: 'Call' }],
      sms_context: { basis: 'request', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at.toISOString() } });

    test('1. a staff call to another phone on the same customer answers a callback', async () => {
      await mockPg('customers').where({ id: message.customer_id }).update({ secondary_phone: OTHER_PHONE });
      const [call] = await mockPg('call_log').insert({ customer_id: message.customer_id, direction: 'outbound',
        from_phone: numbers.locations.parrish.number, to_phone: OTHER_PHONE, status: 'completed', duration_seconds: 178,
        created_at: new Date(after().getTime() + 18 * 60000) }).returning('id');
      const now = new Date(after().getTime() + 3600000);
      const commitment = callbackCommitment();

      const on = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
      const witness = on.records.find((r) => r.type === 'call');
      expect(witness.id).toBe(call.id);
      expect(admissibleWitness(witness, commitment, on.records)).toBe(true);
    });

    test('1b. a call to the number that texted still counts', async () => {
      const [call] = await mockPg('call_log').insert({ customer_id: message.customer_id, direction: 'outbound',
        from_phone: numbers.locations.parrish.number, to_phone: message.from_phone, status: 'completed', duration_seconds: 90,
        created_at: new Date(after().getTime() + 60000) }).returning('id');
      const evidence = await loadSmsFulfillmentEvidence(mockPg, callbackCommitment(), message, new Date(after().getTime() + 3600000));
      expect(evidence.records.find((r) => r.type === 'call').id).toBe(call.id);
    });

    test('1c. another customer\'s call never counts', async () => {
      const strangerId = randomUUID();
      await mockPg('customers').insert({ id: strangerId, first_name: 'Other', last_name: 'Fixture', phone: OTHER_PHONE });
      await mockPg('call_log').insert({ customer_id: strangerId, direction: 'outbound', from_phone: numbers.locations.parrish.number,
        to_phone: OTHER_PHONE, status: 'completed', duration_seconds: 178, created_at: new Date(after().getTime() + 60000) });
      const evidence = await loadSmsFulfillmentEvidence(mockPg, callbackCommitment(), message, new Date(after().getTime() + 3600000));
      expect(evidence.records.filter((r) => r.type === 'call')).toEqual([]);
    });

    describe('2. an estimate for a customer whose request names no property', () => {
      const estimateRequest = () => ({ kind: 'send_estimate', party: 'waves', evidence: [{ quote: 'Can I get a mosquito estimate' }],
        sms_context: { basis: 'request', property_id: null, property_ambiguous: true, customer_id: message.customer_id, source_at: message.created_at.toISOString() } });
      const sendEstimate = async () => {
        const sentAt = new Date(after().getTime() + 77 * 60000);
        const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: null,
          status: 'accepted', service_interest: 'Mosquito', accepted_at: new Date(sentAt.getTime() + 60000),
          estimate_data: { deliveryState: { lastDeliveredAt: sentAt.toISOString() } } }).returning('id');
        return { estimate, now: new Date(sentAt.getTime() + 3600000) };
      };

      test('it grounds a fulfilled verdict', async () => {
        const { estimate, now } = await sendEstimate();
        const commitment = estimateRequest();
        const evidence = await loadSmsFulfillmentEvidence(mockPg, commitment, message, now);
        const witness = evidence.records.find((r) => r.id === estimate.id);
        expect(admissibleWitness(witness, commitment, evidence.records)).toBe(true);
        expect(groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: 'Mosquito' }, evidence, commitment))
          .toMatchObject({ verdict: 'fulfilled', record_type: 'estimate', record_id: estimate.id });
      });

      test('an estimate sent BEFORE the request, or one for a request that names a property, is still refused', async () => {
        const before = new Date(message.created_at.getTime() - 3600000);
        const [early] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: null, status: 'sent',
          service_interest: 'Mosquito', estimate_data: { deliveryState: { lastDeliveredAt: before.toISOString() } } }).returning('id');
        const evidence = await loadSmsFulfillmentEvidence(mockPg, estimateRequest(), message, new Date(after().getTime() + 3600000));
        expect(evidence.records.find((r) => r.id === early.id)).toBeUndefined();
        // A scoped request keeps the property rule: an estimate with no property is not proof.
        const { estimate, now } = await sendEstimate();
        const scoped = { ...estimateRequest(), sms_context: { ...estimateRequest().sms_context, property_id: context.properties[0].id, property_ambiguous: false } };
        const later = await loadSmsFulfillmentEvidence(mockPg, scoped, message, now);
        expect(admissibleWitness(later.records.find((r) => r.id === estimate.id), scoped, later.records)).toBe(false);
      });
    });

    describe('3. Done on the alert settles the follow-up, so the next tick does not ring it again', () => {
      const ringThenDone = async () => {
        const due = new Date(message.created_at.getTime() + 60000);
        result.facts = [];
        result.obligations[0] = { ...result.obligations[0], due_at: due.toISOString(), due_text: 'in a minute' };
        await recordMessageOperations(mockPg, message, result, context);
        const commitment = await mockPg('call_commitments').first();
        const tick = (ms) => refreshSmsCommitments({ conn: mockPg, now: new Date(due.getTime() + ms), verify: async () => ({ verdict: 'open' }) });
        NotificationService.notifyAdmin.mockClear();
        await tick(1000);
        expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
        const [, , , options] = NotificationService.notifyAdmin.mock.calls[0];
        // The bell row the first tick would have created, then a person's Done on it.
        const [alert] = await mockPg('notifications').insert({ id: randomUUID(), recipient_type: 'admin', category: 'alert',
          title: 'Comms — send the estimate', body: 'old', metadata: JSON.stringify(options.metadata ? { ...options.metadata, dedupeKey: options.dedupeKey } : {}),
          done_at: new Date(), done_by: STAFF, read_at: new Date() }).returning('id');
        return { commitment, tick, alert };
      };

      test('the follow-up is marked done by that person, and the next tick stays quiet', async () => {
        const { commitment, tick, alert } = await ringThenDone();
        expect(await settleCommitmentsForDoneAlert(mockPg, alert.id, { reviewedBy: STAFF })).toBe(1);
        const settled = await mockPg('call_commitments').where({ id: commitment.id }).first();
        expect(settled).toMatchObject({ status: 'fulfilled', reviewed_by: STAFF });
        expect(settled.reviewed_at).toBeInstanceOf(Date);
        NotificationService.notifyAdmin.mockClear();
        await tick(300000);
        expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
      });

      test('a Done on an alert of another kind, or on an already-settled follow-up, changes nothing and never throws', async () => {
        const { commitment, alert } = await ringThenDone();
        const [other] = await mockPg('notifications').insert({ id: randomUUID(), recipient_type: 'admin', category: 'alert',
          title: 'Unrelated', body: 'x', metadata: JSON.stringify({ dedupeKey: 'something-else:1', customerId: message.customer_id }),
          done_at: new Date(), done_by: STAFF }).returning('id');
        expect(await settleCommitmentsForDoneAlert(mockPg, other.id, { reviewedBy: STAFF })).toBe(0);
        expect((await mockPg('call_commitments').where({ id: commitment.id }).first()).status).toBe('open');
        await applySmsCommitmentUpdate(mockPg, commitment.id, { customerId: message.customer_id, action: 'dismiss', reviewedBy: randomUUID() });
        expect(await settleCommitmentsForDoneAlert(mockPg, alert.id, { reviewedBy: STAFF })).toBe(0);
      });
    });
  });


  describe('GATE_PROMISE_RECORD_EVIDENCE (owner 2026-10-29, fix F4): three promises the records had already answered', () => {
    const STAFF = '00000000-0000-4000-8000-000000000104';
    afterEach(() => { delete process.env.GATE_PROMISE_RECORD_EVIDENCE; });
    const hhmm = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
    const at = (ms) => new Date(message.created_at.getTime() + ms);
    // A staff text with one promise, due one second after it.
    const staffPromise = async (extra = {}) => {
      message = { ...message, direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual',
        admin_user_id: STAFF, status: 'delivered', message_body: "I'll adjust the payment terms and follow up with you Monday." };
      await mockPg('sms_log').where({ id: message.id }).update(message);
      context = await loadMessageContext(mockPg, message);
      result.facts = [];
      result.obligations[0] = { ...result.obligations[0], kind: 'other', answered_by_payment: false, basis: 'promise', promise_firm: true,
        quote: "I'll adjust the payment terms", description: 'adjust the payment terms', due_at: at(1000).toISOString(), ...extra };
      await recordMessageOperations(mockPg, message, result, context);
      return mockPg('call_commitments').first();
    };
    const currentOf = async (row) => ({ ...row, sms_context: { ...row.sms_context, customer_id: message.customer_id } });
    const prepayInvoice = async (sentAt, extra = {}) => {
      const [invoice] = await mockPg('invoices').insert({ customer_id: message.customer_id, token: randomUUID(), invoice_number: `WPC-2026-${randomUUID().slice(0, 13)}`,
        title: 'Annual prepay - quarterly pest control', total: 480, subtotal: 480, status: 'sent', sent_at: sentAt,
        line_items: JSON.stringify([{ description: 'Annual prepay for 4 quarterly visits' }]), ...extra }).returning('id');
      await mockPg('annual_prepay_terms').insert({ customer_id: message.customer_id, prepay_invoice_id: invoice.id, term_start: '2040-01-01', term_end: '2040-12-31' });
      return invoice;
    };

    describe('rule 1: a staff promise is carried out by an invoice sent after it', () => {
      const tick = (ms, extra = {}) => refreshSmsCommitments({ conn: mockPg, now: at(ms), ...extra });
      const cite = (invoice) => ({ ok: true, json: { verdict: 'fulfilled', record_ref: `invoice:${invoice.id}`, quote: 'annual prepay invoice' } });

      test('gate off: the invoice is context only, the promise stays open and rings (old behavior)', async () => {
        const row = await staffPromise({ due_at: at(2 * 3600000).toISOString() });
        const invoice = await prepayInvoice(at(60000));
        dispatchWithFallback.mockResolvedValue(cite(invoice));
        await tick(3 * 3600000);
        expect(await mockPg('call_commitments').where({ id: row.id }).first()).toMatchObject({ status: 'open' });
        expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
        expect((await mockPg('call_commitments').first()).sms_context.fulfillment_check).toMatchObject({ verdict: 'uncertain', reason: 'invalid_witness' });
      });

      test('gate true: the model cites the invoice and the promise closes with no bell; the model was told it may', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise({ due_at: at(2 * 3600000).toISOString() });
        const invoice = await prepayInvoice(at(60000));
        dispatchWithFallback.mockResolvedValue(cite(invoice));
        expect(await tick(3 * 3600000)).toMatchObject({ scanned: 1, fulfilled: 1 });
        expect(await mockPg('call_commitments').where({ id: row.id }).first()).toMatchObject({ status: 'fulfilled',
          fulfillment: expect.objectContaining({ record_type: 'invoice', record_id: invoice.id }) });
        expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
        const prompt = dispatchWithFallback.mock.calls[0][1].text;
        expect(prompt).toContain(`"witness_refs":["invoice:${invoice.id}"]`);
        expect(prompt).toContain('annual prepay invoice');
        expect(prompt).toContain('Annual prepay for 4 quarterly visits');
      });

      test('gate true: the model saying open still rings; an invoice sent BEFORE the promise, a void one, another customer\'s and a payer-billed one are not evidence', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        await staffPromise();
        await prepayInvoice(at(-60000));
        await prepayInvoice(at(60000), { status: 'void' });
        const stranger = randomUUID();
        await mockPg('customers').insert({ id: stranger, first_name: 'Other', last_name: 'Fixture', phone: '+12025550188' });
        await prepayInvoice(at(60000), { customer_id: stranger });
        const [payer] = await mockPg('payers').insert({ display_name: 'Synthetic Property Manager' }).returning('id');
        const payerBilled = await prepayInvoice(at(60000), { payer_id: payer.id });
        const current = await currentOf(await mockPg('call_commitments').first());
        const evidence = await loadSmsFulfillmentEvidence(mockPg, current, message, at(3600000));
        expect(evidence.records.filter((r) => r.type === 'invoice' && admissibleWitness(r, current, evidence.records))).toEqual([]);
        // A payer-billed invoice went to the payer, not to this customer: not even loaded.
        expect(evidence.records.find((r) => r.type === 'invoice' && r.id === payerBilled.id)).toBeUndefined();
        dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
        await tick(3600000);
        expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      });

      test('gate true: a promise about one property takes only that property\'s invoice, through its visit or its prepay estimate', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise();
        const home = context.properties[0].id;
        const otherProperty = randomUUID();
        await mockPg('customer_properties').insert({ id: otherProperty, customer_id: message.customer_id, address_line1: '9 Other Lane', city: 'Sarasota', zip: '34236', active: true });
        const visitAt = async (propertyId) => (await mockPg('scheduled_services').insert({ customer_id: message.customer_id, property_id: propertyId,
          service_type: 'Quarterly Pest', scheduled_date: etDateString(at(86400000)), window_start: '09:00:00', status: 'confirmed' }).returning('id'))[0].id;
        const prepayFrom = async (propertyId) => {
          const invoice = await prepayInvoice(at(60000));
          const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: propertyId, status: 'accepted',
            service_interest: 'Quarterly pest control', accepted_at: at(-86400000) }).returning('id');
          await mockPg('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).update({ source_estimate_id: estimate.id });
          return invoice;
        };
        const visitHome = await prepayInvoice(at(60000), { scheduled_service_id: await visitAt(home) });
        const visitElsewhere = await prepayInvoice(at(60000), { scheduled_service_id: await visitAt(otherProperty) });
        const prepayHome = await prepayFrom(home);
        const prepayElsewhere = await prepayFrom(otherProperty);
        // Two properties now: an invoice nothing ties to a property is not this one's.
        const unlinked = await prepayInvoice(at(60000));
        const current = await currentOf(row);
        expect(current.sms_context.property_id).toBe(home);
        const evidence = await loadSmsFulfillmentEvidence(mockPg, current, message, at(3600000));
        const admitted = evidence.records.filter((r) => r.type === 'invoice' && admissibleWitness(r, current, evidence.records)).map((r) => r.id);
        expect(admitted.sort()).toEqual([visitHome.id, prepayHome.id].sort());
        const propertyOf = (invoice) => evidence.records.find((r) => r.type === 'invoice' && r.id === invoice.id)?.property_id;
        expect([propertyOf(visitElsewhere), propertyOf(prepayElsewhere), propertyOf(unlinked)]).toEqual([otherProperty, otherProperty, null]);
      });

      test('gate true: with one property, an invoice nothing ties to a property is that property\'s', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise();
        const invoice = await prepayInvoice(at(60000));
        const current = await currentOf(row);
        const evidence = await loadSmsFulfillmentEvidence(mockPg, current, message, at(3600000));
        expect(evidence.records.find((r) => r.type === 'invoice' && r.id === invoice.id)).toMatchObject({ property_id: context.properties[0].id });
        expect(admissibleWitness(evidence.records.find((r) => r.id === invoice.id), current, evidence.records)).toBe(true);
      });

      test('a customer ask (basis request) never admits an invoice, with the gate true', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise({ basis: 'request' });
        await prepayInvoice(at(60000));
        const current = await currentOf(row);
        const evidence = await loadSmsFulfillmentEvidence(mockPg, current, message, at(3600000));
        expect(evidence.records.filter((r) => r.type === 'invoice' && admissibleWitness(r, current, evidence.records))).toEqual([]);
      });

      test('shadow: nothing changes; ONE audit row says the model would have closed it, and the same evidence is not asked twice', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'shadow';
        const row = await staffPromise();
        const invoice = await prepayInvoice(at(60000));
        dispatchWithFallback.mockReset()
          .mockResolvedValueOnce({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } })
          .mockResolvedValueOnce(cite(invoice));
        await tick(3600000);
        expect(await mockPg('call_commitments').where({ id: row.id }).first()).toMatchObject({ status: 'open' });
        expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
        expect(dispatchWithFallback).toHaveBeenCalledTimes(2);
        const audits = await mockPg('audit_log').where({ action: 'sms_commitment.fulfillment.shadow' });
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ actor_type: 'system', resource_type: 'call_commitment', resource_id: row.id });
        expect(audits[0].metadata).toMatchObject({ commitment_id: row.id, kind: 'other', base_verdict: 'open', shadow_verdict: 'fulfilled',
          new_records: [{ type: 'invoice', id: invoice.id }], shadow_record: { type: 'invoice', id: invoice.id } });
        // The stored verdict is the normal one: shadow never writes a fulfillment check of its own.
        expect((await mockPg('call_commitments').first()).sms_context.fulfillment_check.verdict).toBe('open');
        await tick(2 * 3600000);
        expect(dispatchWithFallback).toHaveBeenCalledTimes(2);
        expect(await mockPg('audit_log').where({ action: 'sms_commitment.fulfillment.shadow' })).toHaveLength(1);
      });

      test('shadow: nothing new in the extended evidence means no extra model call and no audit row', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'shadow';
        await staffPromise();
        dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
        await tick(3600000);
        expect(dispatchWithFallback).not.toHaveBeenCalled();
        expect(await mockPg('audit_log').where({ action: 'sms_commitment.fulfillment.shadow' })).toHaveLength(0);
      });

      test('shadow: a provider failure writes no row (retried on a later run); off writes none at all', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'shadow';
        await staffPromise();
        await prepayInvoice(at(60000));
        dispatchWithFallback.mockReset().mockResolvedValueOnce({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } })
          .mockResolvedValueOnce({ ok: false });
        await tick(3600000);
        expect(await mockPg('audit_log').where({ action: 'sms_commitment.fulfillment.shadow' })).toHaveLength(0);
        delete process.env.GATE_PROMISE_RECORD_EVIDENCE;
        dispatchWithFallback.mockReset().mockResolvedValue({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } });
        await tick(2 * 3600000);
        expect((await mockPg('audit_log').whereIn('action', ['sms_commitment.fulfillment.shadow', 'sms_commitment.on_track.shadow']))).toHaveLength(0);
      });

      test('shadow: at most 10 extra model calls in one run', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'shadow';
        const row = await staffPromise();
        // Twelve more open promises from the same text; each one is a shadow candidate.
        const copies = Array.from({ length: 12 }, (_, i) => ({ ...row, id: randomUUID(), description: `copy ${i}`, commitment_key: `copy-${i}`, created_at: new Date(), updated_at: new Date() }));
        await mockPg('call_commitments').insert(copies.map((c) => ({ ...c, evidence: JSON.stringify(c.evidence), sms_context: JSON.stringify(c.sms_context) })));
        await prepayInvoice(at(60000));
        const verify = jest.fn(async () => ({ verdict: 'open', evidence_hash: 'x', retry_after: null }));
        await refreshSmsCommitments({ conn: mockPg, now: at(3600000), verify });
        const shadowCalls = verify.mock.calls.filter(([commitment]) => Object.getOwnPropertySymbols(commitment).length > 0);
        expect(shadowCalls).toHaveLength(10);
        expect(await mockPg('audit_log').where({ action: 'sms_commitment.fulfillment.shadow' })).toHaveLength(10);
      });
    });

    describe('rule 2: an estimate the customer accepted after the ask', () => {
      const estimateRow = async (extra = {}) => {
        const [estimate] = await mockPg('estimates').insert({ customer_id: message.customer_id, property_id: context.properties[0].id,
          status: 'accepted', service_interest: 'Biting midge treatment', price_locked_by: 'manual_accept',
          estimate_data: { deliveryState: { lastDeliveredAt: at(-2 * 86400000).toISOString() } }, accepted_at: at(3600000), ...extra }).returning('id');
        return estimate;
      };
      const load = async () => {
        const current = await currentOf(await mockPg('call_commitments').first());
        const evidence = await loadSmsFulfillmentEvidence(mockPg, current, message, at(7200000));
        return { current, evidence };
      };
      afterEach(() => { delete process.env.GATE_PROMISE_RECORD_EVIDENCE; });

      test('sent before the ask, accepted after it: refused with the gate off, grounded with it true', async () => {
        await recordMessageOperations(mockPg, message, result, context);
        const estimate = await estimateRow();
        let { current, evidence } = await load();
        expect(evidence.records.find((r) => r.id === estimate.id)).toBeUndefined();
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'shadow';
        ({ current, evidence } = await load());
        expect(evidence.records.find((r) => r.id === estimate.id)).toBeUndefined();
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        ({ current, evidence } = await load());
        const witness = evidence.records.find((r) => r.id === estimate.id);
        expect(witness).toBeDefined();
        expect(admissibleWitness(witness, current, evidence.records)).toBe(true);
        expect(groundFulfillment({ verdict: 'fulfilled', record_ref: witness.ref, quote: 'Biting midge' }, evidence, current))
          .toMatchObject({ verdict: 'fulfilled', record_type: 'estimate', record_id: estimate.id });
      });

      test('accepted BEFORE the ask, another customer\'s, and another property\'s are not evidence; sent after the ask still is', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        await recordMessageOperations(mockPg, message, result, context);
        const before = await estimateRow({ accepted_at: at(-86400000) });
        const stranger = randomUUID();
        await mockPg('customers').insert({ id: stranger, first_name: 'Other', last_name: 'Fixture', phone: '+12025550188' });
        const foreign = await estimateRow({ customer_id: stranger });
        const otherProperty = randomUUID();
        await mockPg('customer_properties').insert({ id: otherProperty, customer_id: message.customer_id, address_line1: '9 Other Lane', city: 'Sarasota', zip: '34236', active: true });
        const elsewhere = await estimateRow({ property_id: otherProperty });
        const sentAfter = await estimateRow({ accepted_at: null, price_locked_by: null, status: 'sent',
          estimate_data: { deliveryState: { lastDeliveredAt: at(1800000).toISOString() } } });
        const { current, evidence } = await load();
        expect(evidence.records.find((r) => r.id === before.id)).toBeUndefined();
        expect(evidence.records.find((r) => r.id === foreign.id)).toBeUndefined();
        const admitted = evidence.records.filter((r) => r.type === 'estimate' && admissibleWitness(r, current, evidence.records)).map((r) => r.id);
        expect(admitted).toContain(sentAfter.id);
        expect(admitted).not.toContain(elsewhere.id);
      });

      test('shadow: an open ask with an accepted estimate writes one audit row and still rings', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'shadow';
        await recordMessageOperations(mockPg, message, result, context);
        const row = await mockPg('call_commitments').first();
        await mockPg('call_commitments').where({ id: row.id }).update({ due_at: at(1000) });
        const estimate = await estimateRow();
        // A quote sent after the ask but unrelated gives the normal check something to read.
        dispatchWithFallback.mockReset().mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `estimate:${estimate.id}`, quote: 'Biting midge' } });
        await refreshSmsCommitments({ conn: mockPg, now: at(7200000) });
        const audits = await mockPg('audit_log').where({ action: 'sms_commitment.fulfillment.shadow' });
        expect(audits).toHaveLength(1);
        expect(audits[0].metadata).toMatchObject({ kind: 'send_estimate', new_records: [{ type: 'estimate', id: estimate.id }], shadow_verdict: 'fulfilled' });
        expect(await mockPg('call_commitments').where({ id: row.id }).first()).toMatchObject({ status: 'open' });
      });
    });

    describe('rule 3: on track until the visit', () => {
      const NOW = 2 * 3600000;
      const kindOf = (kind) => ({ kind, basis: 'promise' });
      const windowEnd = () => at(4 * 3600000);
      const visitRow = (extra = {}) => ({ customer_id: message.customer_id, property_id: context.properties[0].id,
        service_type: 'Lawn Care Re-Service', status: 'confirmed', scheduled_date: etDateString(windowEnd()),
        window_start: '00:00:00', window_end: `${hhmm(windowEnd())}:00`, created_at: at(3600000), ...extra });
      const tick = (ms = NOW) => refreshSmsCommitments({ conn: mockPg, now: at(ms), verify: async () => ({ verdict: 'open' }) });
      const rings = () => NotificationService.notifyAdmin.mock.calls.length;

      test('gate off: the overdue promise rings although a visit is booked (old behavior)', async () => {
        await staffPromise();
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(rings()).toBe(1);
      });

      test('gate true: no ring while the visit window is ahead; it rings once the window has ended', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise();
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(rings()).toBe(0);
        expect(await mockPg('call_commitments').where({ id: row.id }).first()).toMatchObject({ status: 'open' });
        expect(await mockPg('notifications')).toHaveLength(0);
        await tick(5 * 3600000);
        expect(rings()).toBe(1);
      });

      // A visit months out holds nothing: the promise was due on the text's day (F4 horizon, 14 days).
      const farVisitRow = () => visitRow({ scheduled_date: etDateString(addETDays(windowEnd(), 30)) });

      test('gate true: a visit booked past 14 days after the due day does not hold the ring', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise();
        await mockPg('scheduled_services').insert(farVisitRow());
        await tick();
        expect(rings()).toBe(1);
        expect(await mockPg('call_commitments').where({ id: row.id }).first()).toMatchObject({ status: 'open' });
      });

      test('gate true: the far visit also holds nothing for a promise that shares its text with an overdue sibling; both ring', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const held = await staffPromise();
        const report = await overdueReport(randomUUID());
        await mockPg('scheduled_services').insert(farVisitRow());
        await tick();
        expect(rings()).toBe(2);
        const rungIds = NotificationService.notifyAdmin.mock.calls.map(([, , , options]) => options.metadata.commitment_id);
        expect(rungIds).toEqual(expect.arrayContaining([held.id, report]));
      });

      // An alert an earlier ring left open (the promise was overdue before the visit was booked).
      const openAlert = (ids) => mockPg('notifications').insert({ id: randomUUID(), recipient_type: 'admin', category: 'alert',
        title: 'Comms — follow up with Synthetic Fixture', body: 'old',
        metadata: JSON.stringify({ dedupeKey: `sms-commitment-customer:${message.customer_id}`, triggerKey: 'sms_operational_followup',
          customerId: message.customer_id, sms_log_id: message.id, commitment_id: ids[0], commitment_ids: ids }) })
        .returning('id').then(([alert]) => alert.id);
      const alertOf = (id) => mockPg('notifications').where({ id }).first('done_at', 'done_by', 'resolution');

      test('gate true: an alert that rang before the visit was booked closes while the visit is ahead; after the window a fresh one rings', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const held = await staffPromise();
        const alert = await openAlert([held.id]);
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(rings()).toBe(0);
        const closed = await alertOf(alert);
        expect(closed.done_at).not.toBeNull();
        expect(closed).toMatchObject({ done_by: 'sms-commitments', resolution: expect.stringMatching(/^On track: a visit is booked until /) });
        await tick(5 * 3600000);
        expect(rings()).toBe(1);
      });

      test('gate true: the alert stays open while another promise from the text is open, without the held promise', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise();
        // A second open promise from the same text, of a kind rule 3 never holds, due later.
        await mockPg('call_commitments').insert({ sms_log_id: message.id, commitment_key: randomUUID(), party: 'waves', kind: 'send_report',
          description: 'send the service report', channel: 'sms', due_at: at(3 * 86400000), due_basis: 'default_kind', source: 'ai', extractor_version: 'test',
          evidence: JSON.stringify([{ quote: "I'll adjust the payment terms", sms_log_id: message.id, matched: true, speaker: 'agent' }]),
          sms_context: { basis: 'promise', property_id: null, customer_id: message.customer_id, source_at: message.created_at } });
        const other = await mockPg('call_commitments').where({ kind: 'send_report' }).first('id');
        const shared = await openAlert([row.id, other.id]);
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        // The customer's one alert stays open for the other promise.
        expect((await alertOf(shared)).done_at).toBeNull();
        // The usual closer rewrites it to the promise still open: a quiet refresh, no ring.
        expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
        const [, , , refreshed] = NotificationService.notifyAdmin.mock.calls[0];
        expect(refreshed).toMatchObject({ dedupeKey: `sms-commitment-customer:${message.customer_id}`, dedupeOpenOnly: true });
        expect(refreshed.ringOnRefresh()).toBe(false);
        expect(refreshed.metadata.commitment_ids).toEqual([other.id]);
      });

      test('gate true: two overdue promises from one text, both held by the visit: the shared alert closes, no refresh', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const held = await staffPromise();
        // A second overdue promise from the same text, of a kind rule 3 holds too.
        const [second] = await mockPg('call_commitments').insert({ sms_log_id: message.id, commitment_key: randomUUID(), party: 'waves', kind: 'callback',
          description: 'call them back Monday', channel: 'sms', due_at: at(1000), due_basis: 'default_kind', source: 'ai', extractor_version: 'test',
          evidence: JSON.stringify([{ quote: 'follow up with you Monday', sms_log_id: message.id, matched: true, speaker: 'agent' }]),
          sms_context: { basis: 'promise', property_id: null, customer_id: message.customer_id, source_at: message.created_at } }).returning('id');
        const shared = await openAlert([held.id, second.id]);
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(rings()).toBe(0);
        expect((await alertOf(shared)).done_at).not.toBeNull();
      });

      // A second overdue promise from the same text, of a kind rule 3 never holds.
      const overdueReport = (id, smsLogId = message.id) => mockPg('call_commitments').insert({ id, sms_log_id: smsLogId, commitment_key: randomUUID(), party: 'waves', kind: 'send_report',
        description: 'send the service report', channel: 'sms', due_at: at(1000), due_basis: 'default_kind', source: 'ai', extractor_version: 'test',
        evidence: JSON.stringify([{ quote: "I'll adjust the payment terms", sms_log_id: message.id, matched: true, speaker: 'agent' }]),
        sms_context: { basis: 'promise', property_id: null, customer_id: message.customer_id, source_at: message.created_at } })
        .returning('id').then(([inserted]) => inserted.id);

      // The scan runs in id order: the sibling's id puts it after or before the held promise.
      test.each([['after', 'ffffffff-ffff-4fff-bfff-ffffffffffff'], ['before', '00000000-0000-4000-8000-000000000001']])(
        'gate true: an overdue sibling scanned %s the held promise rings an alert without it (Codex #6974 r3)', async (_order, siblingId) => {
          process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
          const held = await staffPromise();
          // The held promise's stored check says "can't tell": that must not set the alert's state either.
          await mockPg('call_commitments').where({ id: held.id })
            .update({ sms_context: mockPg.raw("sms_context || jsonb_build_object('fulfillment_check', jsonb_build_object('verdict', 'uncertain'))") });
          const report = await overdueReport(siblingId);
          await mockPg('scheduled_services').insert(visitRow());
          await tick();
          expect(rings()).toBe(1);
          const [, , , rung] = NotificationService.notifyAdmin.mock.calls[0];
          expect(rung.metadata).toMatchObject({ commitment_id: report, commitment_ids: [report], verification: 'open' });
        });

      test('gate true: the sibling settling closes the shared alert while the visit holds the other promise', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const held = await staffPromise();
        const report = await overdueReport(randomUUID());
        const shared = await openAlert([held.id, report]);
        await mockPg('scheduled_services').insert(visitRow());
        await mockPg('call_commitments').where({ id: report }).update({ status: 'fulfilled' });
        await mockPg.transaction((trx) => closeSmsCommitmentAlerts(trx, { commitmentId: report, smsLogId: message.id, now: at(NOW) },
          { done_at: trx.fn.now(), done_by: 'sms-commitments', resolution: 'The text follow-up was done' }));
        expect((await alertOf(shared)).done_at !== null).toBe(true);
      });

      test('gate true: an alert a person already marked done stays theirs (the on-track close touches open rows only)', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const held = await staffPromise();
        const alert = await openAlert([held.id]);
        const person = randomUUID();
        await mockPg('notifications').where({ id: alert }).update({ done_at: at(-60000), done_by: person, resolution: 'Called them' });
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(await alertOf(alert)).toMatchObject({ done_by: person, resolution: 'Called them' });
      });

      test('gate true: a held promise comes back without a second ring while the alert still shows a promise from its text', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const actual = jest.requireActual('../services/notification-service');
        NotificationService.notifyAdmin.mockImplementation(actual.notifyAdmin.bind(actual));
        const held = await staffPromise();
        const report = await overdueReport(randomUUID());
        await tick();
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        const [alert] = await mockPg('notifications');
        expect(alert.metadata.commitment_ids).toEqual([report]);
        // A person reads the alert. The visit window ends and the held promise is still open.
        await mockPg('notifications').where({ id: alert.id }).update({ read_at: new Date() });
        const read = await mockPg('notifications').where({ id: alert.id }).first();
        await tick(5 * 3600000);
        const [back, ...more] = await mockPg('notifications');
        expect(more).toHaveLength(0);
        // It is listed again, after the promise the alert already showed. The alert stays read and in its place.
        expect(back.metadata.commitment_ids).toEqual([report, held.id]);
        expect(back).toMatchObject({ done_at: null, read_at: read.read_at, created_at: read.created_at });
        expect(back.metadata.rungAt).toEqual(read.metadata.rungAt);
      });

      // The alert stayed open for another text while the visit held the only promise of this one. An alert keyed on
      // this text closed at the hold and a fresh one rang after the window (the test above); the customer's alert
      // rings again the same way.
      test('gate true: a held promise rings the open customer alert again after the visit window when no promise from its text is on it', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const actual = jest.requireActual('../services/notification-service');
        NotificationService.notifyAdmin.mockImplementation(actual.notifyAdmin.bind(actual));
        const held = await staffPromise();
        const [other] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_body: 'I will send the service report today.', created_at: at(500) }).returning('id');
        const report = await overdueReport(randomUUID(), other.id);
        await tick();
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        const [alert, ...more] = await mockPg('notifications');
        expect(more).toHaveLength(0);
        expect(alert.metadata.commitment_ids).toEqual([report]);
        await mockPg('notifications').where({ id: alert.id }).update({ read_at: new Date() });
        const read = await mockPg('notifications').where({ id: alert.id }).first();
        await tick(5 * 3600000);
        const [back, ...rest] = await mockPg('notifications');
        expect(rest).toHaveLength(0);
        // The same row rings: unread again, with the promise that came back first.
        expect(back.metadata.commitment_ids).toEqual([held.id, report]);
        expect(back).toMatchObject({ id: alert.id, done_at: null, read_at: null });
        expect(back.metadata.rungAt).toBeTruthy();
        expect(back.metadata.rungAt).not.toEqual(read.metadata.rungAt);
      });

      test('gate true: a promise the customer alert spoke for, then held by a visit, does not ring "kept late" when its late record lands', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const actual = jest.requireActual('../services/notification-service');
        NotificationService.notifyAdmin.mockImplementation(actual.notifyAdmin.bind(actual));
        const held = await staffPromise();
        const report = await overdueReport(randomUUID());
        // Both are overdue with no visit booked: one alert lists both.
        await tick();
        const [alert, ...more] = await mockPg('notifications');
        expect(more).toHaveLength(0);
        expect([...alert.metadata.commitment_ids].sort()).toEqual([held.id, report].sort());
        // A visit is booked: the held promise leaves the alert, which stays open for the other one.
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        const kept = await mockPg('notifications').where({ id: alert.id }).first();
        expect(kept.done_at).toBeNull();
        expect(kept.metadata.commitment_ids).toEqual([report]);
        // The alert keeps the text it spoke for, as an alert keyed on that text kept its key after it closed.
        expect(kept.metadata.spoke_for).toEqual([message.id]);
        await applySmsCommitmentUpdate(mockPg, report, { customerId: message.customer_id, action: 'fulfill', reviewedBy: randomUUID() });
        // After the visit window the records show the held promise done, later than promised.
        const late = at(4.5 * 3600000);
        const [guide] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_type: 'prep_guide', admin_user_id: null,
          message_body: 'Your treatment prep guide: portal.example.invalid/prep', created_at: late }).returning('id');
        dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `sms:${guide.id}`, quote: 'Your treatment prep guide' } });
        NotificationService.notifyAdmin.mockClear();
        expect(await refreshSmsCommitments({ conn: mockPg, now: at(5 * 3600000) })).toMatchObject({ fulfilled: 1 });
        // The alert had spoken for it: no second ring, and the promise closes on this check.
        expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
        expect((await mockPg('call_commitments').where({ id: held.id }).first()).status).toBe('fulfilled');
        expect(await mockPg('notifications')).toHaveLength(1);
      });

      // Closed history of an older build's key: no code writes these keys any more, but a closed row still counts as
      // having spoken for the promise's text, so the "kept late" ring stays quiet.
      test.each([['a closed alert an older build keyed on the promise', (held) => `sms-commitment:${held.id}`, 0],
        ['a closed alert an older build keyed on its text', () => `sms-commitment-source:${message.id}`, 0],
        ['no earlier alert', null, 1]])('a promise kept late whose only earlier alert is %s', async (_name, olderKey, rang) => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const held = await staffPromise();
        if (olderKey) {
          await mockPg('notifications').insert({ id: randomUUID(), recipient_type: 'admin', category: 'alert', title: 'Comms — follow up with Synthetic Fixture', body: 'old',
            done_at: at(3600000), done_by: STAFF, read_at: at(3600000),
            metadata: JSON.stringify({ dedupeKey: olderKey(held), triggerKey: 'sms_operational_followup', customerId: message.customer_id, sms_log_id: message.id, commitment_id: held.id }) });
        }
        const [guide] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_type: 'prep_guide', admin_user_id: null,
          message_body: 'Your treatment prep guide: portal.example.invalid/prep', created_at: at(4.5 * 3600000) }).returning('id');
        dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `sms:${guide.id}`, quote: 'Your treatment prep guide' } });
        NotificationService.notifyAdmin.mockClear();
        // Quiet: the promise closes on this check. With no alert that spoke for it, the late record rings first and
        // the row closes on a later tick.
        expect(await refreshSmsCommitments({ conn: mockPg, now: at(5 * 3600000) })).toMatchObject({ fulfilled: 1 - rang });
        expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(rang);
        expect((await mockPg('call_commitments').where({ id: held.id }).first()).status).toBe(rang ? 'open' : 'fulfilled');
      });

      test.each(['other', 'callback', 'technician_follow_up'])('gate true: a %s promise is held the same way', async (kind) => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        await staffPromise(kindOf(kind));
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(rings()).toBe(0);
      });

      test.each(['before the promise', 'a series child', 'cancelled', 'no_show', 'another property'])('gate true: a visit that is %s does not hold the ring', async (kind) => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        await staffPromise();
        const extra = {
          'before the promise': { created_at: at(-3600000) }, 'a series child': {}, cancelled: { status: 'cancelled' }, no_show: { status: 'no_show' },
          'another property': {},
        }[kind];
        if (kind === 'a series child') {
          const [parent] = await mockPg('scheduled_services').insert(visitRow({ created_at: at(-3600000) })).returning('id');
          extra.recurring_parent_id = parent.id;
        }
        if (kind === 'another property') {
          // The promise names the first property; the booked visit is at a second one.
          await mockPg('call_commitments').update({ sms_context: mockPg.raw("sms_context || jsonb_build_object('property_id', ?::text)", [context.properties[0].id]) });
          const otherId = randomUUID();
          await mockPg('customer_properties').insert({ id: otherId, customer_id: message.customer_id, address_line1: '9 Other Lane', city: 'Sarasota', zip: '34236', active: true });
          extra.property_id = otherId;
        }
        await mockPg('scheduled_services').insert(visitRow(extra));
        await tick();
        expect(rings()).toBe(1);
      });

      test('gate true: a customer request (basis request, the spilled-product case) is held until the window ends, then rings', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
        const row = await staffPromise({ basis: 'request' });
        expect((await mockPg('call_commitments').where({ id: row.id }).first()).sms_context.basis).toBe('request');
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(rings()).toBe(0);
        await tick(5 * 3600000);
        expect(rings()).toBe(1);
      });

      test('gate off: the same customer request rings although a visit is booked (old behavior)', async () => {
        await staffPromise({ basis: 'request' });
        await mockPg('scheduled_services').insert(visitRow());
        await tick();
        expect(rings()).toBe(1);
      });

      test.each([['true', 0], [undefined, 1]])('gate %p: a promise the visit answers (en route) after its due time rings the kept-late bell %p time(s)', async (gate, expected) => {
        if (gate) process.env.GATE_PROMISE_RECORD_EVIDENCE = gate;
        const row = await staffPromise();
        const [visit] = await mockPg('scheduled_services').insert(visitRow({ status: 'en_route' })).returning('id');
        await mockPg('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'en_route', transitioned_at: at(NOW - 60000) });
        dispatchWithFallback.mockResolvedValue({ ok: true, json: { verdict: 'fulfilled', record_ref: `visit:${visit.id}`,
          quote: 'en route/on site/completed after the request' } });
        await refreshSmsCommitments({ conn: mockPg, now: at(NOW) });
        expect(rings()).toBe(expected);
        expect((await mockPg('call_commitments').where({ id: row.id }).first()).status).toBe(expected ? 'open' : 'fulfilled');
      });

      test('shadow: the ring still happens and ONE audit row a day records the visit it would have waited for', async () => {
        process.env.GATE_PROMISE_RECORD_EVIDENCE = 'shadow';
        const row = await staffPromise();
        const [visit] = await mockPg('scheduled_services').insert(visitRow()).returning('id');
        await tick();
        expect(rings()).toBe(1);
        let audits = await mockPg('audit_log').where({ action: 'sms_commitment.on_track.shadow' });
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ resource_type: 'call_commitment', resource_id: row.id });
        expect(audits[0].metadata).toMatchObject({ commitment_id: row.id, kind: 'other', visit_id: visit.id });
        // The row carries the database clock while tick() runs 2 h ahead of it, so
        // from about 9:50 PM ET the next run read a new Eastern day and wrote a
        // second row. Stamp the row at its run's time; keep the next run in that day.
        await mockPg('audit_log').where({ id: audits[0].id }).update({ created_at: at(NOW) });
        const dayEnd = parseETDateTime(`${etDateString(addETDays(at(NOW), 1))}T00:00`).getTime() - 1;
        await tick(Math.min(NOW + 600000, dayEnd - message.created_at.getTime()));
        audits = await mockPg('audit_log').where({ action: 'sms_commitment.on_track.shadow' });
        expect(audits).toHaveLength(1);
      });
    });
  });

  describe('obsolete pre-churn scheduling dismissal & merged-alert lifecycle', () => {
    test('adopts and closes a former owner alert after customer merge, while keeping mixed-owner merge-undo alerts open', async () => {
      const churnedAt = etDateString(new Date(message.created_at.getTime() + 3 * 86400000));
      const now = new Date(message.created_at.getTime() + 5 * 86400000);
      const otherCustomerId = randomUUID();
      await mockPg('customers').insert({
        id: otherCustomerId, first_name: 'Other', last_name: 'Owner',
        phone: '+12025550177', active: true,
      });

      // Case 1: commitment created on otherCustomerId, alert keyed on otherCustomerId,
      // then customer merged into message.customer_id (which is now inactive/churned).
      const obsoleteId = randomUUID();
      await mockPg('customers').where({ id: message.customer_id }).update({ active: false, churned_at: churnedAt });
      await mockPg('call_commitments').insert({
        id: obsoleteId,
        sms_log_id: message.id,
        party: 'waves',
        kind: 'schedule_visit',
        status: 'open',
        commitment_key: `obsolete-merge-${obsoleteId}`,
        description: 'Reschedule my spray',
        evidence: JSON.stringify([{ quote: 'Reschedule my spray', sms_log_id: message.id }]),
        sms_context: JSON.stringify({ basis: 'request', customer_id: otherCustomerId, source_at: message.created_at.toISOString() }),
        due_at: new Date(message.created_at.getTime() + 3600000),
      });
      const [mergedAlert] = await mockPg('notifications').insert({
        recipient_type: 'admin',
        category: 'sms_commitment_overdue',
        title: 'Overdue ask',
        body: 'Reschedule my spray',
        link: `/admin/customers?customerId=${otherCustomerId}`,
        metadata: JSON.stringify({
          dedupeKey: `sms-commitment-customer:${otherCustomerId}`,
          customerId: otherCustomerId,
          commitment_id: obsoleteId,
          commitment_ids: [obsoleteId],
          sms_log_id: message.id,
        }),
      }).returning('id');

      const out = await refreshSmsCommitments({ conn: mockPg, now, verify: jest.fn() });
      expect(out.dismissed).toBe(1);
      expect((await mockPg('call_commitments').where({ id: obsoleteId }).first()).status).toBe('dismissed');
      expect((await mockPg('notifications').where({ id: mergedAlert.id }).first()).done_at).not.toBeNull();

      // Case 2: merge-undo mixed-owner alert (keyed on message.customer_id, listing both
      // message.customer_id's obsolete commitment AND otherCustomerId's still-open commitment).
      const obsoleteId2 = randomUUID();
      const otherSmsId = randomUUID();
      const otherPromiseId = randomUUID();
      await mockPg('sms_log').insert({
        ...message, id: otherSmsId, customer_id: otherCustomerId, from_phone: '+12025550177',
        message_body: 'Please call me about ants',
      });
      await mockPg('call_commitments').insert([
        {
          id: obsoleteId2, sms_log_id: message.id, party: 'waves', kind: 'schedule_visit', status: 'open',
          commitment_key: `obsolete-mixed-${obsoleteId2}`, description: 'Reschedule my spray',
          evidence: JSON.stringify([{ quote: 'Reschedule my spray', sms_log_id: message.id }]),
          sms_context: JSON.stringify({ basis: 'request', customer_id: message.customer_id, source_at: message.created_at.toISOString() }),
          due_at: new Date(message.created_at.getTime() + 3600000),
        },
        {
          id: otherPromiseId, sms_log_id: otherSmsId, party: 'waves', kind: 'callback', status: 'open',
          commitment_key: `other-open-${otherPromiseId}`, description: 'Call me back',
          evidence: JSON.stringify([{ quote: 'Please call me about ants', sms_log_id: otherSmsId }]),
          sms_context: JSON.stringify({ basis: 'request', customer_id: otherCustomerId, source_at: message.created_at.toISOString() }),
          due_at: new Date(now.getTime() + 86400000),
        },
      ]);
      const [mixedAlert] = await mockPg('notifications').insert({
        recipient_type: 'admin',
        category: 'sms_commitment_overdue',
        title: 'Mixed alert',
        body: 'Two promises',
        link: `/admin/customers?customerId=${message.customer_id}`,
        metadata: JSON.stringify({
          dedupeKey: `sms-commitment-customer:${message.customer_id}`,
          customerId: message.customer_id,
          commitment_id: obsoleteId2,
          commitment_ids: [obsoleteId2, otherPromiseId],
          sms_log_id: message.id,
        }),
      }).returning('id');

      // Consecutive refreshes must defer and preserve BOTH commitment IDs on the mixed-owner alert.
      const verifySpy = jest.fn(async () => ({ verdict: 'open', reason: 'open', evidence_hash: 'x', retry_after: null }));
      for (let i = 0; i < 2; i += 1) {
        const outMixed = await refreshSmsCommitments({ conn: mockPg, now, verify: verifySpy });
        expect(outMixed.dismissed || 0).toBe(0);
        expect((await mockPg('call_commitments').where({ id: obsoleteId2 }).first()).status).toBe('open');
        const alertRow = await mockPg('notifications').where({ id: mixedAlert.id }).first();
        expect(alertRow.done_at).toBeNull();
        const meta = typeof alertRow.metadata === 'string' ? JSON.parse(alertRow.metadata) : alertRow.metadata;
        expect(meta.commitment_ids.sort()).toEqual([obsoleteId2, otherPromiseId].sort());
      }
      expect(verifySpy).not.toHaveBeenCalled();
    });

    test('keeps pre-churn scheduling request open for unresolved confirmed misses and defers without deadlock when a visit is locked', async () => {
      const churnedAt = etDateString(new Date(message.created_at.getTime() + 3 * 86400000));
      const now = new Date(message.created_at.getTime() + 5 * 86400000);
      await mockPg('customers').where({ id: message.customer_id }).update({ active: false, churned_at: churnedAt });

      const visitId = randomUUID();
      await mockPg('scheduled_services').insert({
        id: visitId,
        customer_id: message.customer_id,
        property_id: context.properties[0].id,
        service_type: 'General Pest',
        scheduled_date: etDateString(new Date(message.created_at.getTime() - 2 * 86400000)),
        window_start: '09:00:00',
        status: 'no_show',
      });
      const missLogId = randomUUID();
      await mockPg('reschedule_log').insert({
        id: missLogId,
        scheduled_service_id: visitId,
        customer_id: message.customer_id,
        reason_code: 'customer_noshow',
        miss_confirmed_at: new Date(message.created_at.getTime() + 86400000),
        resolved_at: null,
      });

      const commitmentId = randomUUID();
      await mockPg('call_commitments').insert({
        id: commitmentId,
        sms_log_id: message.id,
        party: 'waves',
        kind: 'schedule_visit',
        status: 'open',
        commitment_key: `obsolete-miss-${commitmentId}`,
        description: 'Rebook my missed visit',
        evidence: JSON.stringify([{ quote: 'Rebook my missed visit', sms_log_id: message.id }]),
        sms_context: JSON.stringify({ basis: 'request', customer_id: message.customer_id, source_at: message.created_at.toISOString() }),
        due_at: new Date(message.created_at.getTime() + 3600000),
      });

      const verifyKeep = jest.fn(async () => ({ verdict: 'open', reason: 'still open', evidence_hash: 'h1', retry_after: null }));
      const outConfirmedMiss = await refreshSmsCommitments({ conn: mockPg, now, verify: verifyKeep });
      expect(outConfirmedMiss.dismissed || 0).toBe(0);
      expect((await mockPg('call_commitments').where({ id: commitmentId }).first()).status).toBe('open');
      expect(verifyKeep).toHaveBeenCalledTimes(1);

      // Once the confirmed miss is resolved, a concurrent visit lock must defer
      // cleanly via NOWAIT (zero deadlock/error) without verifying or dismissing.
      await mockPg('reschedule_log').where({ id: missLogId }).update({ resolved_at: now, resolution: 'handled' });
      const verifyContended = jest.fn(async () => ({ verdict: 'open', reason: 'should not run', evidence_hash: 'h2', retry_after: null }));
      const lockTrx = await mockPg.transaction();
      try {
        await lockTrx('scheduled_services').where({ id: visitId }).forUpdate().first('id');
        const outContended = await refreshSmsCommitments({ conn: mockPg, now, verify: verifyContended });
        expect(outContended.dismissed || 0).toBe(0);
        expect((await mockPg('call_commitments').where({ id: commitmentId }).first()).status).toBe('open');
        expect(verifyContended).not.toHaveBeenCalled();
      } finally {
        await lockTrx.rollback();
      }

      // After the visit lock clears, the next tick dismisses cleanly.
      const outCleared = await refreshSmsCommitments({ conn: mockPg, now, verify: verifyContended });
      expect(outCleared.dismissed).toBe(1);
      expect((await mockPg('call_commitments').where({ id: commitmentId }).first()).status).toBe('dismissed');
    });

    test('preserves requests when a past-dated visit is held or a manual no_show lacks a resolved reschedule_log entry', async () => {
      const churnedAt = etDateString(new Date(message.created_at.getTime() + 3 * 86400000));
      const now = new Date(message.created_at.getTime() + 5 * 86400000);
      await mockPg('customers').where({ id: message.customer_id }).update({ active: false, churned_at: churnedAt });

      const commitmentId = randomUUID();
      await mockPg('call_commitments').insert({
        id: commitmentId,
        sms_log_id: message.id,
        party: 'waves',
        kind: 'schedule_visit',
        status: 'open',
        commitment_key: `obsolete-held-noshow-${commitmentId}`,
        description: 'Reschedule my visit',
        evidence: JSON.stringify([{ quote: 'Reschedule my visit', sms_log_id: message.id }]),
        sms_context: JSON.stringify({ basis: 'request', customer_id: message.customer_id, source_at: message.created_at.toISOString() }),
        due_at: new Date(message.created_at.getTime() + 3600000),
      });

      // Case 1: past-dated held visit still needs rescheduling to release the hold.
      const heldVisitId = randomUUID();
      await mockPg('scheduled_services').insert({
        id: heldVisitId,
        customer_id: message.customer_id,
        property_id: context.properties[0].id,
        service_type: 'General Pest',
        scheduled_date: etDateString(new Date(message.created_at.getTime() - 3 * 86400000)),
        window_start: '09:00:00',
        status: 'confirmed',
        held_at: new Date(message.created_at.getTime() - 2 * 86400000),
      });
      const verifyOpen = jest.fn(async () => ({ verdict: 'open', reason: 'still open', evidence_hash: 'h-hold', retry_after: null }));
      const outHeld = await refreshSmsCommitments({ conn: mockPg, now, verify: verifyOpen });
      expect(outHeld.dismissed || 0).toBe(0);
      expect((await mockPg('call_commitments').where({ id: commitmentId }).first()).status).toBe('open');

      // Case 2: once the held visit is cancelled, a manual no_show with no reschedule_log entry yet still blocks dismissal.
      await mockPg('scheduled_services').where({ id: heldVisitId }).update({ status: 'cancelled', held_at: null });
      const noShowVisitId = randomUUID();
      await mockPg('scheduled_services').insert({
        id: noShowVisitId,
        customer_id: message.customer_id,
        property_id: context.properties[0].id,
        service_type: 'General Pest',
        scheduled_date: etDateString(new Date(message.created_at.getTime() - 1 * 86400000)),
        window_start: '09:00:00',
        status: 'no_show',
      });
      await mockPg('job_status_history').insert({
        id: randomUUID(),
        job_id: noShowVisitId,
        from_status: 'confirmed',
        to_status: 'no_show',
        transitioned_by: randomUUID(),
        transitioned_at: new Date(message.created_at.getTime() + 3600000),
      });
      const outManualNoShow = await refreshSmsCommitments({ conn: mockPg, now, verify: verifyOpen });
      expect(outManualNoShow.dismissed || 0).toBe(0);
      expect((await mockPg('call_commitments').where({ id: commitmentId }).first()).status).toBe('open');

      // Once a matching customer_noshow entry is resolved after the mark, dismissal succeeds.
      await mockPg('reschedule_log').insert({
        id: randomUUID(),
        scheduled_service_id: noShowVisitId,
        customer_id: message.customer_id,
        reason_code: 'customer_noshow',
        resolved_at: now,
        resolution: 'handled',
      });
      const outResolved = await refreshSmsCommitments({ conn: mockPg, now, verify: verifyOpen });
      expect(outResolved.dismissed).toBe(1);
      expect((await mockPg('call_commitments').where({ id: commitmentId }).first()).status).toBe('dismissed');
    });
  });

  // Owner 2026-12-27: "we'll take you off tomorrow" is done when the calendar shows it, never by a later text.
  describe('a promise only the calendar can keep', () => {
    const { etDateString, addETDays } = require('../utils/datetime-et');
    let tomorrow; let visitId;
    const promise = async (description, extra = {}) => {
      Object.assign(message, { direction: 'outbound', from_phone: message.to_phone, to_phone: message.from_phone, message_type: 'manual', status: 'delivered',
        admin_user_id: '00000000-0000-4000-8000-000000000104', message_body: `No problem, we will ${description}.` });
      await mockPg('sms_log').where({ id: message.id }).update({ direction: 'outbound', from_phone: message.from_phone, to_phone: message.to_phone,
        message_type: 'manual', status: 'delivered', admin_user_id: message.admin_user_id, message_body: message.message_body });
      context = await loadMessageContext(mockPg, message);
      await recordMessageOperations(mockPg, message, { dropped: 0, facts: [], obligations: [{ party: 'waves', kind: 'other', basis: 'promise',
        description, quote: message.message_body, property_id: null, due_text: null, due_at: null, ...extra }] }, context);
      return mockPg('call_commitments').first();
    };
    const visit = (over = {}) => mockPg('scheduled_services').insert({ id: randomUUID(), customer_id: message.customer_id, scheduled_date: tomorrow,
      service_type: 'Pest Control', status: 'confirmed', window_start: '09:00', window_end: '11:00', ...over }).returning('id');
    const laterText = () => mockPg('sms_log').insert({ ...message, id: randomUUID(), message_body: 'Thanks!', created_at: new Date(message.created_at.getTime() + 60000) });
    const tick = () => refreshSmsCommitments({ conn: mockPg, now: new Date(message.created_at.getTime() + 3 * 3600000), verify: jest.fn(async () => { throw new Error('no model for a calendar promise'); }) });
    const state = async () => (await mockPg('call_commitments').first()).status;
    beforeEach(async () => { tomorrow = etDateString(addETDays(new Date(), 1)); });

    test('take them off the schedule: open while the visit stands, whatever we text; done once it is off', async () => {
      [{ id: visitId }] = await visit();
      const row = await promise('pull you off the schedule for tomorrow', { due_date: tomorrow });
      expect(row.sms_context.calendar).toMatchObject({ type: 'remove', day: tomorrow });
      await laterText();
      await tick();
      expect(await state()).toBe('open');
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      await mockPg('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' });
      await tick();
      expect(await state()).toBe('fulfilled');
    });

    test('after 3 PM: a morning visit is not it', async () => {
      [{ id: visitId }] = await visit();
      await promise('be there tomorrow after 3 PM');
      await tick();
      expect(await state()).toBe('open');
      await mockPg('scheduled_services').where({ id: visitId }).update({ window_start: '15:00', window_end: '17:00' });
      await tick();
      expect(await state()).toBe('fulfilled');
    });

    test('a visit done before the text is not the return visit it promises', async () => {
      tomorrow = etDateString(new Date());
      await visit({ status: 'completed', completed_at: new Date(message.created_at.getTime() - 60000) });
      expect((await promise('come back out today')).sms_context.calendar).toMatchObject({ type: 'visit' });
      await tick();
      expect(await state()).toBe('open');
    });

    test('a visit that ran anyway is not a cancellation', async () => {
      await visit({ status: 'completed', completed_at: new Date(message.created_at.getTime() + 3600000) });
      await promise('pull you off the schedule for tomorrow', { due_date: tomorrow });
      await tick();
      expect(await state()).toBe('open');
    });

    test('move it to a day: only a move to that day keeps it', async () => {
      const [y, m, d] = etDateString(addETDays(new Date(), 5)).split('-').map(Number);
      [{ id: visitId }] = await visit({ created_at: new Date(message.created_at.getTime() - 86400000) });
      const row = await promise(`move your visit to ${m}/${d}/${y}`);
      expect(row.sms_context.calendar.day).toBe(etDateString(addETDays(new Date(), 5)));
      const move = async (days) => {
        const to = etDateString(addETDays(new Date(), days));
        await mockPg('reschedule_log').insert({ scheduled_service_id: visitId, customer_id: message.customer_id, original_date: tomorrow, new_date: to, initiated_by: 'admin', created_at: new Date(message.created_at.getTime() + days * 1000) });
        await mockPg('scheduled_services').where({ id: visitId }).update({ scheduled_date: to });
      };
      await move(3);
      await tick();
      expect(await state()).toBe('open');
      await move(5);
      await tick();
      expect(await state()).toBe('fulfilled');
    });

    test('an unrelated new visit on the promised day is no move; the old one booked anew is', async () => {
      const day = etDateString(addETDays(new Date(), 5));
      const [y, m, d] = day.split('-').map(Number);
      [{ id: visitId }] = await visit({ created_at: new Date(message.created_at.getTime() - 86400000) });
      await promise(`move your visit to ${m}/${d}/${y}`);
      await visit({ scheduled_date: day, service_type: 'Lawn Care', created_at: new Date(message.created_at.getTime() + 60000) });
      await tick();
      expect(await state()).toBe('open');
      await mockPg('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' });
      await tick();
      expect(await state()).toBe('open'); // the lawn visit there is still not it
      await visit({ scheduled_date: day, created_at: new Date(message.created_at.getTime() + 60000) });
      await tick();
      expect(await state()).toBe('fulfilled');
    });

    test('cancel the lawn visit, no day said: the next lawn visit, not the pest visit before it', async () => {
      await visit();
      const day = etDateString(addETDays(new Date(), 9));
      await visit({ scheduled_date: day, service_type: 'Lawn Care' });
      expect((await promise('cancel your lawn visit')).sms_context.calendar).toMatchObject({ type: 'remove', day });
    });

    test('move the visit of one day: another visit moved to the promised day is not it', async () => {
      const at = (days) => etDateString(addETDays(new Date(), days));
      const word = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${m}/${d}/${y}`; };
      const before = { created_at: new Date(message.created_at.getTime() - 86400000) };
      await visit(before);
      const [{ id: other }] = await visit({ ...before, scheduled_date: at(3) });
      const [was, next] = [word(tomorrow), word(at(5))];
      await promise('move your visit', { quote: `The ${was} visit we will move to ${next}` });
      await mockPg('reschedule_log').insert({ scheduled_service_id: other, customer_id: message.customer_id, original_date: at(3), new_date: at(5), initiated_by: 'admin', created_at: new Date(message.created_at.getTime() + 60000) });
      await mockPg('scheduled_services').where({ id: other }).update({ scheduled_date: at(5) });
      await tick();
      expect(await state()).toBe('open');
    });

    test.each([['lawn', 'Pest Control', 'Lawn Care'], ['rats', 'Lawn Care', 'Rodent Trapping Service'], ['ants', 'Lawn Care', 'Pest Control']])('a visit promised for the %s: a %s visit that day is not it', async (what, other, right) => {
      await visit({ service_type: other });
      await promise(`come out for the ${what} tomorrow`, { due_date: tomorrow });
      await tick();
      expect(await state()).toBe('open');
      await visit({ service_type: right });
      await tick();
      expect(await state()).toBe('fulfilled');
    });

    test('booked before the text was read: an unrelated new visit is still no move', async () => {
      const day = etDateString(addETDays(new Date(), 5));
      const [y, m, d] = day.split('-').map(Number);
      await visit({ created_at: new Date(message.created_at.getTime() - 86400000) });
      await visit({ scheduled_date: day, service_type: 'Lawn Care', created_at: new Date(message.created_at.getTime() + 1000) });
      await promise(`move your visit to ${m}/${d}/${y}`);
      await tick();
      expect(await state()).toBe('open');
    });

    test('moved before the text was read: where it stood is not known, so nothing is stamped', async () => {
      const [y, m, d] = etDateString(addETDays(new Date(), 5)).split('-').map(Number);
      await visit({ created_at: new Date(message.created_at.getTime() - 86400000), scheduled_date: etDateString(addETDays(new Date(), 3)) });
      const [y2, m2, d2] = tomorrow.split('-').map(Number);
      expect((await promise(`move your ${m2}/${d2}/${y2} visit to ${m}/${d}/${y}`)).sms_context.calendar).toBeUndefined();
    });

    test('a no-show is not the visit we promised; a long job is not a late arrival', async () => {
      [{ id: visitId }] = await visit({ window_start: '09:00', window_end: '13:00', status: 'no_show' });
      await promise('be there tomorrow at 9 a.m.');
      await tick();
      expect(await state()).toBe('open');
      await mockPg('scheduled_services').where({ id: visitId }).update({ status: 'confirmed', window_start: '06:30' });
      await tick();
      expect(await state()).toBe('open'); // arrival 6:30 to 8:30, whatever the job's end
      await mockPg('scheduled_services').where({ id: visitId }).update({ window_start: '08:00' });
      await tick();
      expect(await state()).toBe('fulfilled');
    });

    test('two services named: one of them off does not settle it, so nothing is stamped', async () => {
      await visit();
      await visit({ service_type: 'Lawn Care' });
      expect((await promise('cancel your lawn and pest visits tomorrow', { due_date: tomorrow })).sms_context.calendar).toBeUndefined();
    });

    test.each([['before', -60000, false], ['after', 60000, true]])('a visit that ran %s our text (%i ms): stamped to take off %s', async (_when, ms, stamped) => {
      await visit({ status: 'completed', completed_at: new Date(message.created_at.getTime() + ms) });
      expect(Boolean((await promise('cancel your visit tomorrow', { due_date: tomorrow })).sms_context.calendar)).toBe(stamped);
    });

    test('our own words give the day; the service the reader named stays', async () => {
      const row = await promise('come out for the lawn at 3 PM', { quote: 'We will come out tomorrow' });
      expect(row.sms_context.calendar).toMatchObject({ type: 'visit', day: tomorrow, clock: '15:00', service: 'lawn' });
    });

    test('put on hold is off the schedule (owner 2026-12-28)', async () => {
      const gate = process.env.GATE_VISIT_HOLD;
      process.env.GATE_VISIT_HOLD = 'true';
      [{ id: visitId }] = await visit({ created_at: new Date(message.created_at.getTime() - 86400000) });
      await promise('pull you off the schedule for tomorrow', { due_date: tomorrow });
      await tick();
      expect(await state()).toBe('open');
      await mockPg('scheduled_services').where({ id: visitId }).update({ held_at: new Date() });
      await tick();
      expect(await state()).toBe('fulfilled');
      if (gate === undefined) delete process.env.GATE_VISIT_HOLD; else process.env.GATE_VISIT_HOLD = gate;
    });

    test('nothing booked that day: an empty day proves no cancellation', async () => {
      expect((await promise('pull you off the schedule for tomorrow', { due_date: tomorrow })).sms_context.calendar).toBeUndefined();
    });

    test('reschedule for a day: a new visit there while the old one stands is no move', async () => {
      const day = etDateString(addETDays(new Date(), 5));
      const [y, m, d] = day.split('-').map(Number);
      await visit({ created_at: new Date(message.created_at.getTime() - 86400000) });
      await promise(`reschedule your visit for ${m}/${d}/${y}`);
      await visit({ scheduled_date: day, created_at: new Date(message.created_at.getTime() + 60000) });
      await tick();
      expect(await state()).toBe('open');
    });

    test('taken off and booked again the same day is not off', async () => {
      [{ id: visitId }] = await visit({ created_at: new Date(message.created_at.getTime() - 86400000) });
      await promise('pull you off the schedule for tomorrow', { due_date: tomorrow });
      await mockPg('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' });
      await visit({ created_at: new Date(message.created_at.getTime() + 60000) });
      await tick();
      expect(await state()).toBe('open');
    });

    test('cancel the lawn visit: the pest visit that day stays and does not keep it open', async () => {
      const [lawn] = await visit({ service_type: 'Lawn Care' });
      await visit();
      await promise('cancel your lawn visit tomorrow', { due_date: tomorrow });
      await tick();
      expect(await state()).toBe('open');
      await mockPg('scheduled_services').where({ id: lawn.id }).update({ status: 'cancelled' });
      await tick();
      expect(await state()).toBe('fulfilled');
    });

    test('no day said, and a visit came off since the text: the next one is not the one meant', async () => {
      await visit({ status: 'cancelled', updated_at: new Date(message.created_at.getTime() + 1000) });
      await visit({ scheduled_date: etDateString(addETDays(new Date(), 30)) });
      expect((await promise('take you off the schedule')).sms_context.calendar).toBeUndefined();
    });

    test.each([['be there tomorrow at 9 a.m.', false], ['pull you off the schedule for tomorrow', true]])('several homes: %s, stamped %s', async (words, stamped) => {
      await mockPg('customer_properties').insert({ id: randomUUID(), customer_id: message.customer_id, address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236', active: true });
      await visit();
      expect(Boolean((await promise(words, { due_date: tomorrow })).sms_context.calendar)).toBe(stamped);
    });

    test('no day said: the visit they have next is the one to remove', async () => {
      await visit();
      expect((await promise('take you off the schedule')).sms_context.calendar).toMatchObject({ type: 'remove', day: tomorrow });
    });

    test('we will be there at 9: a visit whose window misses 9 is not it; one that holds 9 is', async () => {
      [{ id: visitId }] = await visit({ window_start: '13:00', window_end: '15:00' });
      await promise('be there tomorrow at 9 a.m.');
      await laterText();
      await tick();
      expect(await state()).toBe('open');
      await mockPg('scheduled_services').where({ id: visitId }).update({ window_start: null, window_end: null });
      await tick();
      expect(await state()).toBe('open');
      await mockPg('scheduled_services').where({ id: visitId }).update({ window_start: '09:00', window_end: '11:00' });
      await tick();
      expect(await state()).toBe('fulfilled');
    });
  });

  test('a request closes once the customer writes they did it; a second open ask keeps both', async () => {
    const ask = async (kind = 'other') => recordMessageOperations(mockPg, message, { dropped: 0, facts: [], obligations: [
      { party: 'waves', kind: 'other', basis: 'request', description: 'resend the link', quote: 'resend your link', property_id: null, due_text: null, due_at: null },
      ...(kind === 'two' ? [{ party: 'waves', kind: 'callback', basis: 'request', description: 'call back', quote: 'call me', property_id: null, due_text: null, due_at: null }] : [])] }, context);
    const verify = jest.fn(async () => ({ verdict: 'open' }));
    const now = new Date(message.created_at.getTime() + 10 * 60000);
    await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_body: 'I was able to copy and paste. DONE!', created_at: new Date(message.created_at.getTime() + 60000) });
    await ask('two');
    const link = () => mockPg('call_commitments').where({ kind: 'other' }).first();
    await refreshSmsCommitments({ conn: mockPg, now, verify, verifyThread: verify });
    expect((await link()).status).toBe('open');
    await mockPg('call_commitments').where({ kind: 'callback' }).delete();
    const [after] = await mockPg('sms_log').insert({ ...message, id: randomUUID(), message_body: 'Actually it still fails', created_at: new Date(message.created_at.getTime() + 120000) }).returning('id');
    await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 30000), verify, verifyThread: verify });
    expect((await link()).status).toBe('open');
    await mockPg('sms_log').where({ id: after.id }).delete();
    await refreshSmsCommitments({ conn: mockPg, now: new Date(now.getTime() + 60000), verify, verifyThread: verify });
    expect((await link()).status).toBe('fulfilled');
  });

});
