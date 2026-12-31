/**
 * Codex P1 (PR #1405): the pest-control Service Recap submit path must be
 * idempotent under concurrency. A double-tap / browser retry / admin+tech
 * race must not duplicate the service_records row or text the customer
 * twice.
 *
 * The fix has two parts, both exercised here against a table-dispatching
 * knex mock:
 *   1. A FOR UPDATE lock on the parent scheduled_services row serializes
 *      concurrent submits, so the second one sees the first's committed
 *      service_records row and UPDATES it instead of inserting a duplicate.
 *   2. recap_sms_sent_at is claimed inside that locked transaction, so only
 *      the first submit sends the recap SMS; a submit that finds the column
 *      already set skips the send.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/job-status', () => ({ transitionJobStatus: jest.fn().mockResolvedValue() }));
jest.mock('../services/track-transitions', () => ({
  markComplete: jest.fn().mockResolvedValue({ ok: true }),
  isFutureScheduledDate: jest.fn(() => false),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn().mockResolvedValue({ sent: true }),
}));
jest.mock('../services/technician-activity-rating', () => {
  const actual = jest.requireActual('../services/technician-activity-rating');
  return { ...actual, loadActivityRatingSettings: jest.fn(actual.loadActivityRatingSettings) };
});
jest.mock('../services/completion-recap', () => ({
  ...jest.requireActual('../services/completion-recap'),
  generateRecap: jest.fn().mockResolvedValue({ recap: 'Service complete.', source: 'test' }),
}));
jest.mock('../services/service-completion-profiles', () => ({
  resolveCompletionProfileForScheduledService: jest.fn().mockResolvedValue({ category: 'pest_control' }),
}));
jest.mock('../utils/datetime-et', () => ({
  ...jest.requireActual('../utils/datetime-et'),
  etDateString: () => '2026-05-29',
}));
// The FDACS writer is its own unit (compliance-ledger.test.js) — here we
// only assert the recap invokes it in-trx after the product replace.
jest.mock('../services/compliance', () => ({
  createComplianceRecords: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/service-photos', () => ({
  promoteStagedServicePhotos: jest.fn().mockResolvedValue([]),
}));
// The requirement-freeze resolver is unit-tested in
// service-closeout-requirements.test.js; a canned snapshot here lets these
// tests assert the recap WIRING — insert freezes, update fills-if-absent,
// an existing freeze is never overwritten.
jest.mock('../services/service-closeout-requirements', () => ({
  ...jest.requireActual('../services/service-closeout-requirements'),
  resolveCloseoutRequirementsSnapshotForCompletion: jest.fn(async () => ({
    v: 1,
    frozenAt: '2026-08-31T12:00:00.000Z',
    serviceId: 'cat-1',
    serviceName: 'Quarterly Pest Control',
    category: 'pest_control',
    source: 'manual',
    requiresServiceReport: true,
    requiresApplicationLog: true,
    requiredPhotoCount: 2,
    requiresCustomerSignature: false,
    requiresCustomerNotice: true,
    requiresLicense: false,
    licenseCategory: null,
  })),
}));

const { transitionJobStatus } = require('../services/job-status');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { promoteStagedServicePhotos } = require('../services/service-photos');
const { submitRecap } = require('../services/pest-recap');

const SERVICE_ID = 'svc-1';
const CUSTOMER = {
  id: SERVICE_ID,
  customer_id: 'cust-1',
  technician_id: null,
  service_type: 'Quarterly Pest Control',
  status: 'scheduled',
  scheduled_date: '2026-05-29',
  first_name: 'Pat',
  last_name: 'Jones',
  cust_phone: '+19415551234',
};

/**
 * Build a knex mock backed by an in-memory store, so two submitRecap calls
 * sharing it behave like two transactions against the same DB.
 *
 * store.serviceStatus   — scheduled_services.status (FOR UPDATE re-read)
 * store.records         — service_records rows (the dedup target)
 */
function makeKnex(store) {
  function tableApi(table) {
    const q = {
      _table: table,
      where: jest.fn(function where(...args) {
        q._where = args;
        return q;
      }),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn(function whereNotIn(col, vals) {
        q._whereNotIn = { col, vals };
        return q;
      }),
      whereIn: jest.fn(function whereIn(col, vals) {
        q._whereIn = { col, vals };
        return q;
      }),
      whereRaw: jest.fn(function whereRaw(...args) {
        q._whereRaw = args;
        return q;
      }),
      orderBy: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      // The preserve-prior-rate lookup reads the existing service_products
      // rows; a test opts in by seeding store.priorProductRows.
      select: table === 'service_products'
        ? jest.fn(() => Promise.resolve(store.priorProductRows || []))
        // The legacy product-less ledger capture — a test opts in by
        // seeding store.legacyLedgerRows.
        : table === 'property_application_history'
          ? jest.fn(() => Promise.resolve(store.legacyLedgerRows || []))
          // The report identity snapshot's batch catalog read — a test
          // opts in by seeding store.snapshotCatalogRows.
          : table === 'products_catalog'
            ? jest.fn(() => Promise.resolve(store.snapshotCatalogRows || (store.catalogRow ? [store.catalogRow] : [])))
            : jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      forShare: jest.fn().mockReturnThis(),
      // Only service_records advertises its columns — the customers
      // columnInfo probe still throws, keeping the tier snapshot in its
      // legacy (empty) shape for these tests.
      ...(table === 'service_records'
        ? { columnInfo: jest.fn(async () => ({ structured_notes: {}, recap_sms_sent_at: {}, service_id: {}, service_type: {}, service_line: {}, ...(store.extraRecordCols || {}) })) }
        : {}),
      del: jest.fn(() => {
        if (table === 'service_products') {
          store.productDeletes = (store.productDeletes || 0) + 1;
          store.productDeleteScopes = (store.productDeleteScopes || []).concat([
            q._whereRaw ? { partial: true, names: q._whereRaw[1] } : { partial: false },
          ]);
        }
        if (table === 'property_application_history') {
          store.ledgerDeletes = store.ledgerDeletes || [];
          store.ledgerDeletes.push({ where: q._where?.[0], notIn: q._whereNotIn || null });
        }
        return Promise.resolve(1);
      }),
    };

    q.first = jest.fn(async () => {
      if (table === 'scheduled_services') return { id: SERVICE_ID, status: store.serviceStatus };
      // The plan-series read a completing recap freezes (frozenSeriesForCompletion) — a test opts in by
      // seeding store.seriesRow.
      if (table === 'scheduled_services as s') return store.seriesRow;
      // The ledger-sync catalog resolution (name ilike) — a test opts in
      // by seeding store.catalogRow.
      if (table === 'products_catalog') return store.catalogRow;
      // The report identity snapshot's in-trx customer / technician reads —
      // a test opts in by seeding store.customerRow / store.technicianRow.
      if (table === 'customers') return store.customerRow;
      if (table === 'technicians') return store.technicianRow;
      if (table === 'service_records') {
        const latest = store.records[store.records.length - 1];
        return latest
          ? {
            id: latest.id,
            recap_sms_sent_at: latest.recap_sms_sent_at,
            structured_notes: latest.structured_notes || null,
            status: latest.status || null,
            service_id: latest.service_id || null,
            service_type: latest.service_type || null,
            service_line: latest.service_line ?? null,
          }
          : undefined;
      }
      return undefined;
    });

    q.insert = jest.fn((row) => {
      if (table === 'service_records') {
        const id = `rec-${store.records.length + 1}`;
        store.recordInserts = (store.recordInserts || []).concat([row]);
        store.records.push({ id, recap_sms_sent_at: row.recap_sms_sent_at || null, structured_notes: row.structured_notes || null, service_line: row.service_line ?? null, service_data: row.service_data || null });
        return { returning: jest.fn().mockResolvedValue([{ id }]) };
      }
      if (table === 'service_products') {
        store.productInserts = (store.productInserts || 0) + 1;
        const rows = Array.isArray(row) ? row : [row];
        store.productRows = (store.productRows || []).concat(rows);
        // The ledger sync reads the inserted rows back (with ids).
        const returned = rows.map((r, i) => ({
          id: `sp-${(store.productRows || []).length - rows.length + i + 1}`,
          product_name: r.product_name,
          application_rate: r.application_rate ?? null,
          rate_unit: r.rate_unit ?? null,
        }));
        return { returning: jest.fn().mockResolvedValue(returned) };
      }
      return { returning: jest.fn().mockResolvedValue([]) };
    });

    q.update = jest.fn((patch) => {
      if (table === 'property_application_history') {
        store.ledgerUpdates = store.ledgerUpdates || [];
        store.ledgerUpdates.push({
          where: q._where?.[0], notIn: q._whereNotIn || null, whereIn: q._whereIn || null, patch,
        });
      }
      if (table === 'service_records') {
        store.recordUpdates = store.recordUpdates || [];
        store.recordUpdates.push(patch);
        if (store.records.length) {
          const rec = store.records[store.records.length - 1];
          if (Object.prototype.hasOwnProperty.call(patch, 'recap_sms_sent_at')) {
            rec.recap_sms_sent_at = patch.recap_sms_sent_at;
          }
        }
      }
      // Support both `await update(...)` and `update(...).catch(...)` (the
      // claim-release path).
      return Object.assign(Promise.resolve(1), { catch: () => Promise.resolve(1) });
    });

    return q;
  }

  const knex = jest.fn((table) => {
    if (table === 'scheduled_services') {
      const base = tableApi('scheduled_services');
      // loadServiceWithCustomer joins customers and reads the full row.
      base.first = jest.fn(async () => ({ ...CUSTOMER, ...(store.serviceOverrides || {}) }));
      // The in-transaction FOR UPDATE lock re-reads live status.
      base.forUpdate = jest.fn(() => ({
        first: jest.fn(async () => ({
          id: SERVICE_ID,
          status: store.serviceStatus,
          // Lock-time scheduled_date — lets a test simulate a reschedule
          // committing while this submit waited on the lock.
          scheduled_date: store.lockedScheduledDate || CUSTOMER.scheduled_date,
          // Lock-time ownership columns — a test simulates a property /
          // customer / catalog reassignment committing before the lock.
          customer_id: store.lockedCustomerId || CUSTOMER.customer_id,
          service_type: CUSTOMER.service_type,
          property_id: store.lockedPropertyId ?? null,
          service_id: store.lockedCatalogServiceId ?? null,
          ...(store.lockedStamp || {}),
        })),
      }));
      return base;
    }
    return tableApi(table);
  });

  knex.schema = { hasColumn: jest.fn().mockResolvedValue(true) };
  // The atomic guarded snapshot merge passes a raw jsonb expression as the
  // update value; visit-group seams also probe raw (advisory locks).
  knex.raw = jest.fn((sql, bindings) => ({ sql, bindings }));

  knex.transaction = jest.fn(async (cb) => {
    const result = await cb(knex);
    // First successful completion flips live status to terminal, like the
    // real transitionJobStatus would.
    store.serviceStatus = 'completed';
    return result;
  });

  return knex;
}

// The ledger receives two kinds of updates: per-row re-link syncs (carry
// service_product_id) and the deselection retraction sweep.
const syncUpdates = (store) => (store.ledgerUpdates || []).filter((u) => 'service_product_id' in u.patch);
const retractionSweeps = (store) => (store.ledgerUpdates || []).filter((u) => u.patch.retraction_reason === 'recap_deselected');

describe('pest recap idempotency (Codex P1)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('promotes staged photos to the canonical record inside the recap transaction', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(promoteStagedServicePhotos).toHaveBeenCalledWith({
      scheduledServiceId: SERVICE_ID,
      serviceRecordId: 'rec-1',
      knex,
    });
  });

  test('a second submit updates the same record and does not re-text the customer', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);

    const args = {
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    };

    const first = await submitRecap(args);
    const second = await submitRecap(args);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    // Exactly one service_records row across both submits.
    expect(store.records).toHaveLength(1);
    // The text went out exactly once.
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(first.smsSent).toBe(true);
    expect(second.smsSent).toBe(false);
    expect(second.smsError).toBe('duplicate_suppressed');
    // Both reference the same record.
    expect(second.recordId).toBe(first.recordId);
  });

  test('a staff recap rating is stamped as technician-sourced on insert and update (owner ruling 2026-09-24)', async () => {
    const store = {
      serviceStatus: 'scheduled',
      records: [],
      extraRecordCols: { client_pest_rating: {}, client_pest_rating_source: {}, client_pest_rating_at: {} },
    };
    const knex = makeKnex(store);
    const args = {
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: false,
      clientPestRating: 4,
      knex,
    };
    expect((await submitRecap(args)).ok).toBe(true);
    expect(store.recordInserts[0]).toMatchObject({ client_pest_rating: 4, client_pest_rating_source: 'technician' });
    expect(store.recordInserts[0].client_pest_rating_at).toBeInstanceOf(Date);
    expect((await submitRecap({ ...args, clientPestRating: 2 })).ok).toBe(true);
    const ratingPatch = (store.recordUpdates || []).find((patch) => 'client_pest_rating' in patch);
    expect(ratingPatch).toMatchObject({ client_pest_rating: 2, client_pest_rating_source: 'technician' });
  });

  test('a staff recap rating always clears client_pest_rating_defaulted — recap has no first-visit-default concept (owner ruling 2026-09-29)', async () => {
    const store = {
      serviceStatus: 'scheduled',
      records: [],
      extraRecordCols: {
        client_pest_rating: {}, client_pest_rating_source: {}, client_pest_rating_at: {}, client_pest_rating_defaulted: {},
      },
    };
    const knex = makeKnex(store);
    const args = {
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: false,
      clientPestRating: 5,
      knex,
    };
    expect((await submitRecap(args)).ok).toBe(true);
    expect(store.recordInserts[0]).toMatchObject({ client_pest_rating: 5, client_pest_rating_defaulted: false });
    expect((await submitRecap({ ...args, clientPestRating: 3 })).ok).toBe(true);
    const ratingPatch = (store.recordUpdates || []).find((patch) => 'client_pest_rating' in patch);
    expect(ratingPatch).toMatchObject({ client_pest_rating: 3, client_pest_rating_defaulted: false });
  });

  test('with technician rating entry switched off, a recap rating is ignored (follow-up to #4741)', async () => {
    require('../services/technician-activity-rating').loadActivityRatingSettings
      .mockResolvedValueOnce({ entryAllowed: false, enabledServiceLines: ['pest'] });
    const store = {
      serviceStatus: 'scheduled',
      records: [],
      extraRecordCols: { client_pest_rating: {}, client_pest_rating_source: {}, client_pest_rating_at: {} },
    };
    const knex = makeKnex(store);
    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: false,
      clientPestRating: 4,
      knex,
    });
    expect(result.ok).toBe(true);
    expect(store.recordInserts[0]).not.toHaveProperty('client_pest_rating');
    expect(store.recordInserts[0]).not.toHaveProperty('client_pest_rating_source');
  });

  test('a recap-created record freezes the report identity snapshot from in-trx reads (codex P2 #3742)', async () => {
    const store = {
      serviceStatus: 'scheduled',
      records: [],
      customerRow: { first_name: 'Pat', last_name: 'Jones', address_line1: '200 Palm Ave', city: 'Parrish', state: 'FL', zip: '34219', latitude: '27.5', longitude: '-82.5' },
      technicianRow: { name: 'Alex Benson' },
    };
    const knex = makeKnex(store);
    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: false,
      knex,
    });
    expect(result.ok).toBe(true);
    const inserted = JSON.parse(store.records[0].service_data);
    expect(inserted.reportIdentitySnapshot).toMatchObject({
      version: 1,
      serviceTitle: 'Quarterly Pest Control',
      customer: { firstName: 'Pat', lastName: 'Jones' },
      address: { line1: '200 Palm Ave', city: 'Parrish', state: 'FL', zip: '34219' },
      mapCenter: { lat: 27.5, lng: -82.5 },
    });
    // No technician_id on this visit → the leg is omitted, not blanked.
    expect(inserted.reportIdentitySnapshot.technicianName).toBeUndefined();
  });

  // The recap that completes a visit freezes the visit's place in its plan series, as the /complete path does
  // (the returning-customer setup fee rule reads it). A recap on a visit already completed freezes none: the
  // schedule row of today is not the completion's.
  test('a completing recap freezes the plan series; a recap on a visit already completed does not', async () => {
    const seriesRow = { scheduled_date: '2026-08-21', is_recurring: true, recurring_pattern: 'quarterly' };
    const submit = (store) => submitRecap({ serviceId: SERVICE_ID, actorType: 'tech', actorId: 'tech-1', technicianNotes: 'x', products: [], customerRecap: 'Done.', sendSms: false, knex: makeKnex(store) });
    const frozenBy = (store) => JSON.parse(store.records[0].service_data).completedSeries;

    const completing = { serviceStatus: 'scheduled', records: [], seriesRow };
    expect((await submit(completing)).ok).toBe(true);
    expect(frozenBy(completing)).toEqual({ planVisit: true, pattern: 'quarterly', cycleDays: 91 });

    const alreadyCompleted = { serviceStatus: 'completed', records: [], seriesRow };
    expect((await submit(alreadyCompleted)).ok).toBe(true);
    expect(frozenBy(alreadyCompleted)).toBeUndefined();
  });

  test('a recap that completes an existing record freezes facts for RETAINED products too; an already-completed record is left alone (codex #3742 r4)', async () => {
    const CAT_ID = '11111111-1111-4111-8111-111111111111';
    const base = {
      serviceStatus: 'completed',
      priorProductRows: [{ id: 'sp-1', product_id: CAT_ID.toUpperCase(), product_name: 'Termidor' }],
      snapshotCatalogRows: [{ id: CAT_ID, name: 'Termidor', category: 'insecticide', product_type: 'pesticide', epa_reg_number: '7969-210', approved_for_service_report: true }],
      customerRow: { first_name: 'Pat', last_name: 'Jones', address_line1: '200 Palm Ave' },
    };
    const submit = (knex) => submitRecap({ serviceId: SERVICE_ID, actorType: 'tech', actorId: 'tech-1', technicianNotes: 'x', products: [], customerRecap: 'Done.', sendSms: false, knex });
    const snapshotsWritten = (store) => (store.recordUpdates || [])
      .map((u) => (typeof u.service_data === 'string' ? JSON.parse(u.service_data) : null))
      .filter((d) => d && d.reportIdentitySnapshot)
      .map((d) => d.reportIdentitySnapshot);

    // This recap IS the completion (existing row 'incomplete'); a
    // non-authoritative empty submit keeps the recorded product.
    const store = { ...base, records: [{ id: 'rec-old', recap_sms_sent_at: null, status: 'incomplete' }] };
    expect((await submit(makeKnex(store))).ok).toBe(true);
    const [snapshot] = snapshotsWritten(store);
    expect(snapshot.productFacts[CAT_ID]).toMatchObject({ epaRegNumber: '7969-210' });
    expect(snapshot.customer).toEqual({ firstName: 'Pat', lastName: 'Jones' });

    // Same submit against a record that was ALREADY completed: nothing frozen.
    const store2 = { ...base, records: [{ id: 'rec-done', recap_sms_sent_at: null, status: 'completed' }] };
    expect((await submit(makeKnex(store2))).ok).toBe(true);
    expect(snapshotsWritten(store2)).toEqual([]);
  });

  test('a recap that did not text can still send later (complete-now, text-later)', async () => {
    // Pre-existing completed record with a NULL claim (e.g. completed via
    // the heavy /complete path, or a recap saved without texting).
    const store = { serviceStatus: 'completed', records: [{ id: 'rec-old', recap_sms_sent_at: null }] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'admin',
      actorId: null,
      technicianNotes: 'Texting the customer now.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result.ok).toBe(true);
    // Terminal status -> no transition attempted, but the text still sends.
    expect(transitionJobStatus).not.toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(result.smsSent).toBe(true);
    // No duplicate record created.
    expect(store.records).toHaveLength(1);
  });

  test('a recap after a /complete that already texted is suppressed (cross-path double-text)', async () => {
    // The heavy /complete flow already sent its templated completion SMS
    // (structured_notes claim). A recap re-text on top would be the
    // "two different wordings of the same message" customer complaint.
    const store = {
      serviceStatus: 'completed',
      records: [{
        id: 'rec-complete',
        recap_sms_sent_at: null,
        structured_notes: JSON.stringify({
          completionSmsStatus: 'sent',
          sentSmsBody: 'Hi Pat! Your Quarterly Pest Control service is complete.',
        }),
      }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(result.smsSent).toBe(false);
    expect(result.smsError).toBe('completion_sms_already_sent');
    // Still no duplicate record — the recap updates the /complete row.
    expect(store.records).toHaveLength(1);
  });

  test.each([
    ['waits for the last job at the stop', { completionSmsStatus: 'deferred', completionSmsWaitsForStop: true }],
    ['is queued', { completionSmsStatus: 'deferred', completionSmsWaitsForStop: false }],
    ['was sent for another job of the stop', { completionSmsStatus: 'skipped_recap_sms_already_sent', stopTextOnServiceRecordId: 'rec-other' }],
  ])('a recap while the finish text %s is suppressed (stop-text-hold.js)', async (_label, notes) => {
    const store = {
      serviceStatus: 'completed',
      records: [{
        id: 'rec-complete',
        recap_sms_sent_at: null,
        structured_notes: JSON.stringify(notes),
      }],
    };
    const result = await submitRecap({
      serviceId: SERVICE_ID, actorType: 'tech', actorId: 'tech-1', technicianNotes: 'Treated kitchen + garage.',
      products: [], customerRecap: 'Service complete.', sendSms: true, knex: makeKnex(store),
    });
    expect(result.ok).toBe(true);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(result.smsError).toBe('completion_sms_already_sent');
  });

  test('a recap during a fresh in-flight completion SMS is suppressed (sending window)', async () => {
    // /complete writes completionSmsStatus 'sending' before the provider
    // call. A recap landing in that window must not text — the in-flight
    // completion SMS will most likely deliver.
    const store = {
      serviceStatus: 'completed',
      records: [{
        id: 'rec-complete',
        recap_sms_sent_at: null,
        structured_notes: JSON.stringify({
          completionSmsStatus: 'sending',
          completionSmsAttemptedAt: new Date().toISOString(),
        }),
      }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(result.smsSent).toBe(false);
    expect(result.smsError).toBe('completion_sms_already_sent');
  });

  test('a stale completion SMS "sending" claim (crashed mid-send) does not suppress the recap', async () => {
    // Mirrors /complete's own completionSmsSendingFresh guard: a 'sending'
    // older than 10 minutes is treated as retryable, not delivered.
    const store = {
      serviceStatus: 'completed',
      records: [{
        id: 'rec-complete',
        recap_sms_sent_at: null,
        structured_notes: JSON.stringify({
          completionSmsStatus: 'sending',
          completionSmsAttemptedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
        }),
      }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Texting the customer now.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(result.smsSent).toBe(true);
  });

  test('a cancelled visit is rejected — no record, no track-complete, no SMS', async () => {
    const store = { serviceStatus: 'cancelled', records: [] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'admin',
      actorId: null,
      technicianNotes: 'Should not be written.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('service_cancelled');
    // No completed artifacts emitted for a cancelled visit.
    expect(transitionJobStatus).not.toHaveBeenCalled();
    expect(store.records).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a visit with no customer yet is refused with visit_has_no_customer — no transaction, no record, no SMS', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);
    const build = knex.getMockImplementation();
    knex.mockImplementation((table) => {
      const api = build(table);
      if (table === 'scheduled_services') api.first = jest.fn(async () => ({ ...CUSTOMER, customer_id: null }));
      return api;
    });

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'admin',
      actorId: null,
      technicianNotes: 'Should not be written.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result).toEqual({ ok: false, reason: 'visit_has_no_customer' });
    expect(knex.transaction).not.toHaveBeenCalled();
    expect(transitionJobStatus).not.toHaveBeenCalled();
    expect(store.records).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a reschedule committing while the submit waits on the row lock rejects the recap (TOCTOU)', async () => {
    // Pre-lock read sees today's date; by the time the FOR UPDATE lock is
    // acquired, a staff live-reschedule has moved the visit to a future
    // day. The under-lock re-check must reject before any artifact.
    const trackTransitions = require('../services/track-transitions');
    trackTransitions.isFutureScheduledDate.mockImplementation((d) => d === '2099-01-01');
    const store = { serviceStatus: 'scheduled', records: [], lockedScheduledDate: '2099-01-01' };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Should not be written.',
      products: [{ product_name: 'Termidor' }],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('future_scheduled_date');
    expect(transitionJobStatus).not.toHaveBeenCalled();
    expect(store.records).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    trackTransitions.isFutureScheduledDate.mockImplementation(() => false);
  });

  test('re-sending a recap with no products selected preserves recorded chemicals', async () => {
    // Existing completed record (e.g. reopened to re-send the text). The
    // modal starts with no products selected, so the submit carries none.
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      productDeletes: 0,
      productInserts: 0,
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Re-sending the recap.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: true,
      knex,
    });

    expect(result.ok).toBe(true);
    // Empty product submit must NOT touch service_products — history intact.
    expect(store.productDeletes).toBe(0);
    expect(store.productInserts).toBe(0);
  });

  test('re-completing an existing record invalidates its cached report PDF', async () => {
    // The record was already completed (e.g. via the heavy /complete path,
    // which rendered + cached a PDF). Re-running the recap rewrites the
    // technician notes / products the report renders, so the stale cached PDF
    // must be dropped (pdf_storage_key -> null) for a fresh render on next view.
    const store = { serviceStatus: 'completed', records: [{ id: 'rec-old', recap_sms_sent_at: null }] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Re-treated the garage and updated the recap.',
      products: [{ product_name: 'Termidor' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect((store.recordUpdates || []).some((patch) => patch.pdf_storage_key === null)).toBe(true);
  });

  test('an edited rate syncs the compliance ledger row and re-links it (codex P1 r7)', async () => {
    // The visit was previously completed through /complete, which ledgered
    // its applications in property_application_history. The recap replace
    // (delete + insert) SET-NULLs the ledger's service_product_id link, so
    // the sync must re-link the replacement row AND carry the edited rate
    // into the ledger — the DACS export and application-limit caps read
    // the ledger, not service_products.
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-termidor', name: 'Termidor' },
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Corrected the recorded rate.',
      products: [{ product_name: 'Termidor', application_rate: '0.8', rate_unit: 'fl_oz/gal' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    const syncs = syncUpdates(store);
    expect(syncs).toHaveLength(1);
    const { where, patch } = syncs[0];
    expect(where).toEqual({ service_record_id: 'rec-old', product_id: 'cat-termidor' });
    expect(patch.application_rate).toBe(0.8);
    expect(patch.rate_unit).toBe('fl_oz/gal');
    expect(patch.service_product_id).toBe('sp-1');
    // A re-link also clears any prior retraction of this row.
    expect(patch.retracted_at).toBeNull();
    expect(patch.retraction_reason).toBeNull();
  });

  test('a rate-less replacement row re-links the ledger without touching its rate', async () => {
    // Older client / API caller re-submitting with no rate and no prior
    // recorded rate: absence must never erase the ledger's observed value.
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-termidor', name: 'Termidor' },
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'admin',
      actorId: 'admin-1',
      technicianNotes: 'Re-saved without a rate.',
      products: [{ product_name: 'Termidor' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    const syncs = syncUpdates(store);
    expect(syncs).toHaveLength(1);
    const { patch } = syncs[0];
    expect(patch.service_product_id).toBe('sp-1');
    expect(patch).not.toHaveProperty('application_rate');
    expect(patch).not.toHaveProperty('rate_unit');
  });

  test('a submitted catalog id is validated, persisted, and keys the ledger exactly (codex P1 r9)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-exact' },
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Exact catalog identity.',
      products: [{ product_id: 'cat-exact', product_name: 'Advion Cockroach Gel', application_rate: '0.5', rate_unit: 'g/spot', rate_confirmed: true }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // The validated id lands on the service_products row (exact-ID path in
    // the FDACS writer) and keys the ledger sync — no name-pattern match.
    expect(store.productRows[0].product_id).toBe('cat-exact');
    const syncs = syncUpdates(store);
    expect(syncs).toHaveLength(1);
    expect(syncs[0].where).toEqual({ service_record_id: 'rec-old', product_id: 'cat-exact' });
  });

  test('recap metadata binds to the validated catalog row, not caller-supplied fields (codex P1 r10)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: {
        id: 'cat-exact', name: 'Advion Cockroach Gel Bait', category: 'Bait',
        active_ingredient: 'Indoxacarb', moa_group: '22A', application_method: 'bait_placement',
      },
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Stale caller metadata.',
      products: [{ product_id: 'cat-exact', product_name: 'Advion Cockroach Gel', product_category: 'Wrong', active_ingredient: 'Wrong AI', rate_confirmed: true }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    const row = store.productRows[0];
    expect(row.product_name).toBe('Advion Cockroach Gel Bait');
    expect(row.product_category).toBe('Bait');
    expect(row.active_ingredient).toBe('Indoxacarb');
    expect(row.moa_group).toBe('22A');
    expect(row.application_method).toBe('bait_placement');
  });

  test('a CONFIRMED cleared rate is not restored and clears the ledger rate (codex P1 r9)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-termidor', name: 'Termidor' },
      // Prior recorded rate that a legacy omission WOULD restore.
      priorProductRows: [{ product_name: 'Termidor', application_rate: 0.8, rate_unit: 'fl_oz/gal' }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Cleared a wrong rate.',
      products: [{ product_name: 'Termidor', rate_confirmed: true }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // The deliberate clear survives: no prior-rate restore on the row…
    expect(store.productRows[0].application_rate).toBeUndefined();
    // …and the ledger rate is cleared with it (still re-linked).
    const syncs = syncUpdates(store);
    expect(syncs).toHaveLength(1);
    expect(syncs[0].patch).toEqual({
      service_product_id: 'sp-1', retracted_at: null, retraction_reason: null,
      application_rate: null, rate_unit: null,
    });
  });

  test('deselected products are retracted from the ledger (codex P1 r9)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-a', name: 'Product A' },
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Reselected only product A.',
      products: [{ product_name: 'Product A', application_rate: '1', rate_unit: 'oz', rate_confirmed: true }],
      productsConfirmed: true,
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // Null-linked ledger rows for catalog products NOT in the replacement
    // set are RETRACTED — never deleted (append-safe ledger, codex P1
    // r10) — in the same trx. Product-less legacy rows survive via the
    // whereNotNull guard.
    expect(store.ledgerDeletes || []).toHaveLength(0);
    const sweeps = retractionSweeps(store);
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0].where).toEqual({ service_record_id: 'rec-old' });
    expect(sweeps[0].notIn).toEqual({ col: 'product_id', vals: ['cat-a'] });
    expect(sweeps[0].patch.retracted_at).toBeInstanceOf(Date);
  });

  test('a submitted catalog id that does not resolve is REJECTED, not name-matched (codex P1 r11)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: undefined, // the id resolves to nothing
    };
    const knex = makeKnex(store);

    await expect(submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Stale id.',
      products: [{ product_id: 'gone-id', product_name: 'Ghost Product', rate_confirmed: true }],
      sendSms: false,
      knex,
    })).rejects.toThrow('Product not found: gone-id');
    // The trx rolled back — nothing was replaced.
    expect(store.productInserts || 0).toBe(0);
  });

  test('an unsupported rate unit is rejected before it reaches the ledger (codex P1 r11)', async () => {
    const store = { serviceStatus: 'completed', records: [{ id: 'rec-old', recap_sms_sent_at: null }] };
    const knex = makeKnex(store);

    await expect(submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Typo unit.',
      products: [{ product_name: 'Termidor', application_rate: '4', rate_unit: 'fl-oz/gallon', rate_confirmed: true }],
      sendSms: false,
      knex,
    })).rejects.toThrow('Invalid product unit for Termidor');
    expect(store.productInserts || 0).toBe(0);
  });

  test('a CONFIRMED empty set clears recorded products and retracts their ledger rows (codex P1 r11)', async () => {
    const { createComplianceRecords } = require('../services/compliance');
    const store = { serviceStatus: 'completed', records: [{ id: 'rec-old', recap_sms_sent_at: null }] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Deselected everything.',
      products: [],
      productsConfirmed: true,
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // The replace ran: rows deleted, nothing inserted, every attributable
    // ledger row swept into retraction (no whereNotIn — nothing linked).
    expect(store.productDeletes).toBe(1);
    expect(store.productInserts || 0).toBe(0);
    const sweeps = retractionSweeps(store);
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0].notIn).toBeNull();
    expect(createComplianceRecords).not.toHaveBeenCalled();
  });

  test('an UNCONFIRMED partial submit replaces only the named rows and never retracts (codex P1 r12)', async () => {
    // A recorded product missing from the active catalog flips
    // productsConfirmed off in the modal; resubmitting the representable
    // subset must not delete the unmatched row or retract its ledger row.
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-a' },
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Partial resubmit.',
      products: [{ product_name: 'Product A', application_rate: '1', rate_unit: 'oz', rate_confirmed: true }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // The delete was scoped to the submitted names — unmatched rows survive.
    expect(store.productDeleteScopes).toEqual([{ partial: true, names: [['product a']] }]);
    // And no retraction sweep ran: absence from an unconfirmed set proves nothing.
    expect(retractionSweeps(store)).toHaveLength(0);
  });

  test('a same-name replacement re-adopts a product-less legacy ledger row (codex P1 r14)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: undefined, // no catalog match -> no identified-row sync
      legacyLedgerRows: [{ ledger_id: 'led-1', product_name: 'Termidor' }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Legacy row adoption.',
      products: [{ product_name: 'Termidor', application_rate: '0.8', rate_unit: 'fl_oz/gal', rate_confirmed: true }],
      productsConfirmed: true,
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    const adoption = (store.ledgerUpdates || []).find((u) => u.where && u.where.id === 'led-1');
    expect(adoption).toBeDefined();
    expect(adoption.patch.service_product_id).toBe('sp-1');
    expect(adoption.patch.application_rate).toBe(0.8);
    // Adopted, so the leftover retraction never targets it.
    expect((store.ledgerUpdates || []).filter((u) => u.whereIn)).toHaveLength(0);
  });

  test('an authoritative clear retracts captured product-less legacy rows (codex P1 r14)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      legacyLedgerRows: [{ ledger_id: 'led-1', product_name: 'Old Legacy Product' }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Cleared everything, legacy row included.',
      products: [],
      productsConfirmed: true,
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // The sweep can't reach a null-product row — the captured-id pass must.
    const leftover = (store.ledgerUpdates || []).find((u) => u.whereIn);
    expect(leftover).toBeDefined();
    expect(leftover.whereIn).toEqual({ col: 'id', vals: ['led-1'] });
    expect(leftover.patch.retraction_reason).toBe('recap_deselected');
  });

  test('an authoritative set preserves NAMED unrepresentable rows and clears the rest (codex P1 r16)', async () => {
    // Mixed record: one product the picker could not represent (named in
    // productsPreserve) + visible products. Deselecting a visible product
    // must clear it — only the named rows survive the replace.
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-c' },
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Kept C, deselected B; Ghost preserved.',
      products: [{ product_name: 'Product C', application_rate: '1', rate_unit: 'oz', rate_confirmed: true }],
      productsConfirmed: true,
      productsPreserve: ['Ghost Product'],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // The delete excluded ONLY the preserved names — deselected visible
    // rows (Product B) are cleared with everything else.
    expect(store.productDeleteScopes).toEqual([{ partial: true, names: [['ghost product']] }]);
    // The set is authoritative, so the retraction sweep still runs.
    expect(retractionSweeps(store)).toHaveLength(1);
  });

  test('a renamed product restores its prior rate by catalog id (codex P2 r17)', async () => {
    // The catalog row was renamed since the visit; the modal matched by
    // stable id and submits the NEW name with no rate. The prior recorded
    // rate can only be found through product_id — the recorded row still
    // carries the old name.
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-x', name: 'New Name' },
      priorProductRows: [{ product_name: 'Old Name', application_rate: 0.7, rate_unit: 'oz', product_id: 'cat-x' }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Renamed product resubmit.',
      products: [{ product_id: 'cat-x', product_name: 'New Name' }],
      productsConfirmed: true,
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(store.productRows[0].application_rate).toBe(0.7);
    expect(store.productRows[0].rate_unit).toBe('oz');
  });

  test('a preserved product\'s orphaned ledger row is re-linked, not swept (codex P1 r17)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: { id: 'cat-c' },
      // The surviving preserved row an earlier replace left with an
      // orphaned identified ledger row.
      priorProductRows: [{ id: 'sp-ghost', product_name: 'Ghost Product', product_id: 'cat-ghost' }],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Preserved ghost, kept C.',
      products: [{ product_id: 'cat-c', product_name: 'Product C', application_rate: '1', rate_unit: 'oz', rate_confirmed: true }],
      productsConfirmed: true,
      productsPreserve: ['Ghost Product'],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    // The orphaned identified row is re-linked to the surviving source row…
    const relink = (store.ledgerUpdates || []).find(
      (u) => u.where && u.where.product_id === 'cat-ghost',
    );
    expect(relink).toBeDefined();
    expect(relink.patch).toEqual({ service_product_id: 'sp-ghost' });
    // …and its catalog id is excluded from the retraction sweep.
    const sweeps = retractionSweeps(store);
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0].notIn.vals).toEqual(['cat-c', 'cat-ghost']);
  });

  test('an UNCONFIRMED empty set still preserves recorded products (legacy resend)', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      productDeletes: 0,
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Resend only.',
      products: [],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(store.productDeletes).toBe(0);
    expect(retractionSweeps(store)).toHaveLength(0);
  });

  test('a fresh recap completion runs the FDACS writer so its applications get ledgered (codex P1 r8)', async () => {
    // No prior /complete: there are no ledger rows for the sync UPDATE to
    // hit, so the recap must invoke the shared idempotent writer or the
    // application never reaches the FDACS ledger / application-limit caps.
    const { createComplianceRecords } = require('../services/compliance');
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'First-time recap completion.',
      products: [{ product_name: 'Termidor', application_rate: '0.8', rate_unit: 'fl_oz/gal' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(createComplianceRecords).toHaveBeenCalledTimes(1);
    expect(createComplianceRecords).toHaveBeenCalledWith(result.recordId, { trx: knex });
  });

  test('an empty product submit does not invoke the FDACS writer', async () => {
    const { createComplianceRecords } = require('../services/compliance');
    const store = { serviceStatus: 'completed', records: [{ id: 'rec-old', recap_sms_sent_at: null }] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Re-send only.',
      products: [],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(createComplianceRecords).not.toHaveBeenCalled();
  });

  test('a product with no catalog match skips the ledger sync', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-old', recap_sms_sent_at: null }],
      catalogRow: undefined,
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Unmatched product.',
      products: [{ product_name: 'One-off borrowed product', application_rate: '2', rate_unit: 'oz' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(syncUpdates(store)).toHaveLength(0);
  });

  test('a brand-new recap record issues no pdf cache invalidation (nothing cached yet)', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'First visit.',
      products: [{ product_name: 'Termidor' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    const updates = store.recordUpdates || [];
    expect(updates.some((patch) => patch && Object.prototype.hasOwnProperty.call(patch, 'pdf_storage_key'))).toBe(false);
  });

  // Recap rates are TECHNICIAN-CONFIRMED (codex P1, PR #3419 r5): the modal
  // collects the rate in an editable prefilled field; the server records
  // only a submitted rate, preserves a previously recorded one when a
  // re-submit omits it, and never writes a catalog default as observed.
  test('a submitted rate is recorded as the applied rate', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Baited kitchen and bath.',
      products: [{ product_name: 'Advion Ant Bait Gel', application_rate: 0.5, rate_unit: 'g/spot' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(store.productRows).toHaveLength(1);
    expect(store.productRows[0].application_rate).toBe(0.5);
    expect(store.productRows[0].rate_unit).toBe('g/spot');
  });

  test('a rate-less re-submit preserves the rate recorded on the visit', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-1', recap_sms_sent_at: null }],
      priorProductRows: [
        { product_name: 'Advion Ant Bait Gel', application_rate: 0.5, rate_unit: 'g/spot' },
      ],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Re-sent recap.',
      products: [{ product_name: 'Advion Ant Bait Gel' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(store.productRows).toHaveLength(1);
    expect(store.productRows[0].application_rate).toBe(0.5);
    expect(store.productRows[0].rate_unit).toBe('g/spot');
  });

  test('a submitted rate outranks the previously recorded one', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{ id: 'rec-1', recap_sms_sent_at: null }],
      priorProductRows: [
        { product_name: 'Advion Ant Bait Gel', application_rate: 0.5, rate_unit: 'g/spot' },
      ],
    };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Corrected the applied rate.',
      products: [{ product_name: 'Advion Ant Bait Gel', application_rate: 0.7, rate_unit: 'g/spot' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(store.productRows[0].application_rate).toBe(0.7);
  });

  test('no submitted rate and no prior record keeps a null rate — a catalog default is never fabricated', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Foam application.',
      products: [{ product_name: 'Termidor Foam' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(store.productRows[0].application_rate).toBeUndefined();
    expect(store.productRows[0].rate_unit).toBeUndefined();
  });

  test('a zero/invalid submitted rate is not recorded', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);

    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Cleared the rate field.',
      products: [{ product_name: 'Advion Ant Bait Gel', application_rate: 0, rate_unit: 'g/spot' }],
      sendSms: false,
      knex,
    });

    expect(result.ok).toBe(true);
    expect(store.productRows[0].application_rate).toBeUndefined();
    expect(store.productRows[0].rate_unit).toBeUndefined();
  });
});

describe('pest-recap: closeout requirements freeze wiring', () => {
  const { submitRecap: submit } = require('../services/pest-recap');
  const baseArgs = (knex) => ({
    serviceId: SERVICE_ID,
    actorType: 'tech',
    actorId: 'tech-1',
    technicianNotes: 'Treated.',
    products: [],
    customerRecap: 'Service complete.',
    sendSms: false,
    knex,
  });

  beforeEach(() => jest.clearAllMocks());

  test('a recap-created record freezes the requirements snapshot', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const result = await submit(baseArgs(makeKnex(store)));
    expect(result.ok).toBe(true);
    expect(store.records).toHaveLength(1);
    const notes = JSON.parse(store.records[0].structured_notes);
    expect(notes.closeoutRequirements).toMatchObject({
      v: 1,
      frozenAt: '2026-08-31T12:00:00.000Z',
      source: 'manual',
      requiredPhotoCount: 2,
    });
  });

  test('a re-recap of a pre-freeze record fills the snapshot, preserving existing keys', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{
        id: 'rec-old',
        recap_sms_sent_at: null,
        structured_notes: JSON.stringify({ visitOutcome: 'performed' }),
      }],
    };
    const result = await submit(baseArgs(makeKnex(store)));
    expect(result.ok).toBe(true);
    // ATOMIC guarded jsonb key merge (GH codex r2 P1) — never a
    // whole-column rewrite that could erase a concurrent writer's keys.
    const patch = (store.recordUpdates || []).find((p) => p.structured_notes);
    expect(patch).toBeTruthy();
    expect(patch.structured_notes.sql).toContain("jsonb_build_object('closeoutRequirements'");
    expect(JSON.parse(patch.structured_notes.bindings[0])).toMatchObject({ frozenAt: '2026-08-31T12:00:00.000Z' });
  });

  test('an existing freeze (e.g. from /complete) is NEVER overwritten', async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{
        id: 'rec-frozen',
        recap_sms_sent_at: null,
        structured_notes: JSON.stringify({
          closeoutRequirements: { requiresServiceReport: true, requiredPhotoCount: 0, frozenAt: 'ORIGINAL' },
        }),
      }],
    };
    const result = await submit(baseArgs(makeKnex(store)));
    expect(result.ok).toBe(true);
    expect((store.recordUpdates || []).some((p) => p.structured_notes)).toBe(false);
  });
});

describe('pest-recap: freeze identity (GH codex r2 P2)', () => {
  const { submitRecap: submit } = require('../services/pest-recap');
  const { resolveCloseoutRequirementsSnapshotForCompletion } = require('../services/service-closeout-requirements');
  const baseArgs = (knex) => ({
    serviceId: SERVICE_ID, actorType: 'tech', actorId: 'tech-1',
    technicianNotes: 'Treated.', products: [], customerRecap: 'Service complete.',
    sendSms: false, knex,
  });

  beforeEach(() => jest.clearAllMocks());

  test("a re-recap of a COMPLETED record freezes the record's historical identity, not the repointed scheduled row", async () => {
    const store = {
      serviceStatus: 'completed',
      records: [{
        id: 'rec-old',
        recap_sms_sent_at: null,
        structured_notes: JSON.stringify({ visitOutcome: 'performed' }),
        status: 'completed',
        service_id: 'cat-historical',
        service_type: 'WDO Inspection Service',
      }],
    };
    const result = await submit(baseArgs(makeKnex(store)));
    expect(result.ok).toBe(true);
    expect(resolveCloseoutRequirementsSnapshotForCompletion).toHaveBeenCalledWith(expect.objectContaining({
      catalogServiceId: 'cat-historical',
      serviceType: 'WDO Inspection Service',
    }));
  });

  test('a recap that IS the completion freezes the locked visit identity (no prior record)', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const result = await submit(baseArgs(makeKnex(store)));
    expect(result.ok).toBe(true);
    // No completed record ⇒ the locked/scheduled row's identity decides
    // (the harness's lock read carries no service fields, so both null —
    // the point pinned is that it did NOT come from a record).
    expect(resolveCloseoutRequirementsSnapshotForCompletion).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: SERVICE_ID,
    }));
  });
  test('the inserted record freezes its report line (column-guarded, same detection the readers fall back to)', async () => {
    const store = { serviceStatus: 'scheduled', records: [] };
    const knex = makeKnex(store);
    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Treated kitchen + garage.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: false,
      knex,
    });
    expect(result.ok).toBe(true);
    expect(store.records).toHaveLength(1);
    expect(store.records[0].service_line).toBe('pest'); // 'Quarterly Pest Control' → pest line
  });

  test('a re-completion of a record with no line fills it (and leaves a stamped one alone)', async () => {
    const store = { serviceStatus: 'scheduled', records: [{ id: 'rec-old', recap_sms_sent_at: null, structured_notes: null, service_type: 'Lawn Care Visit', service_line: null }] };
    const knex = makeKnex(store);
    const args = { serviceId: SERVICE_ID, actorType: 'tech', actorId: 'tech-1', technicianNotes: 'Done.', products: [], customerRecap: 'Service complete.', sendSms: false, knex };
    expect((await submitRecap(args)).ok).toBe(true);
    expect(store.recordUpdates.some((u) => u.service_line === 'lawn')).toBe(true); // the RECORD's own identity, not the visit label
    store.records[0].service_line = 'lawn';
    store.recordUpdates = [];
    expect((await submitRecap(args)).ok).toBe(true);
    expect(store.recordUpdates.some((u) => Object.prototype.hasOwnProperty.call(u, 'service_line'))).toBe(false);
  });
});

describe('recap ownership identity under the lock (codex P1 #4249)', () => {
  beforeEach(() => jest.clearAllMocks());
  const identity = {
    customerId: 'cust-1', propertyId: 'property-a', catalogServiceId: 'cat-1',
    serviceType: 'Quarterly Pest Control', scheduledDate: '2026-05-29',
    address: { line1: '200 Palm Ave', line2: null, city: 'Parrish', state: 'FL', zip: '34219' },
    isCallback: false,
  };
  const customerRow = { first_name: 'Pat', last_name: 'Jones', address_line1: '200 Palm Ave', city: 'Parrish', state: 'FL', zip: '34219' };
  const submit = (store, expectedVisit) => submitRecap({
    serviceId: SERVICE_ID, actorType: 'tech', actorId: 'tech-1', technicianNotes: 'Treated.',
    products: [{ product_name: 'Termidor' }], customerRecap: 'Service complete.', sendSms: false, expectedVisit, knex: makeKnex(store),
  });

  test('a matching identity completes the visit', async () => {
    const store = { serviceStatus: 'scheduled', records: [], customerRow, lockedPropertyId: 'property-a', lockedCatalogServiceId: 'cat-1' };
    const result = await submit(store, identity);
    expect(result.ok).toBe(true);
    expect(store.records).toHaveLength(1);
  });

  test.each([
    ['property', { lockedPropertyId: 'property-b' }],
    ['customer', { lockedCustomerId: 'cust-2' }],
    ['catalog service', { lockedCatalogServiceId: 'cat-2' }],
    ['service type', { lockedStamp: { service_type: 'Mosquito Control' } }],
    ['scheduled date', { lockedScheduledDate: '2026-05-30' }],
    ['stamped address', { lockedStamp: { service_address_line1: '300 Palm Ave', service_address_city: 'Parrish', service_address_state: 'FL', service_address_zip: '34219' } }],
    // The Fast Complete report flow's pay link and review ask follow it.
    ['free-callback', { lockedStamp: { is_callback: true } }],
  ])('a %s reassignment committing before the lock rejects the recap without writing', async (_label, lockedChange) => {
    const store = { serviceStatus: 'scheduled', records: [], customerRow, lockedPropertyId: 'property-a', lockedCatalogServiceId: 'cat-1', ...lockedChange };
    const result = await submit(store, identity);
    expect(result).toEqual({ ok: false, reason: 'visit_identity_changed' });
    expect(store.records).toHaveLength(0);
    expect(transitionJobStatus).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a legacy submit without an expected identity keeps the previous behavior', async () => {
    const store = { serviceStatus: 'scheduled', records: [], customerRow, lockedPropertyId: 'property-b' };
    expect((await submit(store, undefined)).ok).toBe(true);
  });
});

describe('pest-recap: pg Date scheduled_date normalization', () => {
  test.each([
    ['UTC midnight Date', new Date('2026-05-29T00:00:00.000Z')],
    ['ET midnight Date', new Date('2026-05-29T05:00:00.000Z')],
  ])('normalizes %s to YYYY-MM-DD for service_records.service_date', async (_label, scheduledDate) => {
    const store = {
      serviceStatus: 'scheduled',
      records: [],
      serviceOverrides: { scheduled_date: scheduledDate },
    };
    const result = await submitRecap({
      serviceId: SERVICE_ID,
      actorType: 'tech',
      actorId: 'tech-1',
      technicianNotes: 'Perimeter treatment complete.',
      products: [],
      customerRecap: 'Service complete.',
      sendSms: false,
      knex: makeKnex(store),
    });
    expect(result.ok).toBe(true);
    expect(store.recordInserts).toHaveLength(1);
    expect(store.recordInserts[0].service_date).toBe('2026-05-29');
  });
});
