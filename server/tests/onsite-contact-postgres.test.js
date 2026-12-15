'use strict';

/**
 * Real-PostgreSQL integration + phone-leak canary + zero-text-on-save guard tests
 * for PR 1a (`visit_onsite_contacts`).
 */
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(60000);

const http = require('node:http');
const express = require('express');
const crypto = require('node:crypto');

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const mockSendCustomerMessage = jest.fn(async () => ({
  sent: true,
  deliveryOutcome: 'accepted',
  providerMessageId: 'SM00000000000000000000000000000001',
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'),
  sendCustomerMessage: (...args) => mockSendCustomerMessage(...args),
}));

let mockAuthUser = { technicianId: null, techRole: 'admin' };
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = mockAuthUser.technicianId;
    req.techRole = mockAuthUser.techRole;
    req.technician = { id: mockAuthUser.technicianId, role: mockAuthUser.techRole, name: 'Test Staff' };
    next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const db = require('../models/db');
const onsite = require('../services/onsite-contact');
const conversations = require('../services/conversations');
const { etDateString } = require('../utils/datetime-et');

const runDigits = String(Math.floor(10000 + Math.random() * 89999));
const CANARY_KEY = `941${runDigits}74`;
const CANARY_E164 = `+1${CANARY_KEY}`;
const CANARY_LAST4 = `${runDigits.slice(-2)}74`;
const CUSTOMER_PHONE = `+1941${runDigits}11`;
const VISIT_DATE = etDateString(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));

const describePg = SKIP ? describe.skip : describe;

describePg('visit_onsite_contacts on real PostgreSQL', () => {
  let server;
  let baseUrl;
  let customerId;
  let mergedLoserCustomerId = null;
  let sharedPhoneCustomerId = null;
  let suppressionInserted = false;
  let techId;
  const createdVisitIds = [];
  const createdConversationIds = [];

  async function reqJson(method, path, body = undefined) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/schedule', require('../routes/admin-schedule'));
    app.use('/api/admin/dispatch', require('../routes/admin-dispatch'));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    createdVisitIds.length = 0;
    createdConversationIds.length = 0;
    mergedLoserCustomerId = null;
    sharedPhoneCustomerId = null;
    suppressionInserted = false;

    const [tech] = await db('technicians').insert({
      name: `Canary Tech ${runDigits}`,
      email: `canary-tech-${runDigits}-${crypto.randomUUID().slice(0, 6)}@test.invalid`,
      phone: `+1941${runDigits}22`,
      role: 'technician',
      active: true,
      employment_status: 'active',
      field_dispatchable: true,
    }).returning('id');
    techId = tech.id;

    const [cust] = await db('customers').insert({
      first_name: 'Anthony',
      last_name: `Buyer${runDigits}`,
      phone: CUSTOMER_PHONE,
      email: `buyer-${runDigits}-${crypto.randomUUID().slice(0, 6)}@test.invalid`,
      address_line1: '8009 Bounty Ln',
      city: 'Bradenton',
      state: 'FL',
      zip: '34211',
      active: true,
    }).returning('id');
    customerId = cust.id;
    mockAuthUser = { technicianId: techId, techRole: 'admin' };
  });

  afterEach(async () => {
    if (suppressionInserted) {
      await db('messaging_suppression').where({ phone: CANARY_E164 }).del().catch(() => {});
    }
    await db('service_contact_notification_prefs').where({ customer_id: customerId }).del().catch(() => {});
    await db('recipient_optin').where({ customer_id: customerId }).del().catch(() => {});
    await db('customer_reminder_contacts').where({ customer_id: customerId }).del().catch(() => {});
    if (createdConversationIds.length) {
      await db('conversations').whereIn('id', createdConversationIds).del().catch(() => {});
    }
    if (sharedPhoneCustomerId) {
      await db('conversations').where({ customer_id: sharedPhoneCustomerId }).del().catch(() => {});
      await db('customers').where({ id: sharedPhoneCustomerId }).del().catch(() => {});
    }
    if (mergedLoserCustomerId) {
      await db('customer_merge_journal').where({ loser_customer_id: mergedLoserCustomerId }).del().catch(() => {});
      await db('customer_reminder_contacts').where({ customer_id: mergedLoserCustomerId }).del().catch(() => {});
      await db('customers').where({ id: mergedLoserCustomerId }).del().catch(() => {});
    }
    if (createdVisitIds.length) {
      await db('scheduled_services').whereIn('id', createdVisitIds).del().catch(() => {});
    }
    if (customerId) {
      await db('scheduled_services').where({ customer_id: customerId }).del().catch(() => {});
      await db('customers').where({ id: customerId }).del().catch(() => {});
    }
    if (techId) {
      await db('technicians').where({ id: techId }).del().catch(() => {});
    }
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  });

  test('storage lifecycle, ON DELETE CASCADE, replacement copy, and real SQL opt-out parity', async () => {
    const [v1] = await db('scheduled_services').insert({
      customer_id: customerId,
      technician_id: techId,
      scheduled_date: VISIT_DATE,
      window_start: '09:00',
      window_end: '10:00',
      service_type: 'Rodent Inspection',
      status: 'pending',
    }).returning('id');
    const [v2] = await db('scheduled_services').insert({
      customer_id: customerId,
      technician_id: techId,
      scheduled_date: VISIT_DATE,
      window_start: '11:00',
      window_end: '12:00',
      service_type: 'Rodent Inspection',
      status: 'pending',
    }).returning('id');
    createdVisitIds.push(v1.id, v2.id);

    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Chris Carter', phone: CANARY_E164, role: 'listing_agent' },
      { customerPhone: CUSTOMER_PHONE },
    );
    expect(parsed.action).toBe('set');

    await db.transaction(async (trx) => {
      await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: v1.id, parsed, updatedBy: techId });
      await onsite.copyOnSiteContactForReplacement(trx, { fromVisitId: v1.id, toVisitId: v2.id, updatedBy: techId });
    });

    // Clean phone: both badge and server refusal agree false
    expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId, conn: db, strict: true })).toBe(false);
    const adminClean = await onsite.loadOnSiteContactsByVisitIds(db, [{ id: v1.id, customer_id: customerId }], { includePhone: true });
    expect(adminClean.get(v1.id)?.smsOptedOut).toBe(false);

    // Active global suppression: both badge and server refusal agree true
    await db('messaging_suppression').insert({
      phone: CANARY_E164, reason: 'opt_out_keyword', source: 'test', active: true,
    });
    suppressionInserted = true;
    expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId, conn: db, strict: true })).toBe(true);
    const adminBlocked = await onsite.loadOnSiteContactsByVisitIds(db, [{ id: v1.id, customer_id: customerId }], { includePhone: true });
    expect(adminBlocked.get(v1.id)?.smsOptedOut).toBe(true);
    await db('messaging_suppression').where({ phone: CANARY_E164 }).del();
    suppressionInserted = false;

    // service_contact_notification_prefs.sms_enabled = false blocks both badge and sender
    await db('service_contact_notification_prefs').insert({
      customer_id: customerId, phone_key: CANARY_KEY, sms_enabled: false,
    });
    expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId, conn: db, strict: true })).toBe(true);
    const adminPrefBlocked = await onsite.loadOnSiteContactsByVisitIds(db, [{ id: v1.id, customer_id: customerId }], { includePhone: true });
    expect(adminPrefBlocked.get(v1.id)?.smsOptedOut).toBe(true);
    await db('service_contact_notification_prefs').where({ customer_id: customerId, phone_key: CANARY_KEY }).del();

    // Inherited reminder stop from a merged-away customer record blocks both badge and sender
    const [loser] = await db('customers').insert({
      first_name: 'Old',
      last_name: `Profile${runDigits}`,
      phone: `+1941${runDigits}33`,
      active: false,
    }).returning('id');
    mergedLoserCustomerId = loser.id;
    await db('customer_reminder_contacts').insert({
      customer_id: mergedLoserCustomerId,
      phone_key: CANARY_KEY,
      phone_e164: CANARY_E164,
      consent_version: 'test',
      texts_stopped_at: new Date(),
    });
    await db('customer_merge_journal').insert({
      winner_customer_id: customerId,
      loser_customer_id: mergedLoserCustomerId,
      loser_snapshot: JSON.stringify({}),
      tier: 'manual',
      performed_by: 'test',
    });
    expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId, conn: db, strict: true })).toBe(true);
    const adminInheritedBlocked = await onsite.loadOnSiteContactsByVisitIds(db, [{ id: v1.id, customer_id: customerId }], { includePhone: true });
    expect(adminInheritedBlocked.get(v1.id)?.smsOptedOut).toBe(true);

    // ON DELETE CASCADE cleans up visit_onsite_contacts when visit is deleted
    await db('scheduled_services').where({ id: v1.id }).del();
    const afterCascade = await db('visit_onsite_contacts').where({ scheduled_service_id: v1.id }).first();
    expect(afterCascade).toBeUndefined();
    const keptOnReplacement = await db('visit_onsite_contacts').where({ scheduled_service_id: v2.id }).first();
    expect(keptOnReplacement?.phone_e164).toBe(CANARY_E164);
  });

  test('phone-leak canary: technician-reachable schedule and dispatch endpoints NEVER expose raw digits', async () => {
    const [visit] = await db('scheduled_services').insert({
      customer_id: customerId,
      technician_id: techId,
      scheduled_date: VISIT_DATE,
      window_start: '10:00',
      window_end: '11:00',
      service_type: 'Rodent Inspection',
      status: 'confirmed',
    }).returning('id');
    createdVisitIds.push(visit.id);

    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Chris Carter', phone: CANARY_E164, role: 'listing_agent' },
      { customerPhone: CUSTOMER_PHONE },
    );
    await db.transaction(async (trx) => {
      await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: visit.id, parsed, updatedBy: techId });
    });

    // Technician role across every tech-reachable feed
    mockAuthUser = { technicianId: techId, techRole: 'technician' };
    const dayTech = await reqJson('GET', `/api/admin/schedule?date=${VISIT_DATE}`);
    expect(dayTech.status).toBe(200);
    const dayTechJson = JSON.stringify(dayTech.body);
    expect(dayTechJson).not.toContain(CANARY_KEY);
    expect(dayTechJson).not.toContain(CANARY_LAST4);
    const dayRow = (dayTech.body.services || []).find((s) => s.id === visit.id);
    expect(dayRow?.onSiteContact).toEqual({
      name: 'Chris Carter',
      role: 'listing_agent',
      roleLabel: 'Listing agent',
    });

    const weekTech = await reqJson('GET', `/api/admin/schedule/week?start=${VISIT_DATE}`);
    expect(weekTech.status).toBe(200);
    expect(JSON.stringify(weekTech.body)).not.toContain(CANARY_KEY);
    expect(JSON.stringify(weekTech.body)).not.toContain(CANARY_LAST4);

    const dispatchTech = await reqJson('GET', `/api/admin/dispatch/${VISIT_DATE}`);
    expect(dispatchTech.status).toBe(200);
    expect(JSON.stringify(dispatchTech.body)).not.toContain(CANARY_KEY);
    expect(JSON.stringify(dispatchTech.body)).not.toContain(CANARY_LAST4);

    // Admin role sees full phone + opt-out state across day feed and JobDrawer hydration
    mockAuthUser = { technicianId: techId, techRole: 'admin' };
    const dayAdmin = await reqJson('GET', `/api/admin/schedule?date=${VISIT_DATE}`);
    const adminRow = (dayAdmin.body.services || []).find((s) => s.id === visit.id);
    expect(adminRow?.onSiteContact).toMatchObject({
      name: 'Chris Carter',
      role: 'listing_agent',
      roleLabel: 'Listing agent',
      phone: CANARY_E164,
      smsOptedOut: false,
    });

    const jobAdmin = await reqJson('GET', `/api/admin/dispatch/jobs/${visit.id}`);
    expect(jobAdmin.status).toBe(200);
    expect(jobAdmin.body.on_site_contact).toMatchObject({
      name: 'Chris Carter',
      phone: CANARY_E164,
      smsOptedOut: false,
    });
  });

  test('update-details saves/clears on-site contact with ZERO texts sent to buyer or on-site contact', async () => {
    const [visit] = await db('scheduled_services').insert({
      customer_id: customerId,
      technician_id: techId,
      scheduled_date: VISIT_DATE,
      window_start: '13:00',
      window_end: '14:00',
      service_type: 'Rodent Inspection',
      status: 'pending',
    }).returning('id');
    createdVisitIds.push(visit.id);

    mockAuthUser = { technicianId: techId, techRole: 'admin' };
    const saveRes = await reqJson('PUT', `/api/admin/schedule/${visit.id}/update-details`, {
      onSiteContact: { name: 'Chris Carter', phone: CANARY_E164, role: 'listing_agent' },
    });
    expect(saveRes.status).toBe(200);
    const stored = await db('visit_onsite_contacts').where({ scheduled_service_id: visit.id }).first();
    expect(stored).toMatchObject({ name: 'Chris Carter', phone_e164: CANARY_E164, role: 'listing_agent' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    // Omitting onSiteContact on an unrelated edit preserves the stored row
    const noteRes = await reqJson('PUT', `/api/admin/schedule/${visit.id}/update-details`, {
      notes: 'Ring bell at side gate',
    });
    expect(noteRes.status).toBe(200);
    const stillStored = await db('visit_onsite_contacts').where({ scheduled_service_id: visit.id }).first();
    expect(stillStored?.phone_e164).toBe(CANARY_E164);

    // Explicitly passing null clears the row with ZERO texts
    const clearRes = await reqJson('PUT', `/api/admin/schedule/${visit.id}/update-details`, {
      onSiteContact: null,
    });
    expect(clearRes.status).toBe(200);
    const cleared = await db('visit_onsite_contacts').where({ scheduled_service_id: visit.id }).first();
    expect(cleared).toBeUndefined();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('lockRow serializes concurrent on-site contact edits until handoff transaction commits', async () => {
    const [visit] = await db('scheduled_services').insert({
      customer_id: customerId,
      technician_id: techId,
      scheduled_date: VISIT_DATE,
      window_start: '14:00',
      window_end: '15:00',
      service_type: 'Rodent Inspection',
      status: 'pending',
    }).returning('id');
    createdVisitIds.push(visit.id);

    const parsed1 = onsite.parseOnSiteContactInput(
      { name: 'Chris Carter', phone: CANARY_E164, role: 'listing_agent' },
      { customerPhone: CUSTOMER_PHONE },
    );
    await db.transaction((trx) => onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: visit.id, parsed: parsed1, updatedBy: techId }));

    let releaseLock;
    const locked = new Promise((resolve) => {
      releaseLock = resolve;
    });
    let editCompleted = false;

    const handoffPromise = db.transaction(async (trx) => {
      const target = await onsite.resolveVisitContact(trx, { scheduledServiceId: visit.id, target: 'onsite', lockRow: true });
      expect(target.phone).toBe(CANARY_E164);
      releaseLock();
      await new Promise((r) => setTimeout(r, 120));
      expect(editCompleted).toBe(false);
    });

    await locked;
    const parsed2 = onsite.parseOnSiteContactInput(
      { name: 'New Contact', phone: `+1941${runDigits}88`, role: 'tenant' },
      { customerPhone: CUSTOMER_PHONE },
    );
    const editPromise = db.transaction(async (trx) => {
      await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: visit.id, parsed: parsed2, updatedBy: techId });
      editCompleted = true;
    });

    await Promise.all([handoffPromise, editPromise]);
    expect(editCompleted).toBe(true);
    const after = await onsite.resolveVisitContact(db, { scheduledServiceId: visit.id, target: 'onsite' });
    expect(after.phone).toBe(`+1941${runDigits}88`);
  });

  test('standalone on-site SMS stays excluded from automatic conversation promotion into another customer', async () => {
    const endpoint = '+19412975749';
    const [otherCustomer] = await db('customers').insert({
      first_name: 'Chris',
      last_name: `Realtor${runDigits}`,
      phone: CANARY_E164,
      email: `realtor-${runDigits}-${crypto.randomUUID().slice(0, 6)}@test.invalid`,
      active: true,
    }).returning('id');
    sharedPhoneCustomerId = otherCustomer.id;

    // 1. Standalone on-site SMS creates/marks an unknown-phone thread as standalone
    const standaloneRec = await conversations.recordTouchpoint({
      customerId: null,
      channel: 'sms',
      ourEndpointId: endpoint,
      contactPhone: CANARY_E164,
      direction: 'outbound',
      body: 'On-site gate code for buyer appointment',
      authorType: 'admin',
      standaloneContact: true,
      metadata: { standalone_contact: true, onsite_contact: true },
    });
    expect(standaloneRec?.thread?.customer_id).toBeNull();
    createdConversationIds.push(standaloneRec.thread.id);

    // 2. Also add a normal non-standalone unknown-phone message to verify mixed-thread split
    const normalRec = await conversations.recordTouchpoint({
      customerId: null,
      channel: 'sms',
      ourEndpointId: endpoint,
      contactPhone: CANARY_E164,
      direction: 'inbound',
      body: 'Hi, question about my own lawn plan',
      authorType: 'customer',
    });
    expect(normalRec?.thread?.id).toBe(standaloneRec.thread.id);

    // 3. Later customer-linked thread lookup MUST NOT promote the standalone on-site message
    const customerThread = await conversations.findOrCreateThread({
      customerId: sharedPhoneCustomerId,
      channel: 'sms',
      ourEndpointId: endpoint,
      contactPhone: CANARY_E164,
    });
    createdConversationIds.push(customerThread.id);
    expect(customerThread.customer_id).toBe(sharedPhoneCustomerId);
    expect(customerThread.id).not.toBe(standaloneRec.thread.id);

    const customerMsgs = await db('messages').where({ conversation_id: customerThread.id }).select('body', 'metadata');
    expect(customerMsgs.map((m) => m.body)).toEqual(['Hi, question about my own lawn plan']);

    const standaloneMsgs = await db('messages').where({ conversation_id: standaloneRec.thread.id }).select('body');
    expect(standaloneMsgs.map((m) => m.body)).toEqual(['On-site gate code for buyer appointment']);
  });
});
