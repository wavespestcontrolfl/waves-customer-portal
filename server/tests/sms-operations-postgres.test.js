/** Transaction proof against an explicitly selected synthetic QA database. */
jest.mock('../models/db', () => {
  const conn = (...args) => mockPg(...args);
  conn.transaction = (...args) => mockPg.transaction(...args);
  conn.raw = (...args) => mockPg.raw(...args);
  // Writers that run outside a transaction (the extraction phase's receipts) use db.fn.now().
  Object.defineProperty(conn, 'fn', { get: () => mockPg.fn });
  return conn;
});
jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn((name, work) => work()) }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(),
  // The real Done and its version fence, for the review bell's buttons (sms-text-note-buttons.js).
  markAdminDone: (...args) => jest.requireActual('../services/notification-service').markAdminDone(...args),
  // The real done writer: a system close is done, not just read (read is not done).
  _private: {
    doneColumns: (...args) => jest.requireActual('../services/notification-service')._private.doneColumns(...args),
    openToCloser: (...args) => jest.requireActual('../services/notification-service')._private.openToCloser(...args),
    get NOTIFICATION_VERSION_SQL() { return jest.requireActual('../services/notification-service')._private.NOTIFICATION_VERSION_SQL; },
  },
}));

const knex = require('knex');
const { randomUUID } = require('node:crypto');
const { recordMessageOperations, loadMessageContext, runSmsOperationalActions, replaySmsProfile } = require('../services/sms-operational-actions');
const numbers = require('../config/twilio-numbers');
const NotificationService = require('../services/notification-service');
const migration = require('../models/migrations/20260906000001_sms_operational_actions');
const irrigationRevisionMigration = require('../models/migrations/20260907000020_property_irrigation_revision');
const replayMigration = require('../models/migrations/20260907000021_sms_replay_contact_preference');
const { listOpenCommitments } = require('../services/call-commitments');
const { withoutIds } = require('./helpers/without-ids');
const connection = process.env.SMS_OPERATIONS_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `sms_operations_${randomUUID().replaceAll('-', '')}`;
const TABLES = ['customers', 'customer_properties', 'property_preferences', 'sms_log', 'call_log',
  'call_commitments', 'data_hygiene_source_extractions', 'data_hygiene_proposals', 'data_hygiene_sensitive_vault',
  'conversations', 'messages', 'notifications', 'audit_log',
  'emails', 'email_messages', 'estimates', 'invoices', 'payments', 'scheduled_services', 'job_status_history', 'system_settings', 'messaging_audit_log'];
let mockPg;
let admin;
let message;
let result;
let context;
async function replayPreviewHash(extract = async () => result) {
  return (await replaySmsProfile({ conn: mockPg, smsLogId: message.id, extract })).preview_hash;
}
jest.setTimeout(60000);

postgres('SMS operations on PostgreSQL', () => {
  beforeAll(async () => {
    if (!/^\/(waves_test|waves_qa_[a-f0-9]+)$/.test(new URL(connection).pathname)) {
      throw new Error('Use an explicitly selected synthetic Waves QA database');
    }
    process.env.DATA_HYGIENE_VAULT_KEY = 'sms-operations-synthetic-key';
    admin = knex({ client: 'pg', connection });
    await admin.schema.createSchema(schema);
    mockPg = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 5 } });
    // pgcrypto lives in public. Expose the two vault functions inside the private
    // schema so the search path stays isolated (an uncloned table is still an error).
    await admin.raw('CREATE FUNCTION ??.pgp_sym_encrypt(text, text) RETURNS bytea LANGUAGE sql AS $$ SELECT public.pgp_sym_encrypt($1, $2) $$', [schema]);
    await admin.raw('CREATE FUNCTION ??.pgp_sym_decrypt(bytea, text) RETURNS text LANGUAGE sql AS $$ SELECT public.pgp_sym_decrypt($1, $2) $$', [schema]);
    // Clone the MIGRATED schema, never application records. This catches real
    // column/type/CHECK drift; no simplified hand-written table definitions.
    for (const table of TABLES) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    // LIKE does not copy triggers. Exercise the real migration inside the
    // private schema so every profile writer uses its production counter.
    await irrigationRevisionMigration.up(mockPg);
    await mockPg.transaction((trx) => replayMigration.up(trx));
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    NotificationService.notifyAdmin.mockResolvedValue({ id: randomUUID() });
    for (const table of TABLES) await mockPg(table).delete();
    process.env.GATE_SMS_OPERATIONAL_ACTIONS = 'true';
    delete process.env.GATE_SMS_COMMITMENT_FOLLOWUP;
    const customerId = randomUUID();
    const propertyId = randomUUID();
    await mockPg('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Fixture',
      phone: '+12025550101', address_line1: '100 Example Lane', city: 'Sarasota', zip: '34236' });
    await mockPg('customer_properties').insert({ id: propertyId, customer_id: customerId, is_primary: true,
      address_line1: '100 Example Lane', city: 'Sarasota', zip: '34236', active: true });
    message = { id: randomUUID(), customer_id: customerId, direction: 'inbound',
      twilio_sid: `SM${randomUUID().replaceAll('-', '')}`,
      message_body: 'The controller is beside the garage. Please send the estimate.',
      from_phone: '+12025550101', to_phone: numbers.locations.parrish.number, created_at: new Date(), status: 'received' };
    process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE = new Date(message.created_at.getTime() - 1000).toISOString();
    await mockPg('sms_log').insert(message);
    result = { dropped: 0, facts: [{ field: 'irrigation_controller_location', value: 'The controller is beside the garage',
      quote: 'The controller is beside the garage', duration: 'durable', property_id: propertyId }],
    };
    context = await loadMessageContext(mockPg, message);
  });
  afterAll(async () => {
    delete process.env.GATE_SMS_OPERATIONAL_ACTIONS;
    delete process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE;
    delete process.env.DATA_HYGIENE_VAULT_KEY;
    if (mockPg) await mockPg.destroy();
    if (admin) { await admin.schema.dropSchemaIfExists(schema, true); await admin.destroy(); }
  });

  test.each(['provider-first', 'queue-first', 'missing-provider'])(
    'scheduled SMS keeps one source through %s capture order', async (order) => {
      const queue = { ...message, id: randomUUID(), direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104',
        twilio_sid: null, from_phone: message.to_phone, to_phone: message.from_phone,
        message_body: 'I will call with an update.', created_at: new Date(message.created_at.getTime() - 600),
        scheduled_for: new Date(message.created_at.getTime() - 800), status: order === 'provider-first' ? 'sending' : 'sent' };
      const provider = { ...queue, id: randomUUID(), twilio_sid: `SM${randomUUID().replaceAll('-', '')}`,
        scheduled_for: null, status: 'sent', created_at: new Date(message.created_at.getTime() - 500),
        metadata: { scheduled_sms_log_id: queue.id, media_urls: ['https://invalid.example/private'] } };
      await mockPg('sms_log').insert(queue);
      const extract = jest.fn(async () => ({ facts: [], dropped: 0 }));
      const run = () => runSmsOperationalActions({ conn: mockPg, extract });
      if (order === 'provider-first') {
        await mockPg('sms_log').insert(provider);
        await run();
        expect(await mockPg('data_hygiene_source_extractions').whereIn('source_id', [queue.id, provider.id])).toHaveLength(0);
        await mockPg('sms_log').where({ id: queue.id }).update({ status: 'sent' });
      } else if (order === 'queue-first') {
        await run();
        await mockPg('sms_log').insert(provider);
      }
      await run();
      await run();
      // Main's profile-only lane records one outbound no-fields receipt;
      // the commitment child will use this same source selection for work.
      const receipts = await mockPg('data_hygiene_source_extractions').whereIn('source_id', [queue.id, provider.id]);
      expect(receipts).toHaveLength(1);
      expect(receipts[0].source_id).toBe(queue.id);
      const loaded = await loadMessageContext(mockPg, message);
      expect(loaded.history.map((entry) => entry.id)).toEqual(order === 'missing-provider' ? [queue.id] : [queue.id, provider.id]);
      expect(JSON.stringify(loaded)).not.toContain('scheduled_sms_log_id');
      expect(JSON.stringify(loaded)).not.toContain('invalid.example');
    },
  );

  test('conversation history keeps provider evidence when scheduled send endpoints refresh', async () => {
    const queue = { ...message, id: randomUUID(), direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104',
      twilio_sid: null, from_phone: numbers.locations.bradenton.number, to_phone: '+12025550199',
      created_at: new Date(message.created_at.getTime() - 600),
      scheduled_for: new Date(message.created_at.getTime() - 800), status: 'sent' };
    const provider = { ...queue, id: randomUUID(), twilio_sid: `SM${randomUUID().replaceAll('-', '')}`,
      from_phone: message.to_phone, to_phone: message.from_phone, scheduled_for: null,
      created_at: new Date(message.created_at.getTime() - 500), metadata: { scheduled_sms_log_id: queue.id } };
    await mockPg('sms_log').insert([queue, provider]);
    const loaded = await loadMessageContext(mockPg, message);
    expect(loaded.history.map((entry) => entry.id)).toEqual([provider.id]);
    expect(loaded.history[0]).not.toHaveProperty('metadata');
  });

  test('identical separate sends and orphan or mismatched provider links stay distinct', async () => {
    const base = { ...message, direction: 'outbound', message_type: 'manual', admin_user_id: '00000000-0000-4000-8000-000000000104',
      from_phone: message.to_phone, to_phone: message.from_phone, message_body: 'I will call with an update.',
      created_at: new Date(message.created_at.getTime() - 500), status: 'sent' };
    const rows = [
      { metadata: {} }, { metadata: {} },
      { metadata: { scheduled_sms_log_id: randomUUID() } },
      { metadata: { scheduled_sms_log_id: 'malformed-link' } },
      // An inbound row is never the scheduled source of an outbound delivery.
      { metadata: { scheduled_sms_log_id: message.id } },
    ].map((data) => ({ ...base, ...data, id: randomUUID(), twilio_sid: `SM${randomUUID().replaceAll('-', '')}` }));
    await mockPg('sms_log').insert(rows);
    await runSmsOperationalActions({ conn: mockPg, extract: async () => ({ facts: [], dropped: 0 }) });
    expect(await mockPg('data_hygiene_source_extractions').whereIn('source_id', rows.map((row) => row.id))).toHaveLength(rows.length);
    const loaded = await loadMessageContext(mockPg, message);
    expect(new Set(loaded.history.map((entry) => entry.id))).toEqual(new Set(rows.map((row) => row.id)));
  });

  test('concurrent retries commit one free-form proposal and extraction receipt', async () => {
    await Promise.all([
      recordMessageOperations(mockPg, message, result, context),
      recordMessageOperations(mockPg, message, result, context),
    ]);
    expect(await mockPg('call_commitments')).toHaveLength(0);
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    expect(await mockPg('audit_log')).toHaveLength(0);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    const proposals = await mockPg('data_hygiene_proposals');
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ field: 'irrigation_controller_location', status: 'pending', is_sensitive: true,
      source: 'message-extraction', resource_type: 'property_preferences', resource_id: null, scope_id: message.customer_id });
    expect(proposals[0].evidence).toMatchObject({ sms_log_id: message.id, channel: 'sms' });
    expect(JSON.stringify(proposals[0].evidence)).not.toContain('beside the garage');
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0])
      .toMatchObject({ outcome: 'proposed', proposal_id: proposals[0].id });
    // Existing Owed/call readers remain call-scoped. No new portal queue.
    expect(await listOpenCommitments(mockPg)).toEqual([]);
  });

  test('explicit replay previews actual changes without persisting them and keeps new typed facts in review', async () => {
    message.message_body = 'Lockbox code is #0123';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const original = await mockPg('sms_log').first();
    const originalReceipt = await mockPg('data_hygiene_source_extractions').first();
    const extract = jest.fn(async () => ({ dropped: 0, facts: [{ field: 'lockbox_code', value: '#0123',
      quote: message.message_body, duration: 'durable', property_id: context.properties[0].id }] }));
    const args = { conn: mockPg, smsLogId: message.id, extract };
    const preview = await replaySmsProfile(args);
    expect(preview).toEqual({ dry_run: true, sms_log_id: message.id, preview_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      recorded: 0, applied: 0, proposed: 1, preserved: 0, unverified_count: 0, outcomes: [{ field: 'lockbox_code', action: 'create_proposal' }] });
    expect(extract).toHaveBeenCalledTimes(1);
    expect((await mockPg('sms_log').first()).operational_analysis).toEqual(original.operational_analysis);
    expect(await mockPg('audit_log')).toHaveLength(0);
    expect(await mockPg('data_hygiene_sensitive_vault')).toHaveLength(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);

    expect(await replaySmsProfile({ ...args, execute: true, previewHash: preview.preview_hash })).toEqual({ recorded: 0, applied: 0, proposed: 1, preserved: 0 });
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({ field: 'lockbox_code', status: 'pending' });
    const { replay, ...analysis } = (await mockPg('sms_log').first()).operational_analysis;
    expect(analysis).toEqual(original.operational_analysis);
    expect(replay.facts[0]).toMatchObject({ field: 'lockbox_code', outcome: 'proposed' });
    expect(await mockPg('data_hygiene_source_extractions').where({ id: originalReceipt.id }).first()).toEqual(originalReceipt);
    const audit = await mockPg('audit_log').where({ action: 'sms.profile.replayed' }).first();
    expect(audit).toMatchObject({ resource_id: message.id, actor_type: 'system' });
    expect(JSON.stringify(audit.metadata)).not.toContain('#0123');
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: preview.preview_hash })).toEqual({ skipped: 'replay_receipt_terminal', receipt_status: 'ok' });
    expect(extract).toHaveBeenCalledTimes(2);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    // A corrected body is a different explicitly requested replay. An
    // identical proposed value must still leave the existing review intact.
    message.message_body += '.';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: await replayPreviewHash(extract) })).toEqual({ recorded: 0, applied: 0, proposed: 1, preserved: 0 });
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect((await mockPg('data_hygiene_proposals').first()).status).toBe('pending');
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(3);
  });

  test('execution requires a preview and rolls back a different model result before persisting anything', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const extract = jest.fn(async () => result);
    const args = { conn: mockPg, smsLogId: message.id, execute: true, extract };
    expect(await replaySmsProfile(args)).toEqual({ skipped: 'preview_required' });
    expect(await replaySmsProfile({ ...args, previewHash: 'malformed' })).toEqual({ skipped: 'preview_required' });
    expect(extract).not.toHaveBeenCalled();
    const previewHash = await replayPreviewHash();
    const original = await mockPg('sms_log').first();
    const changed = { ...result, facts: [{ ...result.facts[0], value: 'A different proposed value' }] };
    expect(await replaySmsProfile({ ...args, previewHash, extract: async () => changed }))
      .toEqual({ skipped: 'preview_changed' });
    expect(await mockPg('sms_log').first()).toEqual(original);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);
    expect(await mockPg('data_hygiene_sensitive_vault')).toHaveLength(0);
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    expect(await mockPg('audit_log')).toHaveLength(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(await replaySmsProfile({ ...args, previewHash })).toMatchObject({ proposed: 1 });
  });

  test('replay previews exception bells transactionally and rejects changed notification dedupe', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const notifier = jest.requireActual('../services/notification-service');
    NotificationService.notifyAdmin.mockImplementation((...args) => notifier.notifyAdmin(...args));
    // A dropped model proposal alone never bells (owner ruling 2026-09-24); a
    // real exception (here: two conflicting facts for the same field —
    // R4 deliberately excludes only temporary_instruction, not this) still does.
    const exceptionFacts = [
      { field: 'irrigation_controller_location', value: 'The controller is beside the garage',
        quote: 'The controller is beside the garage', duration: 'durable', property_id: context.properties[0].id },
      { field: 'irrigation_controller_location', value: 'The controller is by the fence',
        quote: 'The controller is by the fence', duration: 'durable', property_id: context.properties[0].id },
    ];
    const args = { conn: mockPg, smsLogId: message.id, extract: async () => ({ facts: exceptionFacts, dropped: 1 }) };
    const preview = await replaySmsProfile(args);
    expect(preview).toMatchObject({ dry_run: true, notification: { action: 'create_notification' } });
    expect(await mockPg('notifications')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis).not.toHaveProperty('replay');
    const [existing] = await mockPg('notifications').insert({ recipient_type: 'admin', category: 'alert',
      title: 'Synthetic exception', metadata: JSON.stringify({ dedupeKey: `sms-property-instructions:${message.id}` }) }).returning('*');
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: preview.preview_hash })).toEqual({ skipped: 'preview_changed' });
    const refreshed = await replaySmsProfile(args);
    expect(refreshed.notification).toEqual({ action: 'preserve_notification', notification_id: existing.id });
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: refreshed.preview_hash })).toMatchObject({ applied: 0, proposed: 0 });
    expect(await mockPg('notifications')).toHaveLength(1);
    expect((await mockPg('sms_log').first()).operational_analysis.replay.notification).toEqual(refreshed.notification);
  });

  test('executing an exception preview creates exactly its one previewed bell', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const notifier = jest.requireActual('../services/notification-service');
    NotificationService.notifyAdmin.mockImplementation((...args) => notifier.notifyAdmin(...args));
    const exceptionFacts = [
      { field: 'irrigation_controller_location', value: 'The controller is beside the garage',
        quote: 'The controller is beside the garage', duration: 'durable', property_id: context.properties[0].id },
      { field: 'irrigation_controller_location', value: 'The controller is by the fence',
        quote: 'The controller is by the fence', duration: 'durable', property_id: context.properties[0].id },
    ];
    const args = { conn: mockPg, smsLogId: message.id, extract: async () => ({ facts: exceptionFacts, dropped: 1 }) };
    const preview = await replaySmsProfile(args);
    expect(await mockPg('notifications')).toHaveLength(0);
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: preview.preview_hash })).toMatchObject({ applied: 0, proposed: 0 });
    expect(await mockPg('notifications')).toHaveLength(1);
    expect((await mockPg('sms_log').first()).operational_analysis.replay.notification).toEqual(preview.notification);
  });

  test('owner ruling 2026-09-24: dropped model proposals alone never ring the review bell; a real exception still does', async () => {
    const droppedOnly = { facts: [], dropped: 2 };
    const outcome = await recordMessageOperations(mockPg, message, droppedOnly, context);
    expect(outcome).toMatchObject({ recorded: 0, applied: 0, proposed: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(await mockPg('notifications')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis).toMatchObject({ facts: [], dropped: 2 });

    const nextMessage = { ...message, id: randomUUID(), twilio_sid: `SM${randomUUID().replaceAll('-', '')}`,
      message_body: 'We do not have any pets.', created_at: new Date(message.created_at.getTime() + 1000) };
    await mockPg('sms_log').insert(nextMessage);
    const withException = { dropped: 2, facts: [{ field: 'pet_details', quote: nextMessage.message_body,
      value: nextMessage.message_body, property_id: context.properties[0].id, duration: 'durable' }] };
    await recordMessageOperations(mockPg, nextMessage, withException, context);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin.mock.calls[0]).toMatchObject([
      'alert', "Comms — check Synthetic Fixture's text note", expect.any(String),
      { metadata: expect.objectContaining({ unverified_count: 2 }) },
    ]);
  });

  test('owner ruling 2026-09-24: a dropped-only replay preview carries no notification disposition', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const args = { conn: mockPg, smsLogId: message.id, extract: async () => ({ facts: [], dropped: 3 }) };
    const preview = await replaySmsProfile(args);
    expect(preview).toMatchObject({ dry_run: true, unverified_count: 3 });
    expect(preview).not.toHaveProperty('notification');
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: preview.preview_hash }))
      .toEqual({ recorded: 0, applied: 0, proposed: 0, preserved: 0 });
    expect(await mockPg('notifications')).toHaveLength(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('replay holds preserved proposal dispositions against concurrent staff rejection through commit', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    const proposal = await mockPg('data_hygiene_proposals').first();
    const previewHash = await replayPreviewHash();
    await mockPg.transaction(async (trx) => {
      await recordMessageOperations(trx, message, result, { ...context, replay: true, previewHash });
      // The replay savepoint completed, but the owning transaction has not.
      await expect(mockPg.transaction(async (reject) => {
        await reject.raw("SET LOCAL lock_timeout = '100ms'");
        return reject('data_hygiene_proposals').where({ id: proposal.id, status: 'pending' }).update({ status: 'rejected' });
      })).rejects.toThrow('lock timeout');
      expect((await trx('data_hygiene_proposals').where({ id: proposal.id }).first()).status).toBe('pending');
    });
    expect(await mockPg('data_hygiene_proposals').where({ id: proposal.id, status: 'pending' }).update({ status: 'rejected' })).toBe(1);
  });

  test('provider object key order does not change an otherwise identical replay preview', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const previewHash = await replayPreviewHash();
    const reordered = { ...result, facts: result.facts.map((fact) => Object.fromEntries(Object.entries(fact).reverse())) };
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash, extract: async () => reordered }))
      .toMatchObject({ proposed: 1 });
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
  });

  test('a pending sibling added after preview cannot be retired without a new preview', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const args = { conn: mockPg, smsLogId: message.id, extract: async () => result };
    const before = await replaySmsProfile(args);
    const [sibling] = await mockPg('data_hygiene_proposals').insert({
      rule_id: 'extract.irrigation_controller_location', rule_version: '1',
      resource_type: 'property_preferences', scope_type: 'customer', scope_id: message.customer_id,
      field: 'irrigation_controller_location', source: 'message-extraction', confidence: 0.9, tier: 'medium',
      status: 'pending', idempotency_key: randomUUID(),
      evidence: JSON.stringify({ source_at: new Date(message.created_at.getTime() - 1000).toISOString() }),
    }).returning('id');
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: before.preview_hash }))
      .toEqual({ skipped: 'preview_changed' });
    expect(await mockPg('data_hygiene_proposals').where({ id: sibling.id }).first()).toMatchObject({ status: 'pending' });
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    const refreshed = await replaySmsProfile(args);
    expect(refreshed.outcomes[0]).toMatchObject({ retired_proposal_ids: [sibling.id] });
    expect(await replaySmsProfile({ ...args, execute: true, previewHash: refreshed.preview_hash })).toMatchObject({ proposed: 1 });
    expect(await mockPg('data_hygiene_proposals').where({ id: sibling.id }).first()).toMatchObject({ status: 'stale' });
  });

  test('a changed staff disposition invalidates execution even when extracted facts stay identical', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    const previewHash = await replayPreviewHash();
    const proposal = await mockPg('data_hygiene_proposals').first();
    await mockPg('data_hygiene_proposals').where({ id: proposal.id }).update({ status: 'rejected' });
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash, extract: async () => result }))
      .toEqual({ skipped: 'preview_changed' });
    expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({ id: proposal.id, status: 'rejected' });
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    expect((await mockPg('sms_log').first()).operational_analysis).not.toHaveProperty('replay');
  });

  test('replay does not refill an automatically applied field that was subsequently cleared', async () => {
    message.message_body = 'Lockbox code is #0123';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    const extracted = { dropped: 0, facts: [{ field: 'lockbox_code', value: '#0123', quote: message.message_body,
      duration: 'durable', property_id: context.properties[0].id }] };
    await recordMessageOperations(mockPg, message, extracted, context);
    await mockPg('property_preferences').where({ customer_id: message.customer_id }).update({ lockbox_code: null });
    const extract = jest.fn(async () => extracted);
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, extract })).toMatchObject({ preserved: 1, outcomes: [{ field: 'lockbox_code', action: 'previously_applied' }] });
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(extract), extract }))
      .toEqual({ recorded: 0, applied: 0, proposed: 0, preserved: 1 });
    expect((await mockPg('property_preferences').first()).lockbox_code).toBeNull();
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);
    expect(await mockPg('audit_log').where({ action: 'sms.property_preference.updated' })).toHaveLength(1);
  });

  test.each(['pending', 'rejected'])('dry-run previews preservation of an identical %s proposal', async (status) => {
    await recordMessageOperations(mockPg, message, result, context);
    const proposal = await mockPg('data_hygiene_proposals').first();
    await mockPg('data_hygiene_proposals').where({ id: proposal.id }).update({ status });
    const before = await mockPg('sms_log').first();
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, extract: async () => result }))
      .toMatchObject({ dry_run: true, outcomes: [{ field: 'irrigation_controller_location',
        action: status === 'pending' ? 'preserve_pending' : 'superseded' }] });
    expect(await mockPg('sms_log').first()).toEqual(before);
    expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({ id: proposal.id, status });
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
  });

  test('R4 owner ruling 2026-09-24: a visit_only/temporary fact never rings the review bell, even in preview', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const notifier = jest.requireActual('../services/notification-service');
    NotificationService.notifyAdmin.mockImplementation((...args) => notifier.notifyAdmin(...args));
    const before = await mockPg('sms_log').first();
    const extract = async () => ({ ...result, facts: [{ ...result.facts[0], duration: 'visit_only' }] });
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, extract }))
      .toMatchObject({ dry_run: true, applied: 0, proposed: 0, outcomes: [
        { field: 'irrigation_controller_location', action: 'temporary_instruction' },
      ] });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(await mockPg('notifications')).toHaveLength(0);
    expect(await mockPg('sms_log').first()).toEqual(before);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);
    expect(await mockPg('audit_log')).toHaveLength(0);
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, extract: async () => { throw new Error('provider unavailable'); } }))
      .toEqual({ dry_run: true, failed: true });
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
  });

  test.each(['pending', 'rejected'])('replaying an identical %s proposal preserves its disposition', async (status) => {
    await recordMessageOperations(mockPg, message, result, context);
    const proposal = await mockPg('data_hygiene_proposals').first();
    await mockPg('data_hygiene_proposals').where({ id: proposal.id }).update({ status });
    const replay = await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(), extract: async () => result });
    expect(replay).toMatchObject({ applied: 0, proposed: status === 'pending' ? 1 : 0 });
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({ id: proposal.id, status });
  });

  test.each(['pending', 'rejected'].flatMap((status) => ['version', 'resource', 'inbox-twin'].map((change) => [status, change])))(
    'an identical %s fact keeps its disposition across a %s change', async (status, change) => {
      await recordMessageOperations(mockPg, message, result, context);
      const proposal = await mockPg('data_hygiene_proposals').first();
      const patch = { status, idempotency_key: randomUUID() };
      if (change === 'version') patch.rule_version = 'older-extractor';
      if (change === 'resource') await mockPg('property_preferences').insert({ customer_id: message.customer_id });
      if (change === 'inbox-twin') {
        const [conversation] = await mockPg('conversations').insert({ customer_id: message.customer_id, channel: 'sms' }).returning('id');
        const [inbox] = await mockPg('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound',
          author_type: 'customer', body: message.message_body, twilio_sid: message.twilio_sid }).returning('id');
        patch.evidence = JSON.stringify({ message_id: inbox.id, after_hash: proposal.evidence.after_hash });
      }
      await mockPg('data_hygiene_proposals').where({ id: proposal.id }).update(patch);
      expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(), extract: async () => result }))
        .toMatchObject({ applied: 0, proposed: status === 'pending' ? 1 : 0 });
      expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
      expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({ id: proposal.id, status });
    },
  );

  test('replayed contact preference is approved and reverted through the existing audited route', async () => {
    message.message_body = 'I prefer call';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const extract = async () => ({ facts: [{ field: 'contact_preference', value: 'call', quote: message.message_body,
      duration: 'durable', property_id: context.properties[0].id }], dropped: 0 });
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(extract), extract }))
      .toMatchObject({ applied: 0, proposed: 1 });
    const proposal = await mockPg('data_hygiene_proposals').first();
    expect(proposal).toMatchObject({ field: 'contact_preference', resource_id: null, status: 'pending' });
    expect(await mockPg('property_preferences')).toHaveLength(0);
    // Real route handlers, vault and transaction; authentication is unchanged.
    const router = require('../routes/admin-data-hygiene');
    const act = async (action) => {
      const handler = router.stack.find((layer) => layer.route?.path === `/proposals/:id/${action}`).route.stack.at(-1).handle;
      const req = { params: { id: proposal.id }, technicianId: randomUUID() };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await handler(req, res, (error) => { throw error; });
      expect(res.status).not.toHaveBeenCalled();
    };
    await act('approve');
    expect(await mockPg('property_preferences').first()).toMatchObject({ contact_preference: 'call' });
    expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({ status: 'approved' });
    await act('revert');
    expect(await mockPg('property_preferences').first()).toMatchObject({ contact_preference: null });
    expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({ status: 'reverted' });
    expect(await mockPg('audit_log').whereIn('action', ['data_hygiene.proposal.apply', 'data_hygiene.proposal.revert'])).toHaveLength(2);
  });

  test('contact-preference migration rollback refuses to erase pending review work', async () => {
    message.message_body = 'I prefer call';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const extract = async () => ({ facts: [{ field: 'contact_preference', value: 'call', quote: message.message_body,
      duration: 'durable', property_id: context.properties[0].id }], dropped: 0 });
    await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true,
      previewHash: await replayPreviewHash(extract), extract });
    await expect(mockPg.transaction((trx) => replayMigration.down(trx))).rejects.toThrow('check constraint');
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    await mockPg('data_hygiene_sensitive_vault').delete();
    await mockPg('data_hygiene_proposals').delete();
    await mockPg.transaction((trx) => replayMigration.down(trx));
    await mockPg.transaction((trx) => replayMigration.up(trx));
  });

  test.each(['approved', 'reverted'])('an %s inbox-twin proposal prevents replay from re-offering the field', async (status) => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const [conversation] = await mockPg('conversations').insert({ customer_id: message.customer_id, channel: 'sms' }).returning('id');
    const [inbox] = await mockPg('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound',
      author_type: 'customer', body: message.message_body, twilio_sid: message.twilio_sid }).returning('id');
    await mockPg('data_hygiene_proposals').insert({ rule_id: 'extract.irrigation_controller_location', rule_version: '1',
      resource_type: 'property_preferences', scope_type: 'customer', scope_id: message.customer_id,
      field: 'irrigation_controller_location', source: 'message-extraction', confidence: 0.9, tier: 'medium',
      status, idempotency_key: randomUUID(), evidence: JSON.stringify({ message_id: inbox.id }) });
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(), extract: async () => result }))
      .toMatchObject({ applied: 0, proposed: 0, preserved: 1 });
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect(await mockPg('property_preferences')).toHaveLength(0);
  });

  test('a failed critical replay audit rolls back proposals and leaves the original marker and receipt intact', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const original = (await mockPg('sms_log').first()).operational_analysis;
    const receipt = await mockPg('data_hygiene_source_extractions').first();
    const approvedHash = await replayPreviewHash();
    await mockPg.raw("ALTER TABLE audit_log ADD CONSTRAINT synthetic_replay_failure CHECK (action <> 'sms.profile.replayed')");
    try {
      expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: approvedHash, extract: async () => result }))
        .toEqual({ failed: true });
    } finally {
      await mockPg.raw('ALTER TABLE audit_log DROP CONSTRAINT synthetic_replay_failure');
    }
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis).toEqual(original);
    expect(await mockPg('data_hygiene_source_extractions').where({ id: receipt.id }).first()).toEqual(receipt);
    expect(await mockPg('data_hygiene_source_extractions').whereNot({ id: receipt.id }).first())
      .toMatchObject({ status: 'failed', attempt_count: 1 });
  });

  test('a replay completed while another waits for its lease skips the later provider call', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const approvedHash = await replayPreviewHash();
    const { runExclusive } = require('../utils/cron-lock');
    runExclusive.mockImplementationOnce(async (_name, work) => {
      await recordMessageOperations(mockPg, message, result, { ...context, replay: true, previewHash: approvedHash });
      return work();
    });
    const extract = jest.fn().mockRejectedValue(new Error('provider unavailable'));
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: approvedHash, extract }))
      .toEqual({ skipped: 'replay_receipt_terminal', receipt_status: 'ok' });
    expect(extract).not.toHaveBeenCalled();
    const receipt = await mockPg('data_hygiene_source_extractions').where('extractor_version', 'like', '%:replay').first();
    expect(receipt).toMatchObject({ status: 'ok', attempt_count: 1 });
  });

  test('a delayed replay failure cannot downgrade a committed receipt or erase its proposals', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const approvedHash = await replayPreviewHash();
    const extract = async () => {
      await recordMessageOperations(mockPg, message, result, { ...context, replay: true, previewHash: approvedHash });
      throw new Error('delayed provider failure');
    };
    expect(await replaySmsProfile({ conn: mockPg, smsLogId: message.id, execute: true, previewHash: approvedHash, extract }))
      .toEqual({ skipped: 'replay_receipt_terminal', receipt_status: 'ok' });
    const receipt = await mockPg('data_hygiene_source_extractions').where('extractor_version', 'like', '%:replay').first();
    expect(receipt).toMatchObject({ status: 'ok', attempt_count: 1 });
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect(await mockPg('audit_log').where({ action: 'sms.profile.replayed' })).toHaveLength(1);
  });

  test('a model/body change alone never opts an analyzed message into the intake sweep', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    const original = await mockPg('sms_log').first();
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: 'The controller is now indoors.',
      operational_analysis: { ...original.operational_analysis, version: 'older-profile-version' } });
    const extract = jest.fn();
    await runSmsOperationalActions({ conn: mockPg, extract });
    expect(extract).not.toHaveBeenCalled();
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
  });

  test('replay rechecks source changes and activation changes after extraction', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const args = { conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash() };
    expect(await replaySmsProfile({ ...args, extract: async () => {
      await mockPg('sms_log').where({ id: message.id }).update({ message_body: 'Changed source.' });
      return result;
    } })).toEqual({ skipped: 'source_changed' });
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    expect(await replaySmsProfile({ ...args, extract: async () => {
      process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE = new Date(message.created_at.getTime() + 1000).toISOString();
      return result;
    } })).toEqual({ skipped: 'outside_activation_window' });
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(1);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);
  });

  test('concurrent explicit replays commit one proposal, replay audit and receipt', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const args = { conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(), extract: async () => result };
    const outcomes = await Promise.all([replaySmsProfile(args), replaySmsProfile(args)]);
    expect(outcomes.filter((row) => row.proposed === 1)).toHaveLength(1);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(1);
    expect(await mockPg('audit_log').where({ action: 'sms.profile.replayed' })).toHaveLength(1);
    expect(await mockPg('data_hygiene_source_extractions')).toHaveLength(2);
  });

  test('failed replay attempts stop at the existing receipt retry limit without clearing prior work', async () => {
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    const extract = jest.fn(async () => { throw new Error('synthetic provider failure'); });
    const args = { conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(), extract };
    for (let attempt = 0; attempt < 3; attempt++) expect(await replaySmsProfile(args)).toEqual({ failed: true });
    expect(await replaySmsProfile(args)).toEqual({ skipped: 'replay_receipt_terminal', receipt_status: 'failed_max_retries' });
    expect(extract).toHaveBeenCalledTimes(3);
    expect(await mockPg('data_hygiene_source_extractions').orderBy('extractor_version')).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'ok', attempt_count: 1 }),
      expect.objectContaining({ status: 'failed_max_retries', attempt_count: 3 }),
    ]));
    expect((await mockPg('sms_log').first()).operational_analysis).not.toHaveProperty('replay');
  });

  test('a sweep that fails to the retry limit rings one manual-review bell that carries the bell labels', async () => {
    const extract = jest.fn().mockRejectedValue(new Error('provider unavailable'));
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(await runSmsOperationalActions({ conn: mockPg, extract })).toMatchObject({ processed: 0, failed: 1 });
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(attempt < 3 ? 0 : 1);
    }
    const [category, title, , opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect([category, title]).toEqual(['alert', 'An SMS needs a manual review']);
    expect(opts).toMatchObject({ bell: true, dedupeKey: `sms-operations-failed:${message.id}` });
    // Written directly, not through the trigger registry, so the row carries its own labels. Never the text-note
    // done-when: the text-note close rule must not match the failure bell.
    expect(opts.metadata).toEqual({
      triggerKey: 'sms_operational_exception', customerId: message.customer_id, sms_log_id: message.id,
      area: 'Comms', severity: 'needs-you', who: 'person', doneWhen: 'message_reviewed',
      subject: { type: 'customer', id: message.customer_id },
    });
    // A fourth sweep never retries the terminal receipt and never rings again.
    await runSmsOperationalActions({ conn: mockPg, extract });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('replay gates reject unprocessed, out-of-window and disabled sources before calling a provider', async () => {
    const extract = jest.fn();
    const args = { conn: mockPg, smsLogId: message.id, execute: true, previewHash: await replayPreviewHash(), extract };
    expect(await replaySmsProfile(args)).toEqual({ skipped: 'not_previously_analyzed' });
    await recordMessageOperations(mockPg, message, { facts: [], dropped: 0 }, context);
    process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE = new Date(message.created_at.getTime() + 1000).toISOString();
    expect(await replaySmsProfile(args)).toEqual({ skipped: 'source_unavailable' });
    delete process.env.GATE_SMS_OPERATIONAL_ACTIONS_SINCE;
    expect(await replaySmsProfile(args)).toEqual({ skipped: 'activation_time_required' });
    process.env.GATE_SMS_OPERATIONAL_ACTIONS = 'false';
    expect(await replaySmsProfile(args)).toEqual({ skipped: 'gate_off' });
    expect(extract).not.toHaveBeenCalled();
  });

  test('an irrigation fact is proposed against the existing row and leaves the flag to approval', async () => {
    const [row] = await mockPg('property_preferences').insert({ customer_id: message.customer_id, irrigation_system: false }).returning('*');
    context = await loadMessageContext(mockPg, message);
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('property_preferences').first()).toMatchObject({ irrigation_system: false, irrigation_controller_location: null });
    expect(await mockPg('data_hygiene_proposals').first()).toMatchObject({
      field: 'irrigation_controller_location', resource_id: row.id, status: 'pending',
    });
  });

  test('a free-form fact for a customer without a preferences row becomes a vaulted proposal', async () => {
    const quote = 'Zone two sprays the driveway.';
    message.message_body = quote;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: quote });
    result.facts = [{ field: 'irrigation_issues', quote, value: quote, property_id: context.properties[0].id, duration: 'durable' }];
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    const [proposal] = await mockPg('data_hygiene_proposals');
    expect(proposal).toMatchObject({ field: 'irrigation_issues', resource_id: null, status: 'pending', is_sensitive: true });
    expect(proposal.proposed_value).toMatchObject({ length: quote.length });
    const [vault] = await mockPg('data_hygiene_sensitive_vault').where({ proposal_id: proposal.id });
    const decrypted = await mockPg.raw('SELECT pgp_sym_decrypt(?::bytea, ?) AS raw', [vault.after_encrypted, process.env.DATA_HYGIENE_VAULT_KEY]);
    expect(JSON.parse(decrypted.rows[0].raw)).toBe(quote);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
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

  test('an automatic write retires the pending extraction proposal for that field only', async () => {
    const proposal = (scope_id, field) => ({ rule_id: `extract.${field}`, rule_version: '1',
      resource_type: 'property_preferences', scope_type: 'customer', scope_id, field, source: 'message-extraction',
      proposed_value: JSON.stringify('Use the side gate'), confidence: 0.8, tier: 'medium', is_sensitive: true,
      status: 'pending', idempotency_key: randomUUID() });
    const otherCustomer = randomUUID();
    await mockPg('customers').insert({ id: otherCustomer, first_name: 'Other', last_name: 'Fixture',
      phone: '+12025550199', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
    await mockPg('data_hygiene_proposals').insert([
      proposal(message.customer_id, 'lockbox_code'), proposal(message.customer_id, 'pet_details'),
      proposal(otherCustomer, 'lockbox_code'),
    ]);
    message.message_body = 'Lockbox code is #4321';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    result.facts = [{ field: 'lockbox_code', value: '#4321', quote: message.message_body,
      duration: 'durable', property_id: context.properties[0].id }];
    await recordMessageOperations(mockPg, message, result, context);
    expect((await mockPg('property_preferences').first()).lockbox_code).toBe('#4321');
    const stale = await mockPg('data_hygiene_proposals').where({ status: 'stale' }).select('scope_id', 'field');
    expect(stale).toEqual([{ scope_id: message.customer_id, field: 'lockbox_code' }]);
    expect(await mockPg('data_hygiene_proposals').where({ status: 'pending' })).toHaveLength(2);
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

  test('two free-form fields from one SMS are held as mixed topics, not proposed twice', async () => {
    const quote = 'Two dogs are in the yard. Park in the driveway.';
    message.message_body = quote;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: quote });
    result.facts = ['pet_details', 'parking_notes'].map((field) => ({ field, quote, value: quote,
      property_id: context.properties[0].id, duration: 'durable' }));
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    const outcomes = (await mockPg('sms_log').first()).operational_analysis.facts.map((fact) => fact.outcome);
    expect(outcomes).toEqual(['mixed_topics', 'mixed_topics']);
    expect(NotificationService.notifyAdmin).toHaveBeenCalled();
  });

  test('an SMS proposal retires the extraction phase\'s pending sibling for the same field', async () => {
    const sibling = (scope_id, field) => ({ rule_id: `extract.${field}`, rule_version: '1', resource_type: 'property_preferences',
      scope_type: 'customer', scope_id, field, source: 'message-extraction', proposed_value: JSON.stringify('a leak'),
      confidence: 0.82, tier: 'medium', is_sensitive: true, status: 'pending', idempotency_key: randomUUID(),
      evidence: JSON.stringify({ evidence_source_type: 'message', evidence_source_id: randomUUID() }) });
    const otherCustomer = randomUUID();
    await mockPg('customers').insert({ id: otherCustomer, first_name: 'Other', last_name: 'Fixture',
      phone: '+12025550199', address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236' });
    await mockPg('data_hygiene_proposals').insert([
      sibling(message.customer_id, 'irrigation_issues'), sibling(message.customer_id, 'parking_notes'), sibling(otherCustomer, 'irrigation_issues'),
    ]);
    const quote = 'Zone two sprays the driveway.';
    message.message_body = quote;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: quote });
    result.facts = [{ field: 'irrigation_issues', quote, value: quote, property_id: context.properties[0].id, duration: 'durable' }];
    await recordMessageOperations(mockPg, message, result, context);
    const rows = await mockPg('data_hygiene_proposals').select('scope_id', 'field', 'status', 'rule_id').orderBy(['field', 'rule_id']);
    expect(rows.filter((row) => row.scope_id === message.customer_id && row.field === 'irrigation_issues').map((row) => [row.rule_id, row.status]))
      .toEqual([['extract.irrigation_issues', 'stale'], ['extract.sms_profile', 'pending']]);
    expect(rows.filter((row) => row.status === 'pending')).toHaveLength(3);
  });

  test.each([3600_000, 30_000])('an older typed SMS cannot auto-apply over a proposal %i ms newer', async (gap) => {
    const newer = new Date(message.created_at.getTime() + gap).toISOString();
    await mockPg('data_hygiene_proposals').insert({ rule_id: 'extract.lockbox_code', rule_version: '1',
      resource_type: 'property_preferences', scope_type: 'customer', scope_id: message.customer_id, field: 'lockbox_code',
      source: 'message-extraction', proposed_value: JSON.stringify({ masked: '****', length: 4 }), confidence: 0.86,
      tier: 'medium', is_sensitive: true, status: 'pending', idempotency_key: randomUUID(),
      evidence: JSON.stringify({ evidence_source_type: 'message', evidence_source_id: randomUUID(), source_at: newer }) });
    message.message_body = 'Lockbox code is #0123';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    result.facts = [{ field: 'lockbox_code', value: '#0123', quote: message.message_body, duration: 'durable', property_id: context.properties[0].id }];
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('data_hygiene_proposals').where({ field: 'lockbox_code', status: 'pending' })).toHaveLength(1);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('superseded');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test.each([3600_000, 30_000])('the extraction phase supersedes a pending sibling %i ms older', async (gap) => {
    const { runMessageExtractionPhase } = require('../services/data-hygiene/message-extractor');
    const older = new Date(Date.now() - gap).toISOString();
    process.env.GATE_SMS_OPERATIONAL_ACTIONS = 'false';
    await mockPg('data_hygiene_proposals').insert({ rule_id: 'extract.sms_profile', rule_version: 'sms-profile-v5',
      resource_type: 'property_preferences', scope_type: 'customer', scope_id: message.customer_id, field: 'pet_details',
      source: 'message-extraction', proposed_value: JSON.stringify({ masked: 'O***.', length: 12 }), confidence: 0.9,
      tier: 'medium', is_sensitive: true, status: 'pending', idempotency_key: randomUUID(),
      evidence: JSON.stringify({ evidence_source_type: 'message', evidence_source_id: randomUUID(), source_at: older }) });
    const [conversation] = await mockPg('conversations').insert({ customer_id: message.customer_id, channel: 'sms' }).returning('id');
    await mockPg('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound',
      author_type: 'customer', body: 'Two friendly dogs in the yard.', twilio_sid: 'SM_newer' });
    const preview = await runMessageExtractionPhase({ dryRun: true, lookbackDays: 1, limit: 10 });
    expect(preview).toMatchObject({ would_create: 1, duplicates: 0, errors: 0 });
    const counts = await runMessageExtractionPhase({ lookbackDays: 1, limit: 10 });
    expect(counts).toMatchObject({ created: 1, duplicates: 0, errors: 0 });
    const rows = await mockPg('data_hygiene_proposals').where({ field: 'pet_details' }).select('rule_id', 'status').orderBy('rule_id');
    expect(rows).toEqual([{ rule_id: 'extract.pet_details', status: 'pending' }, { rule_id: 'extract.sms_profile', status: 'stale' }]);
  });

  test.each([3600_000, 30_000])('a retried SMS never displaces a pending proposal %i ms newer', async (gap) => {
    const newer = new Date(message.created_at.getTime() + gap).toISOString();
    await mockPg('data_hygiene_proposals').insert({ rule_id: 'extract.sms_profile', rule_version: 'sms-profile-v5',
      resource_type: 'property_preferences', scope_type: 'customer', scope_id: message.customer_id, field: 'irrigation_issues',
      source: 'message-extraction', proposed_value: JSON.stringify({ masked: 'O***.', length: 12 }), confidence: 0.9,
      tier: 'medium', is_sensitive: true, status: 'pending', idempotency_key: randomUUID(),
      evidence: JSON.stringify({ evidence_source_type: 'message', evidence_source_id: randomUUID(), source_at: newer }) });
    const quote = 'Zone two sprays the driveway.';
    message.message_body = quote;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: quote });
    result.facts = [{ field: 'irrigation_issues', quote, value: quote, property_id: context.properties[0].id, duration: 'durable' }];
    await recordMessageOperations(mockPg, message, result, context);
    const rows = await mockPg('data_hygiene_proposals').where({ field: 'irrigation_issues' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending' });
    expect(rows[0].evidence.source_at).toBe(newer);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('superseded');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('an older note is held, with an alert, while a later message\'s suggestion for the same field waits', async () => {
    const text = 'Please do not spray inside the garage';
    message.message_body = text;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: text });
    await mockPg('data_hygiene_proposals').insert({ rule_id: 'extract.sms_profile', rule_version: 'sms-profile-v5',
      resource_type: 'property_preferences', scope_type: 'customer', scope_id: message.customer_id, field: 'special_instructions',
      source: 'message-extraction', proposed_value: JSON.stringify({ masked: 'O***.', length: 12 }), confidence: 0.9,
      tier: 'medium', is_sensitive: true, status: 'pending', idempotency_key: randomUUID(),
      evidence: JSON.stringify({ evidence_source_type: 'message', evidence_source_id: randomUUID(),
        source_at: new Date(message.created_at.getTime() + 3600_000).toISOString() }) });
    result.facts = [{ field: 'special_instructions', quote: text, value: text, property_id: context.properties[0].id, duration: 'durable' }];
    await recordMessageOperations(mockPg, message, result, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('data_hygiene_proposals').where({ field: 'special_instructions', status: 'pending' })).toHaveLength(1);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('newer_note_waiting');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('a note the reader saved is not suggested again by the extraction phase', async () => {
    const { runMessageExtractionPhase } = require('../services/data-hygiene/message-extractor');
    const quote = 'Two friendly dogs in the yard.';
    await readNote(quote, { field: 'pet_details' });
    const [conversation] = await mockPg('conversations').insert({ customer_id: message.customer_id, channel: 'sms' }).returning('id');
    await mockPg('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound',
      author_type: 'customer', body: quote, twilio_sid: message.twilio_sid,
      created_at: new Date(message.created_at.getTime() + 180_000) });
    expect(await runMessageExtractionPhase({ lookbackDays: 1, limit: 10 })).toMatchObject({ created: 0, errors: 0 });
    expect(await mockPg('data_hygiene_proposals').where({ status: 'pending' })).toHaveLength(0);
  });

  test('the extraction phase checks for a sibling only under the customer preference lock', async () => {
    const { runMessageExtractionPhase } = require('../services/data-hygiene/message-extractor');
    const quote = 'Two friendly dogs in the yard.';
    const [conversation] = await mockPg('conversations').insert({ customer_id: message.customer_id, channel: 'sms' }).returning('id');
    await mockPg('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound',
      author_type: 'customer', body: quote, twilio_sid: 'SM_race' });
    let lockTaken;
    const locked = new Promise((resolve) => { lockTaken = resolve; });
    const held = mockPg.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(message.customer_id)]);
      lockTaken();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await trx('data_hygiene_proposals').insert({ rule_id: 'extract.sms_profile', rule_version: 'sms-profile-v5',
        resource_type: 'property_preferences', scope_type: 'customer', scope_id: message.customer_id, field: 'pet_details',
        source: 'message-extraction', proposed_value: JSON.stringify({ masked: 'T***.', length: quote.length }),
        confidence: 0.9, tier: 'medium', is_sensitive: true, status: 'pending', idempotency_key: randomUUID(),
        evidence: JSON.stringify({ evidence_source_type: 'message', evidence_source_id: randomUUID(), source_at: new Date().toISOString() }) });
    });
    await locked;
    const [counts] = await Promise.all([runMessageExtractionPhase({ lookbackDays: 1, limit: 10 }), held]);
    expect(counts).toMatchObject({ created: 0, duplicates: 1, errors: 0 });
    expect(await mockPg('data_hygiene_proposals').where({ status: 'pending', field: 'pet_details' })).toHaveLength(1);
  });

  test.each(['pet_details', 'lockbox_code'])('the SMS lane reconciles the inbox twin for %s even when its write is delayed', async (field) => {
    const { runMessageExtractionPhase } = require('../services/data-hygiene/message-extractor');
    const quote = field === 'pet_details' ? 'Two friendly dogs in the yard.' : 'Lockbox code is #0123';
    const value = field === 'pet_details' ? quote : '#0123';
    message.message_body = quote;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: quote });
    result.facts = [{ field, quote, value, property_id: context.properties[0].id, duration: 'durable' }];
    const [conversation] = await mockPg('conversations').insert({ customer_id: message.customer_id, channel: 'sms' }).returning('id');
    await mockPg('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound',
      author_type: 'customer', body: quote, twilio_sid: message.twilio_sid,
      created_at: new Date(message.created_at.getTime() + 180_000) });
    expect(await runMessageExtractionPhase({ lookbackDays: 1, limit: 10 })).toMatchObject({ created: 1, errors: 0 });
    const proposal = await mockPg('data_hygiene_proposals').where({ field }).first();
    // Older proposals carry the inbox row id instead of a stamped Twilio id.
    delete proposal.evidence.twilio_sid;
    await mockPg('data_hygiene_proposals').where({ id: proposal.id }).update({ evidence: JSON.stringify(proposal.evidence) });
    await recordMessageOperations(mockPg, message, result, context);
    expect((await mockPg('data_hygiene_proposals').where({ id: proposal.id }).first()).status).toBe('stale');
    const outcome = (await mockPg('sms_log').where({ id: message.id }).first()).operational_analysis.facts[0].outcome;
    expect(outcome).toBe('applied');
    expect(await mockPg('data_hygiene_proposals').where({ status: 'pending', field })).toHaveLength(0);
  });

  // Owner 2027-01-01: a lasting request saves itself, in the customer's words, and so does one of unclear length.
  const readNote = async (text, fact = {}) => {
    message.message_body = text;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: text });
    context = await loadMessageContext(mockPg, message);
    return recordMessageOperations(mockPg, message, { dropped: 0, facts: [{ field: 'special_instructions', value: text, quote: text,
      duration: 'durable', property_id: context.properties[0].id, ...fact }] }, context);
  };
  const outcome = async () => (await mockPg('sms_log').where({ id: message.id }).first()).operational_analysis.facts[0].outcome;
  const dated = (text) => `[text ${require('../utils/datetime-et').etDateString(message.created_at)}] ${text}`;
  const NO_SPRAY = 'Please do not spray inside the garage or inside the pool cage';

  test.each(['durable', 'uncertain'])('a %s request saves itself as a dated line, with an audit and no alert', async (duration) => {
    expect(await readNote(NO_SPRAY, { duration })).toMatchObject({ applied: 1, proposed: 0 });
    expect((await mockPg('property_preferences').first()).special_instructions).toBe(dated(NO_SPRAY));
    const [audit, ...rest] = await mockPg('audit_log').where({ action: 'sms.property_preference.updated' });
    expect(rest).toHaveLength(0);
    expect(audit).toMatchObject({ actor_type: 'system' });
    expect(audit.metadata).toMatchObject({ sms_log_id: message.id, field: 'special_instructions', via: 'note_line' });
    expect(JSON.stringify(audit)).not.toContain('pool cage');
    expect(await mockPg('data_hygiene_proposals')).toHaveLength(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('a request is added under what staff wrote, never over it, and the same words are not added twice', async () => {
    await mockPg('property_preferences').insert({ customer_id: message.customer_id, special_instructions: 'Text me first' });
    await readNote(NO_SPRAY);
    const saved = `Text me first\n${dated(NO_SPRAY)}`;
    expect((await mockPg('property_preferences').first()).special_instructions).toBe(saved);
    message = { ...message, id: randomUUID(), twilio_sid: `SM${randomUUID().replaceAll('-', '')}`, created_at: new Date(message.created_at.getTime() + 1000) };
    await mockPg('sms_log').insert(message);
    await readNote(`${NO_SPRAY}.`);
    expect(await outcome()).toBe('unchanged');
    expect((await mockPg('property_preferences').first()).special_instructions).toBe(saved);
  });

  test('two readers of one text at once save it once', async () => {
    await readNote(NO_SPRAY, { duration: 'visit_only' });
    await mockPg('sms_log').where({ id: message.id }).update({ operational_analysis: null });
    await Promise.all([readNote(NO_SPRAY), readNote(NO_SPRAY)]);
    expect((await mockPg('property_preferences').first()).special_instructions).toBe(dated(NO_SPRAY));
    expect(await mockPg('audit_log').where({ action: 'sms.property_preference.updated' })).toHaveLength(1);
  });

  test.each([
    ['visit_only', NO_SPRAY, false], ['durable', `${NO_SPRAY} today`, true], ['uncertain', 'Skip the garage this time', true],
  ])('a %s request worded "%s" is never saved by itself', async (duration, text, rings) => {
    await readNote(text, { duration });
    expect(await outcome()).toBe('temporary_instruction');
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(rings ? 1 : 0);
  });

  test('a request from a phone that is not the main one, or for a customer with two homes, waits for a person', async () => {
    await mockPg('customers').where({ id: message.customer_id }).update({ phone: '+12025550177' });
    await readNote(NO_SPRAY);
    expect(await outcome()).toBe('contact_authority');
    await mockPg('customers').where({ id: message.customer_id }).update({ phone: message.from_phone });
    await mockPg('customer_properties').insert({ customer_id: message.customer_id, is_primary: false,
      address_line1: '200 Example Lane', city: 'Sarasota', zip: '34236', active: true });
    await mockPg('sms_log').where({ id: message.id }).update({ operational_analysis: null });
    await readNote(NO_SPRAY);
    expect(await outcome()).toBe('property_ambiguous');
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(2);
  });

  test('a note saves even when the code beside it still waits for a person', async () => {
    const text = 'Two dogs in the yard. Lockbox code is #0123';
    message.message_body = text;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: text });
    const property_id = context.properties[0].id;
    await recordMessageOperations(mockPg, message, { dropped: 0, facts: [
      { field: 'pet_details', value: text, quote: text, duration: 'durable', property_id },
      { field: 'lockbox_code', value: '#0123', quote: text, duration: 'durable', property_id }] }, context);
    expect(await mockPg('property_preferences')).toHaveLength(1);
    expect(await mockPg('property_preferences').first()).toMatchObject({ pet_details: dated(text), lockbox_code: null });
    expect((await mockPg('sms_log').first()).operational_analysis.facts.map((fact) => fact.outcome)).toEqual(['applied', 'code_uncertain']);
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.fields).toEqual(['lockbox_code']);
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
    // Codex #4816 r27: the extractor labelled this fact durable; only the
    // wording holds it back, and that wording cannot be tied to the fact, so
    // staff review it. R4 silence covers facts the extractor itself labels
    // temporary or visit-only (the "my son should be there" access note).
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('Codex #4816 r26/r27: a durable fact held back only by temporary wording still rings the review bell', async () => {
    message.message_body = "For tomorrow's visit use the side gate. My lockbox code is 1234";
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    const property_id = context.properties[0].id;
    const facts = [
      { field: 'access_notes', value: 'Use the side gate', quote: message.message_body, duration: 'visit_only', property_id },
      { field: 'lockbox_code', value: '1234', quote: message.message_body, duration: 'durable', property_id },
    ];
    await recordMessageOperations(mockPg, message, { ...result, facts }, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    const analysis = (await mockPg('sms_log').first()).operational_analysis.facts;
    expect(analysis.map((f) => [f.field, f.outcome])).toEqual([
      ['access_notes', 'temporary_instruction'], ['lockbox_code', 'temporary_instruction']]);
    // The visit-only note alone would be silent; the durable code, held back
    // only by "tomorrow's", is not — staff see it.
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Comms — check Synthetic Fixture's text note");
  });

  test('R4 owner ruling 2026-09-24: a fact the extractor labels visit_only is silent even with temporary wording in the text', async () => {
    message.message_body = `For tomorrow only. ${message.message_body}`;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    await recordMessageOperations(mockPg, message, { ...result, facts: [{ ...result.facts[0], duration: 'visit_only' }] }, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('temporary_instruction');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  // The extractor schema's durations are durable | visit_only | uncertain (Codex #4816 r32).
  test.each([['visit_only', false], ['uncertain', true], ['durable', true]])(
    'Codex #4816 r29: a %s fact caught first by property ambiguity rings the review bell: %s', async (duration, bells) => {
      // Two active properties: property_ambiguous fires before the temporary check.
      await mockPg('customer_properties').insert({ customer_id: message.customer_id, address_line1: '200 Example Lane',
        city: 'Sarasota', zip: '34236', active: true });
      const twoProperties = await loadMessageContext(mockPg, message);
      await recordMessageOperations(mockPg, message, { ...result, facts: [{ ...result.facts[0], duration }] }, twoProperties);
      expect(await mockPg('property_preferences')).toHaveLength(0);
      expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('property_ambiguous');
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(bells ? 1 : 0);
    },
  );

  test('Codex #4816 r34: a visit_only pet report caught by the negation safety review still rings the review bell', async () => {
    message.message_body = "Not sure whether the cat will be out for tomorrow's visit";
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    const pet = { field: 'pet_details', value: message.message_body, quote: message.message_body, duration: 'visit_only',
      property_id: context.properties[0].id };
    await recordMessageOperations(mockPg, message, { ...result, facts: [pet] }, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('pet_needs_review');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Comms — check Synthetic Fixture's text note");
  });

  test('Codex #4816 r10: an uncertain-duration fact is not known-temporary — it still rings the review bell', async () => {
    await recordMessageOperations(mockPg, message, { ...result, facts: [{ ...result.facts[0], duration: 'uncertain' }] }, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('temporary_instruction');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Comms — check Synthetic Fixture's text note");
  });

  // Owner ruling 2026-10-21: live rows that rang for nothing.
  test.each([
    ['uncertain', 'You are welcome to come earlier today..I am here.'],
    ['durable', "It's the door up the sidewalk, for tomorrow's visit."],
  ])('owner ruling 2026-10-21: a %s access note held back as a temporary instruction stays silent: %s', async (duration, text) => {
    message.message_body = text;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: text });
    const note = { field: 'access_notes', value: text, quote: text, duration, property_id: context.properties[0].id };
    await recordMessageOperations(mockPg, message, { ...result, facts: [note] }, context);
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('temporary_instruction');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('owner ruling 2026-10-21: a durable pet report held back by temporary wording still rings, in plain words', async () => {
    message.message_body = 'The millipedes are bad during the day. Our cat gets sick if we let her out on the lanai';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    const pet = { field: 'pet_details', value: message.message_body, quote: message.message_body, duration: 'durable',
      property_id: context.properties[0].id };
    await recordMessageOperations(mockPg, message, { ...result, facts: [pet] }, context);
    const [, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(title).toBe("Comms — check Synthetic Fixture's text note");
    expect(body).toBe('Wanted to save as pet note; the text sounds like a one-time instruction.');
    expect(opts.detail).toBe('Wanted to save as pet note; the text sounds like a one-time instruction.\nOpen the conversation to check.');
    expect(opts.metadata).toMatchObject({ area: 'Comms', severity: 'needs-you', who: 'person', doneWhen: 'text_note_checked',
      subject: { type: 'customer', id: message.customer_id } });
    expect(opts.dedupeKey).toBe(`sms-property-instructions:${message.id}`);
    expect(opts.metadata).toMatchObject({ triggerKey: 'sms_operational_exception', fields: ['pet_details'], reasons: ['temporary_instruction'] });
  });

  test.each([
    ['access_notes', 'Use BLUE at the keypad. The house is at 8 US 41, also 9 PO Box 42. My lockbox code is 4821.'],
    ['pet_details', 'Not sure whether the cat will be out. Use BLUE at the keypad, 8 US 41.'],
  ])('Codex #6414 r2: the bell never quotes the customer text (%s)', async (field, text) => {
    message.message_body = text;
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: text });
    const property_id = context.properties[0].id;
    const facts = [{ field, value: text, quote: text, duration: 'durable', property_id },
      { field: 'lockbox_code', value: '4821', quote: text, duration: 'durable', property_id }];
    await recordMessageOperations(mockPg, message, { ...result, facts }, context);
    const [, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    const everything = JSON.stringify([title, body, opts.detail, opts.metadata]);
    for (const secret of ['BLUE', 'US 41', 'PO Box', '4821', 'keypad']) expect(withoutIds(everything)).not.toContain(secret);
    expect(title).toBe("Comms — check Synthetic Fixture's text note");
  });

  test('Codex #6414 r3: an uncertain-duration fact says the length is unclear, not "one-time"', async () => {
    await recordMessageOperations(mockPg, message, { ...result, facts: [{ ...result.facts[0], duration: 'uncertain' }] }, context);
    const [, , body] = NotificationService.notifyAdmin.mock.calls[0];
    expect(body).toBe('Wanted to save as irrigation controller location; it is not clear if this is lasting or just for one visit.');
    expect(body).not.toContain('one-time');
  });

  test('R4 owner ruling 2026-09-24: an existing-value conflict still rings the review bell', async () => {
    await mockPg('property_preferences').insert({ customer_id: message.customer_id, irrigation_controller_location: 'Behind the shed' });
    context = await loadMessageContext(mockPg, message);
    await recordMessageOperations(mockPg, message, result, context);
    expect((await mockPg('sms_log').first()).operational_analysis.facts[0].outcome).toBe('existing_value_conflict');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin.mock.calls[0]).toMatchObject([
      'alert', "Comms — check Synthetic Fixture's text note", expect.any(String),
      { metadata: expect.objectContaining({ reasons: ['existing_value_conflict'] }) },
    ]);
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

  test('media metadata never reaches the extraction prompt', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ metadata: JSON.stringify({
      media: [{ url: 'https://api.twilio.com/2010-04-01/Accounts/AC0/Messages/MM0/Media/ME0', key: 'sms-media/abc.jpg' }],
    }) });
    const extract = jest.fn().mockResolvedValue({ facts: [], dropped: 0 });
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

  test('the irrigation companion flip is reported on apply and restored on revert only while it holds', async () => {
    const writer = require('../services/data-hygiene/property-preferences');
    // A legacy row can hold an irrigation input with the flag off; that
    // pre-existing evidence must not block the revert later.
    const [row] = await mockPg('property_preferences').insert({ customer_id: message.customer_id, irrigation_system: false,
      irrigation_zones: 6, irrigation_schedule_notes: 'Private watering instructions.' }).returning('*');
    const proposal = { scope_id: message.customer_id, field: 'irrigation_controller_location', resource_id: row.id };
    let recorded;
    await mockPg.transaction(async (trx) => {
      const target = await writer.resolvePropertyPreferencesTarget({ trx, proposal, currentRaw: null });
      const { companions } = await writer.applyPropertyPreferenceValue({ trx, proposal, target, proposedRaw: 'Beside the garage.' });
      expect(companions).toEqual({ irrigation_system: false, irrigation_baseline: { input_hashes: {
        irrigation_zones: expect.stringMatching(/^[a-f0-9]{64}$/),
        irrigation_schedule_notes: expect.stringMatching(/^[a-f0-9]{64}$/),
      }, confirmed: [], revision: '1' } });
      expect(JSON.stringify(companions)).not.toContain('Private watering instructions.');
      recorded = companions;
    });
    expect(await mockPg('property_preferences').first()).toMatchObject({ irrigation_system: true, irrigation_controller_location: 'Beside the garage.' });
    const revert = () => mockPg.transaction(async (trx) => {
      const target = await trx('property_preferences').where({ id: row.id }).forUpdate().first();
      return writer.revertPropertyPreferenceCompanions({ trx, proposal, target, companions: recorded });
    });
    // A deliberate change after approval is not clobbered by the revert.
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_system: false });
    expect(await revert()).toEqual({ reverted: [] });
    // Later irrigation evidence (another input, or a portal confirmation) keeps the system on.
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_system: true, irrigation_issues: 'Zone 3 head is broken.' });
    expect(await revert()).toEqual({ reverted: [], retained: { irrigation_system: 'later_irrigation_evidence' } });
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_issues: null, irrigation_confirmed_fields: JSON.stringify(['watering_days']) });
    expect(await revert()).toEqual({ reverted: [], retained: { irrigation_system: 'later_irrigation_evidence' } });
    expect((await mockPg('property_preferences').first()).irrigation_system).toBe(true);
    // Clearing a pre-existing input is still a portal edit confirming irrigation.
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_confirmed_fields: JSON.stringify([]),
      irrigation_schedule_notes: null });
    expect(await revert()).toEqual({ reverted: [], retained: { irrigation_system: 'later_irrigation_evidence' } });
    // An edit to a pre-existing input after approval is later evidence too.
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_confirmed_fields: JSON.stringify([]),
      irrigation_schedule_notes: 'Changed private watering instructions.' });
    expect(await revert()).toEqual({ reverted: [], retained: { irrigation_system: 'later_irrigation_evidence' } });
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_schedule_notes: 'Private watering instructions.' });
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_confirmed_fields: JSON.stringify([]), irrigation_zones: 8 });
    expect(await revert()).toEqual({ reverted: [], retained: { irrigation_system: 'later_irrigation_evidence' } });
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_zones: 6 });
    expect(await revert()).toEqual({ reverted: [], retained: { irrigation_system: 'later_irrigation_evidence' } });
    expect((await mockPg('property_preferences').first()).irrigation_system).toBe(true);
    // Revision-less approvals keep their original value-based semantics.
    recorded = { irrigation_system: false, irrigation_baseline: {
      inputs: { irrigation_zones: 6, irrigation_schedule_notes: 'Private watering instructions.' }, confirmed: [],
    } };
    await mockPg('property_preferences').where({ id: row.id }).update({ irrigation_system: true });
    expect(await revert()).toEqual({ reverted: ['irrigation_system'] });
  });

  test.each([
    ['unchanged irrigation', []],
    ['an unrelated preference edit', [{ parking_notes: 'Use the driveway.' }]],
    ['a same-value irrigation save', [{ irrigation_zones: 6 }]],
  ])('revert restores its companion after %s', async (_label, edits) => {
    const writer = require('../services/data-hygiene/property-preferences');
    const [row] = await mockPg('property_preferences').insert({ customer_id: message.customer_id,
      irrigation_system: false, irrigation_zones: 6 }).returning('*');
    const proposal = { scope_id: message.customer_id, field: 'irrigation_controller_location', resource_id: row.id };
    const { companions } = await mockPg.transaction(async (trx) => writer.applyPropertyPreferenceValue({
      trx, proposal, target: row, proposedRaw: 'Beside the garage.',
    }));
    for (const edit of edits) await mockPg('property_preferences').where({ id: row.id }).update(edit);
    await mockPg.transaction(async (trx) => {
      // Mirror the approve route: lock before restoring the proposed value,
      // and judge companion ownership against that locked snapshot.
      const target = await trx('property_preferences').where({ id: row.id }).forUpdate().first();
      await trx('property_preferences').where({ id: row.id }).update({ irrigation_controller_location: null });
      expect(await writer.revertPropertyPreferenceCompanions({ trx, proposal, target, companions }))
        .toEqual({ reverted: ['irrigation_system'] });
    });
    expect(await mockPg('property_preferences').first()).toMatchObject({
      irrigation_system: false, irrigation_controller_location: null,
    });
  });

  test.each([
    ['input', { irrigation_zones: 8 }, { irrigation_zones: 6 }],
    ['confirmation', { irrigation_confirmed_fields: JSON.stringify(['watering_days']) }, { irrigation_confirmed_fields: '[]' }],
    ['active-system choice', { irrigation_system: false }, { irrigation_system: true }],
  ])('edit-then-restore of an irrigation %s retains the companion', async (_label, edit, restore) => {
    const writer = require('../services/data-hygiene/property-preferences');
    const [row] = await mockPg('property_preferences').insert({ customer_id: message.customer_id,
      irrigation_system: false, irrigation_zones: 6 }).returning('*');
    const proposal = { scope_id: message.customer_id, field: 'irrigation_controller_location', resource_id: row.id };
    const { companions } = await mockPg.transaction(async (trx) => writer.applyPropertyPreferenceValue({
      trx, proposal, target: row, proposedRaw: 'Beside the garage.',
    }));
    await mockPg('property_preferences').where({ id: row.id }).update(edit);
    await mockPg('property_preferences').where({ id: row.id }).update(restore);
    await mockPg.transaction(async (trx) => {
      const target = await trx('property_preferences').where({ id: row.id }).forUpdate().first();
      await trx('property_preferences').where({ id: row.id }).update({ irrigation_controller_location: null });
      expect(await writer.revertPropertyPreferenceCompanions({ trx, proposal, target, companions }))
        .toEqual({ reverted: [], retained: { irrigation_system: 'later_irrigation_evidence' } });
    });
    expect((await mockPg('property_preferences').first()).irrigation_system).toBe(true);
  });

  test.each([false, true])('a legacy approval can restore its companion (approved during deployment: %s)', async (duringDeploy) => {
    const writer = require('../services/data-hygiene/property-preferences');
    const [row] = await mockPg('property_preferences').insert({ customer_id: message.customer_id,
      irrigation_system: !duringDeploy, irrigation_controller_location: duringDeploy ? null : 'Beside the garage.',
      irrigation_zones: 6 }).returning('*');
    if (duringDeploy) {
      // Pre-deploy migrations install the trigger while the old application
      // still writes approvals without recording a revision in the baseline.
      await mockPg('property_preferences').where({ id: row.id })
        .update({ irrigation_system: true, irrigation_controller_location: 'Beside the garage.' });
    }
    const target = await mockPg('property_preferences').where({ id: row.id }).first();
    expect(target.irrigation_revision).toBe(duringDeploy ? '1' : '0');
    const proposal = { scope_id: message.customer_id, field: 'irrigation_controller_location', resource_id: row.id };
    const companions = { irrigation_system: false, irrigation_baseline: { inputs: { irrigation_zones: 6 }, confirmed: [] } };
    await mockPg.transaction(async (trx) => {
      expect(await writer.revertPropertyPreferenceCompanions({ trx, proposal, target, companions }))
        .toEqual({ reverted: ['irrigation_system'] });
    });
  });

  test('irrigation revision migration is reversible and an aborted edit leaves no revision', async () => {
    await mockPg('property_preferences').insert({ customer_id: message.customer_id, irrigation_zones: 6 });
    const abort = new Error('synthetic rollback');
    await expect(mockPg.transaction(async (trx) => {
      await irrigationRevisionMigration.down(trx);
      await irrigationRevisionMigration.down(trx);
      expect(await trx.schema.hasColumn('property_preferences', 'irrigation_revision')).toBe(false);
      await irrigationRevisionMigration.up(trx);
      await irrigationRevisionMigration.up(trx);
      await trx('property_preferences').where({ customer_id: message.customer_id }).update({ irrigation_zones: 8 });
      expect((await trx('property_preferences').first()).irrigation_revision).toBe('1');
      throw abort;
    })).rejects.toBe(abort);
    expect(await mockPg('property_preferences').first()).toMatchObject({ irrigation_zones: 6, irrigation_revision: '0' });
  });

  test('a failed critical audit rolls back profile and processed marker together', async () => {
    message.message_body = 'Lockbox code is #0123';
    await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
    result.facts = [{ field: 'lockbox_code', value: '#0123', quote: message.message_body,
      duration: 'durable', property_id: context.properties[0].id }];
    await mockPg.schema.renameTable('audit_log', 'audit_log_unavailable');
    try {
      await expect(recordMessageOperations(mockPg, message, result, context)).rejects.toThrow();
      expect(await mockPg('property_preferences')).toHaveLength(0);
      expect(await mockPg('call_commitments')).toHaveLength(0);
      expect((await mockPg('sms_log').first()).operational_analysis).toBeNull();
    } finally {
      await mockPg.schema.renameTable('audit_log_unavailable', 'audit_log');
    }
  });

  test('a source relink during extraction does not update the originally matched customer', async () => {
    await mockPg('sms_log').where({ id: message.id }).update({ customer_id: null });
    expect(await recordMessageOperations(mockPg, message, result, context)).toEqual({ skipped: 'source_changed' });
    expect(await mockPg('property_preferences')).toHaveLength(0);
    expect(await mockPg('call_commitments')).toHaveLength(0);
  });

  test.each([['call', true], ['call', false], ['email', true], ['email', false]])(
    'a new-row batch applies %s preference independently of its position (first=%s)', async (value, first) => {
      const preference = { field: 'contact_preference', value, quote: `I prefer ${value}`,
        duration: 'durable', property_id: context.properties[0].id };
      message.message_body += ` I prefer ${value}`;
      await mockPg('sms_log').where({ id: message.id }).update({ message_body: message.message_body });
      result.facts = first ? [preference, ...result.facts] : [...result.facts, preference];
      await recordMessageOperations(mockPg, message, result, context);
      const row = await mockPg('property_preferences').first();
      expect(row).toMatchObject({ contact_preference: value, irrigation_controller_location: null });
      const outcomes = (await mockPg('sms_log').first()).operational_analysis.facts.map((fact) => [fact.field, fact.outcome]);
      expect(outcomes).toEqual(expect.arrayContaining([['contact_preference', 'applied'], ['irrigation_controller_location', 'proposed']]));
      const [proposal] = await mockPg('data_hygiene_proposals');
      expect(proposal).toMatchObject({ field: 'irrigation_controller_location', status: 'pending', scope_id: message.customer_id });
      // A row created earlier in the same batch is the proposal's target; otherwise create-on-apply.
      expect(proposal.resource_id).toBe(first ? row.id : null);
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    },
  );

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
    const extract = jest.fn().mockResolvedValue({ facts: [], dropped: 0 });
    const outcome = await runSmsOperationalActions({ conn: mockPg, extract, now: new Date(active.created_at.getTime() + 1000) });
    expect(outcome).toEqual({ processed: 1, failed: 0, skipped: 0 });
    expect(extract).toHaveBeenCalledTimes(1);
    expect((await mockPg('sms_log').where({ id: active.id }).first()).operational_analysis).not.toBeNull();
  });

  test('rollback refuses to destroy recorded SMS analysis', async () => {
    await recordMessageOperations(mockPg, message, result, context);
    await expect(migration.down(mockPg)).rejects.toThrow('disable the gate');
    expect(await mockPg('call_commitments')).toHaveLength(0);
  });

  describe('review bell buttons: Save to profile and One visit only (owner 2026-11-02 "C")', () => {
    const STAFF = '00000000-0000-4000-8000-000000000201';
    const { runAlertButton, withAlertButtons } = require('../services/admin-alert-buttons');
    const { etDateString } = require('../utils/datetime-et');

    // The text arrives, the reader holds one fact back, and the real notifier raises the bell.
    async function raiseBell(body, fact, prefs = null) {
      message.message_body = body;
      await mockPg('sms_log').where({ id: message.id }).update({ message_body: body });
      if (prefs) await mockPg('property_preferences').insert({ customer_id: message.customer_id, ...prefs });
      context = await loadMessageContext(mockPg, message);
      const notifier = jest.requireActual('../services/notification-service');
      NotificationService.notifyAdmin.mockImplementation((...args) => notifier.notifyAdmin(...args));
      await recordMessageOperations(mockPg, message, { dropped: 0, facts: [{ quote: body, property_id: context.properties[0].id, ...fact }] }, context);
      const bell = await mockPg('notifications').first('id', 'metadata', 'done_at',
        mockPg.raw(`${notifier._private.NOTIFICATION_VERSION_SQL} AS version`));
      expect(bell.metadata.buttons).toEqual({ kind: 'text_note', items: [{ id: 'save', label: 'Save to profile' }, { id: 'one_visit', label: 'One visit only' }] });
      return bell;
    }
    const served = async (bell) => ((await withAlertButtons([bell], { role: 'admin' }))[0].actions || []).map((a) => a.id);
    const tap = (bell, actionId, version = bell.version) => runAlertButton({ notificationId: bell.id, actionId, version, technicianId: STAFF, role: 'admin' });
    const savedAudits = () => mockPg('audit_log').where({ action: 'sms.property_preference.updated' });

    test('Save adds the text as a dated line through the shared writer, audits it, and closes the bell it claimed', async () => {
      const bell = await raiseBell('Skip the shed today please', { field: 'special_instructions', value: 'Skip the shed today please', duration: 'uncertain' },
        { special_instructions: 'Text me first' });
      expect(await served(bell)).toEqual(['save', 'one_visit']);
      expect(await tap(bell, 'save')).toEqual({ status: 200, body: { success: true, message: 'Saved to the profile.' } });
      expect((await mockPg('property_preferences').first()).special_instructions)
        .toBe(`Text me first\n[text ${etDateString(message.created_at)}] Skip the shed today please`);
      const audits = await savedAudits();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actor_type: 'technician', actor_id: STAFF });
      expect(audits[0].metadata).toMatchObject({ field: 'special_instructions', via: 'text_note_button', notification_id: bell.id, sms_log_id: message.id });
      const closed = await mockPg('notifications').where({ id: bell.id }).first();
      expect(closed).toMatchObject({ done_by: STAFF, resolution: 'Saved to profile' });
      expect(closed.done_at).not.toBeNull();
    });

    test('the SMS reader switched off after the bell rang: Save is not offered and the tap writes nothing (Codex Security r1)', async () => {
      const bell = await raiseBell('Skip the shed today please', { field: 'special_instructions', value: 'Skip the shed today please', duration: 'uncertain' });
      process.env.GATE_SMS_OPERATIONAL_ACTIONS = 'false';
      expect(await served(bell)).toEqual(['one_visit']);
      expect(await tap(bell, 'save')).toMatchObject({ status: 409, body: { error: 'reader_off' } });
      expect(await mockPg('property_preferences')).toHaveLength(0);
      expect(await savedAudits()).toHaveLength(0);
      expect((await mockPg('notifications').where({ id: bell.id }).first()).done_at).toBeNull();
    });

    // A pending suggestion for the bell's field, from a text `gapMs` after the bell's text (negative = before it).
    const pendingSuggestion = (gapMs, twilioSid = 'SM_other') => mockPg('data_hygiene_proposals').insert({
      rule_id: 'extract.sms_profile', rule_version: 'sms-profile-v5', resource_type: 'property_preferences',
      scope_type: 'customer', scope_id: message.customer_id, field: 'special_instructions', source: 'message-extraction',
      proposed_value: JSON.stringify({ masked: 'S***.', length: 12 }), confidence: 0.9, tier: 'medium', is_sensitive: true,
      status: 'pending', idempotency_key: randomUUID(), evidence: JSON.stringify({ evidence_source_type: 'message',
        evidence_source_id: randomUUID(), source_at: new Date(message.created_at.getTime() + gapMs).toISOString(), twilio_sid: twilioSid }) })
      .returning('id').then(([row]) => row.id);

    test('a later text\'s pending suggestion for the field: Save is not offered, refuses, and the suggestion stays (Codex Security r2)', async () => {
      const bell = await raiseBell('Skip the shed today please', { field: 'special_instructions', value: 'Skip the shed today please', duration: 'uncertain' });
      const newer = await pendingSuggestion(60_000);
      expect(await served(bell)).toEqual(['one_visit']);
      const refused = await tap(bell, 'save');
      expect(refused).toMatchObject({ status: 409, body: { error: 'newer_text' } });
      expect(refused.body.message).toMatch(/newer text about the special instructions/);
      expect(await mockPg('property_preferences')).toHaveLength(0);
      expect(await mockPg('data_hygiene_proposals').where({ id: newer }).first('status')).toEqual({ status: 'pending' });
      expect((await mockPg('notifications').where({ id: bell.id }).first()).done_at).toBeNull();
    });

    test('an older text\'s pending suggestion, or the same text\'s twin, is retired by Save; the bell\'s text is saved', async () => {
      const bell = await raiseBell('Skip the shed today please', { field: 'special_instructions', value: 'Skip the shed today please', duration: 'uncertain' });
      const older = await pendingSuggestion(-60_000);
      const twin = await pendingSuggestion(5_000, message.twilio_sid);
      expect(await served(bell)).toEqual(['save', 'one_visit']);
      expect(await tap(bell, 'save')).toMatchObject({ status: 200, body: { success: true } });
      expect((await mockPg('property_preferences').first()).special_instructions)
        .toBe(`[text ${etDateString(message.created_at)}] Skip the shed today please`);
      expect((await mockPg('data_hygiene_proposals').whereIn('id', [older, twin]).select('status')).map((r) => r.status)).toEqual(['stale', 'stale']);
    });

    test('a tap on a bell that changed since it was served saves nothing', async () => {
      const bell = await raiseBell('Skip the shed today please', { field: 'special_instructions', value: 'Skip the shed today please', duration: 'uncertain' });
      expect(await tap(bell, 'save', 'f'.repeat(32))).toEqual({ status: 409, body: { error: 'changed' } });
      expect(await mockPg('property_preferences')).toHaveLength(0);
      expect(await savedAudits()).toHaveLength(0);
      expect((await mockPg('notifications').where({ id: bell.id }).first()).done_at).toBeNull();
    });

    test('a code already on file: Save is not offered and refuses; One visit only closes the bell and writes nothing', async () => {
      const bell = await raiseBell('Lockbox is #4567 for tomorrow', { field: 'lockbox_code', value: '#4567', duration: 'uncertain' },
        { lockbox_code: '#0123' });
      expect(await served(bell)).toEqual(['one_visit']);
      const refused = await tap(bell, 'save');
      expect(refused).toMatchObject({ status: 409, body: { error: 'on_file' } });
      expect(refused.body.message).toMatch(/already has a lockbox code/);
      const reread = await mockPg('notifications').where({ id: bell.id })
        .first('id', 'metadata', 'done_at', mockPg.raw(`${NotificationService._private.NOTIFICATION_VERSION_SQL} AS version`));
      expect(await tap(reread, 'one_visit')).toEqual({ status: 200, body: { success: true, message: 'Closed: one visit only.' } });
      expect((await mockPg('property_preferences').first()).lockbox_code).toBe('#0123');
      expect(await savedAudits()).toHaveLength(0);
      expect(await mockPg('notifications').where({ id: bell.id }).first()).toMatchObject({ done_by: STAFF, resolution: 'One visit only' });
    });
  });
});
