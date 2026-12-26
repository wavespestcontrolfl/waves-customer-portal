'use strict';

/**
 * PR 2 Third-Party Contract Sending (Email-first, GATE_CONTRACT_THIRD_PARTY_SEND)
 * guard tests:
 *  - Gate fail-closed (default OFF) & template allowlist
 *  - Zero customer-contact fallback (delivery & signed copy)
 *  - Third-party SMS refusal & automated reminder suppression
 *  - Contact fan-out / closeout / SMS composer isolation
 *  - Public signing-authority attestation, contact redaction, and PDF stamping
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const express = require('express');

const mockSendOne = jest.fn();
const mockSendCustomerMessage = jest.fn();
const mockDocumentEmailSuppression = jest.fn();
const mockAlertBlockedDocumentEmail = jest.fn();
const mockLockCustomerComms = jest.fn(async () => {});

const dbState = {
  templateRow: null,
  customerRow: null,
  contractRow: null,
  notifPrefsRow: null,
  notifPrefsError: null,
  reminderRows: [],
  insertedContract: null,
  updatedContract: null,
  insertedEvents: [],
  whereRawCalls: [],
};

function makeQuery(table) {
  const q = {
    _where: {},
    _forUpdate: false,
    where(arg) {
      if (arg && typeof arg === 'object') Object.assign(q._where, arg);
      return q;
    },
    whereNull() { return q; },
    whereNotNull() { return q; },
    whereIn() { return q; },
    whereNotIn() { return q; },
    whereNot() { return q; },
    whereRaw(sql) {
      dbState.whereRawCalls.push({ table, sql });
      return q;
    },
    leftJoin() { return q; },
    select() { return q; },
    orderBy() { return q; },
    limit() { return q; },
    offset() { return q; },
    forUpdate() { q._forUpdate = true; return q; },
    first: async () => {
      if (table === 'document_templates as dt') return dbState.templateRow;
      if (table === 'document_templates') return dbState.templateRow;
      if (table === 'document_template_versions') {
        if (!dbState.templateRow) return null;
        return {
          id: dbState.templateRow.active_version__id,
          template_id: dbState.templateRow.id,
          version_number: dbState.templateRow.active_version__version_number,
          title: dbState.templateRow.active_version__title,
          body: dbState.templateRow.active_version__body,
          signer_disclosure: dbState.templateRow.active_version__signer_disclosure,
        };
      }
      if (table === 'customers') return dbState.customerRow;
      if (table === 'notification_prefs') {
        if (dbState.notifPrefsError) throw dbState.notifPrefsError;
        return dbState.notifPrefsRow;
      }
      if (table === 'customer_contracts as cc' || table === 'customer_contracts') {
        return dbState.contractRow || dbState.insertedContract;
      }
      if (table === 'scheduled_services') {
        return { id: 'svc-1', customer_id: 'cust-1' };
      }
      if (table === 'customer_contract_events') return null;
      return null;
    },
    insert: (payload) => ({
      returning: async () => {
        if (table === 'customer_contracts') {
          dbState.insertedContract = { id: 'tp-contract-1', ...payload };
          return [dbState.insertedContract];
        }
        dbState.insertedEvents.push({ table, payload });
        return [{ id: 'evt-1', ...payload }];
      },
      then: (resolve, reject) => {
        dbState.insertedEvents.push({ table, payload });
        return Promise.resolve([1]).then(resolve, reject);
      },
    }),
    update: (payload) => {
      if (table === 'customer_contracts') dbState.updatedContract = { ...dbState.updatedContract, ...payload };
      return Promise.resolve(1);
    },
    then: (resolve, reject) => {
      if (table === 'document_templates as dt') {
        return Promise.resolve(dbState.templateRow ? [dbState.templateRow] : []).then(resolve, reject);
      }
      if (table === 'customer_contracts as cc') {
        return Promise.resolve(dbState.reminderRows).then(resolve, reject);
      }
      return Promise.resolve([]).then(resolve, reject);
    },
  };
  return q;
}

const mockDb = (table) => makeQuery(table);
mockDb.raw = jest.fn(async () => ({ rows: [] }));
mockDb.transaction = async (cb) => cb(mockDb);

jest.mock('../models/db', () => mockDb);
jest.mock('../utils/customer-comms-lock', () => ({
  lockCustomerComms: (...a) => mockLockCustomerComms(...a),
  googleMailboxIdentity: jest.requireActual('../utils/customer-comms-lock').googleMailboxIdentity,
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'admin-1';
    req.technician = { id: 'admin-1', first_name: 'Adam', last_name: 'Benetti' };
    next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: () => true,
  serviceGroupId: () => 12345,
  sendOne: (...a) => mockSendOne(...a),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...a) => mockSendCustomerMessage(...a),
}));
jest.mock('../services/document-email-suppression', () => ({
  DOCUMENT_REQUEST_EMAIL: 'document_request',
  DOCUMENT_SIGNED_COPY_EMAIL: 'document_signed_copy',
  documentEmailSuppression: (...a) => mockDocumentEmailSuppression(...a),
  alertBlockedDocumentEmail: (...a) => mockAlertBlockedDocumentEmail(...a),
  suppressionReason: (s) => s?.reason || 'suppressed',
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/contract-signed-email', () => {
  const actual = jest.requireActual('../services/contract-signed-email');
  return actual;
});

const featureGates = require('../config/feature-gates');
const { isThirdPartyTemplateAllowed } = require('../config/contract-third-party');
const { serializeContract, hashContractToken } = require('../services/contracts');
const templatesRouter = require('../routes/admin-document-templates');
const adminContractsRouter = require('../routes/admin-contracts');
const publicContractsRouter = require('../routes/contracts-public');
const delivery = require('../services/document-contract-delivery');
const signedEmail = require('../services/contract-signed-email');
const pendingVisitAgreement = require('../services/pending-visit-agreement');
const { buildContractPDFBuffer } = require('../services/pdf/contract-pdf');
const migration = require('../models/migrations/20261219183000_contract_third_party_recipients');

function extractPdfText(buffer) {
  const raw = buffer.toString('latin1');
  const decoded = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    try {
      const content = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
      if (!content.includes('TJ')) continue;
      for (const tj of content.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
        const line = [...tj[1].matchAll(/<([0-9A-Fa-f]+)>/g)]
          .map((m) => Buffer.from(m[1], 'hex').toString('latin1'))
          .join('');
        if (line) decoded.push(line);
      }
    } catch {
      // ignore non-deflate streams
    }
  }
  return decoded.join('\n');
}

let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/document-templates', templatesRouter);
  app.use('/api/admin/contracts', adminContractsRouter);
  app.use('/api/contracts', publicContractsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  });
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

async function apiReq(method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function makeTemplate(overrides = {}) {
  return {
    id: 'tpl-bora',
    template_key: 'service_agreement.bora_care',
    name: 'Bora-Care Treatment Agreement',
    category: 'service_agreement',
    document_type: 'service_agreement',
    status: 'active',
    requires_signature: true,
    expire_after_days: 14,
    active_version_id: 'ver-1',
    active_version__id: 'ver-1',
    active_version__template_id: 'tpl-bora',
    active_version__version_number: 1,
    active_version__title: 'Bora-Care Treatment Agreement',
    active_version__body: 'Customer: {{customer.name}}\nDate: {{service.date}}',
    active_version__signer_disclosure: 'Electronic signature consent.',
    active_version__variables: ['customer.name', 'service.date'],
    ...overrides,
  };
}

function makeCustomer(overrides = {}) {
  return {
    id: 'cust-1',
    first_name: 'Pat',
    last_name: 'Homeowner',
    email: 'homeowner@example.test',
    phone: '+19415550101',
    address_line1: '100 Main St',
    city: 'Bradenton',
    state: 'FL',
    zip: '34211',
    active: true,
    deleted_at: null,
    ...overrides,
  };
}

function makeThirdPartyContract(overrides = {}) {
  return {
    id: 'tp-contract-1',
    customer_id: 'cust-1',
    contract_type: 'document_template',
    title: 'Bora-Care Treatment Agreement',
    status: 'draft',
    recipient_type: 'third_party',
    recipient_role: 'property_manager',
    recipient_name: 'Jordan Manager',
    recipient_email: 'jordan.pm@example.test',
    recipient_phone: null,
    contract_text_snapshot: 'Customer: Pat Homeowner\nDate: 2026-12-20',
    esign_disclosure_snapshot: 'Electronic signature consent.',
    document_template_key: 'service_agreement.bora_care',
    requires_signature_snapshot: true,
    document_variables_snapshot: {
      customer: {
        name: 'Pat Homeowner',
        address: '999 Rental Way, Sarasota, FL 34236',
      },
    },
    customer_first_name: 'Pat',
    customer_last_name: 'Homeowner',
    customer_email: 'homeowner@example.test',
    customer_phone: '+19415550101',
    customer_address_line1: '100 Main St',
    customer_city: 'Bradenton',
    customer_state: 'FL',
    customer_zip: '34211',
    template_expire_after_days: 14,
    template_reminder_schedule_days: [1, 3],
    template_default_delivery_channel: 'email',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_CONTRACT_THIRD_PARTY_SEND;
  dbState.templateRow = makeTemplate();
  dbState.customerRow = makeCustomer();
  dbState.contractRow = null;
  dbState.notifPrefsRow = null;
  dbState.notifPrefsError = null;
  dbState.reminderRows = [];
  dbState.insertedContract = null;
  dbState.updatedContract = null;
  dbState.insertedEvents = [];
  dbState.whereRawCalls = [];
  mockDocumentEmailSuppression.mockResolvedValue(null);
  mockSendOne.mockResolvedValue({ messageId: 'sg-tp-1' });
});

describe('GATE_CONTRACT_THIRD_PARTY_SEND & allowlist guards', () => {
  test('gate defaults OFF and refuses third_party issuance with 403', async () => {
    expect(featureGates.contractThirdPartySendLive()).toBe(false);
    const list = await apiReq('GET', '/api/admin/document-templates');
    expect(list.status).toBe(200);
    expect(list.body.thirdPartyEnabled).toBe(false);

    const res = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientType: 'third_party',
      recipientName: 'Jordan Manager',
      recipientEmail: 'jordan.pm@example.test',
      recipientRole: 'property_manager',
      authorityConfirmed: true,
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('THIRD_PARTY_SEND_DISABLED');
    expect(dbState.insertedContract).toBeNull();
  });

  test('allowlist blocks FDACS-13692, commercial Net-30, termite bonds, warranties, and marketing', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    for (const blockedKey of [
      'consumer_notice.fdacs_13692',
      'service_agreement.commercial_pest',
      'service_agreement.termite_bond_retreatment',
      'service_agreement.termite_bait_program_purchase',
      'service_agreement.termite_new_construction_warranty',
      'marketing.products_solutions',
      'custom.unknown_template',
    ]) {
      expect(isThirdPartyTemplateAllowed(blockedKey)).toBe(false);
    }

    dbState.templateRow = makeTemplate({ template_key: 'consumer_notice.fdacs_13692', name: 'FDACS-13692' });
    const res = await apiReq('POST', '/api/admin/document-templates/consumer_notice.fdacs_13692/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientType: 'third_party',
      recipientName: 'Jordan Manager',
      recipientEmail: 'jordan.pm@example.test',
      recipientRole: 'property_manager',
      authorityConfirmed: true,
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('THIRD_PARTY_TEMPLATE_NOT_ALLOWED');
  });

  test('creates third_party draft with null recipient_phone (never falls back to customer phone) and rejects phone/missing authority', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';

    const withPhone = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientType: 'third_party',
      recipientName: 'Jordan Manager',
      recipientEmail: 'jordan.pm@example.test',
      recipientPhone: '+19415559999',
      recipientRole: 'property_manager',
      authorityConfirmed: true,
    });
    expect(withPhone.status).toBe(400);
    expect(withPhone.body.code).toBe('THIRD_PARTY_SMS_UNAVAILABLE');

    const noAuth = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientType: 'third_party',
      recipientName: 'Jordan Manager',
      recipientEmail: 'jordan.pm@example.test',
      recipientRole: 'property_manager',
      authorityConfirmed: false,
    });
    expect(noAuth.status).toBe(400);
    expect(noAuth.body.code).toBe('THIRD_PARTY_AUTHORITY_REQUIRED');

    for (const badEmail of [
      'Example<user@example.test>',
      '"Jordan" <jordan@example.test>',
      'a@example.test,b@example.test',
      'a..b@example.test',
    ]) {
      const badRes = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
        customerId: 'cust-1',
        draftOnly: true,
        values: { service: { date: '2026-12-20' } },
        recipientType: 'third_party',
        recipientName: 'Jordan Manager',
        recipientEmail: badEmail,
        recipientRole: 'property_manager',
        authorityConfirmed: true,
      });
      expect(badRes.status).toBe(400);
      expect(badRes.body.code).toBe('THIRD_PARTY_EMAIL_REQUIRED');
    }

    const created = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientType: 'third_party',
      recipientName: 'Jordan Manager',
      recipientEmail: 'Jordan.PM@Example.Test',
      recipientRole: 'property_manager',
      authorityConfirmed: true,
    });
    expect(created.status).toBe(201);
    expect(dbState.insertedContract).toMatchObject({
      recipient_type: 'third_party',
      recipient_role: 'property_manager',
      recipient_name: 'Jordan Manager',
      recipient_email: 'jordan.pm@example.test',
      recipient_phone: null,
      status: 'draft',
    });
  });

  test('customer mode refuses unrelated recipientEmail, recipientName, or recipientPhone overrides (P0)', async () => {
    const emailOverride = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientEmail: 'someone.else@example.test',
    });
    expect(emailOverride.status).toBe(422);
    expect(emailOverride.body.code).toBe('THIRD_PARTY_MODE_REQUIRED');
    expect(dbState.insertedContract).toBeNull();

    const nameOverride = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientType: 'customer',
      recipientName: 'Unrelated Person',
    });
    expect(nameOverride.status).toBe(422);
    expect(nameOverride.body.code).toBe('THIRD_PARTY_MODE_REQUIRED');

    const phoneOverride = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientPhone: '+19415559999',
    });
    expect(phoneOverride.status).toBe(422);
    expect(phoneOverride.body.code).toBe('THIRD_PARTY_MODE_REQUIRED');

    const matchingCustomer = await apiReq('POST', '/api/admin/document-templates/service_agreement.bora_care/contracts', {
      customerId: 'cust-1',
      draftOnly: true,
      values: { service: { date: '2026-12-20' } },
      recipientName: 'Pat Homeowner',
      recipientEmail: 'HOMEOWNER@example.test',
      recipientPhone: '(941) 555-0101',
    });
    expect(matchingCustomer.status).toBe(201);
    expect(dbState.insertedContract.recipient_type).toBe('customer');
  });

  test('share-link reissue enforces GATE_CONTRACT_THIRD_PARTY_SEND under the contract lock', async () => {
    dbState.contractRow = makeThirdPartyContract({ status: 'draft' });
    const blocked = await apiReq('POST', '/api/admin/contracts/tp-contract-1/share-link', {});
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('THIRD_PARTY_SEND_DISABLED');

    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    const allowed = await apiReq('POST', '/api/admin/contracts/tp-contract-1/share-link', {});
    expect(allowed.status).toBe(200);
    expect(allowed.body.signingUrl).toContain('/contract/');
  });
});

describe('Zero customer fallback, SMS refusal, greeting, and reminder suppression', () => {
  test('never falls back to customer email when third_party recipient_email is blank', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    dbState.contractRow = makeThirdPartyContract({ recipient_email: null });

    const res = await delivery.deliverDocumentRequestChannels('tp-contract-1', {}, { channels: ['email'], action: 'send' });
    expect(res.ok).toBe(false);
    expect(res.deliveries[0].code).toBe('DOCUMENT_RECIPIENT_MISSING');
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('blocks third-party SMS even though customer has a phone on file', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    dbState.contractRow = makeThirdPartyContract();

    const res = await delivery.deliverDocumentRequestChannels('tp-contract-1', {}, { channels: ['sms'], action: 'send' });
    expect(res.ok).toBe(false);
    expect(res.deliveries[0].code).toBe('THIRD_PARTY_SMS_UNAVAILABLE');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('emails third-party recipient with their own first name, role, frozen address, and HTTP 403 kill-switch', async () => {
    dbState.contractRow = makeThirdPartyContract();

    const gateOffSend = await apiReq('POST', '/api/admin/contracts/tp-contract-1/send', { channels: ['email'] });
    expect(gateOffSend.status).toBe(403);
    expect(gateOffSend.body.code).toBe('THIRD_PARTY_SEND_DISABLED');

    const gateOffEmail = await apiReq('POST', '/api/admin/contracts/tp-contract-1/send-email', {});
    expect(gateOffEmail.status).toBe(403);
    expect(gateOffEmail.body.code).toBe('THIRD_PARTY_SEND_DISABLED');

    const gateOffRemind = await apiReq('POST', '/api/admin/contracts/tp-contract-1/remind', { channel: 'email' });
    expect(gateOffRemind.status).toBe(403);
    expect(gateOffRemind.body.code).toBe('THIRD_PARTY_SEND_DISABLED');
    expect(mockSendOne).not.toHaveBeenCalled();

    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    const sent = await delivery.deliverDocumentRequestChannels('tp-contract-1', {}, { channels: ['email'], action: 'send' });
    expect(sent.ok).toBe(true);
    expect(mockSendOne).toHaveBeenCalledTimes(1);
    const mail = mockSendOne.mock.calls[0][0];
    expect(mail.to).toBe('jordan.pm@example.test');
    expect(mail.text).toContain('Hi Jordan,');
    expect(mail.text).not.toContain('Hi Pat,');
    expect(mail.text).toContain('Property manager');
    expect(mail.text).toContain('999 Rental Way, Sarasota, FL 34236');
    expect(mail.text).not.toContain('the serviced property');
    expect(mail.text).toContain('not authorized to sign');
  });

  test('enforces customer email opt-out for Gmail dotted, +tagged, and googlemail aliases', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    dbState.notifPrefsRow = { customer_id: 'cust-1', email_enabled: false };
    dbState.contractRow = makeThirdPartyContract({
      customer_email: 'pathomeowner@gmail.com',
      recipient_email: 'pat.homeowner+pm@googlemail.com',
    });

    const res = await delivery.deliverDocumentRequestChannels('tp-contract-1', {}, { channels: ['email'], action: 'send' });
    expect(res.ok).toBe(false);
    expect(res.deliveries[0].code).toBe('EMAIL_OPTED_OUT');
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('fails closed when notification_prefs lookup errors on a customer-matching mailbox', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    dbState.notifPrefsError = Object.assign(new Error('db timeout'), { code: '57014' });
    dbState.contractRow = makeThirdPartyContract({
      customer_email: 'pathomeowner@gmail.com',
      recipient_email: 'pat.homeowner+pm@gmail.com',
    });

    const res = await delivery.deliverDocumentRequestChannels('tp-contract-1', {}, { channels: ['email'], action: 'send' });
    expect(res.ok).toBe(false);
    expect(res.deliveries[0].code).toBe('EMAIL_PREFS_UNAVAILABLE');
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('quarantined legacy_unverified rows are refused on public read, delivery, share-link reissue, and signing, and redact public contact fields', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    const token = 'b'.repeat(40);
    dbState.contractRow = makeThirdPartyContract({
      recipient_type: 'legacy_unverified',
      recipient_phone: '+19415550999',
      status: 'sent',
      share_token_hash: hashContractToken(token),
      share_token_expires_at: new Date(Date.now() + 86400e3),
    });

    const serializedPublic = serializeContract(dbState.contractRow, { includeAudit: false });
    expect(serializedPublic.recipientEmail).toBeNull();
    expect(serializedPublic.recipientPhone).toBeNull();

    const getRes = await apiReq('GET', `/api/contracts/${token}`);
    expect(getRes.status).toBe(409);
    expect(getRes.body.code).toBe('LEGACY_RECIPIENT_UNVERIFIED');
    expect(getRes.body.contract).toBeUndefined();

    const sendRes = await apiReq('POST', '/api/admin/contracts/tp-contract-1/send', { channels: ['email'] });
    expect(sendRes.status).toBe(409);
    expect(sendRes.body.code).toBe('LEGACY_RECIPIENT_UNVERIFIED');

    const linkRes = await apiReq('POST', '/api/admin/contracts/tp-contract-1/share-link', {});
    expect(linkRes.status).toBe(409);
    expect(linkRes.body.code).toBe('LEGACY_RECIPIENT_UNVERIFIED');

    const signRes = await apiReq('POST', `/api/contracts/${token}/sign`, {
      initials: 'JM',
      signedName: 'Jordan Manager',
      agreeElectronic: true,
      agreeDocumentTerms: true,
      agreeSigningAuthority: true,
    });
    expect(signRes.status).toBe(409);
    expect(signRes.body.code).toBe('LEGACY_RECIPIENT_UNVERIFIED');
  });

  test('automated reminder runner excludes third_party rows at query and loop level', async () => {
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    dbState.reminderRows = [makeThirdPartyContract({ status: 'sent', shared_at: new Date(Date.now() - 3 * 86400e3) })];

    const summary = await delivery.processDueDocumentReminders();
    expect(summary.sent).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(
      dbState.whereRawCalls.some((c) => c.sql.includes("COALESCE(cc.recipient_type, 'customer') = 'customer'")),
    ).toBe(true);
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('signed copy email never falls back to homeowner email and greets third-party signer', async () => {
    dbState.contractRow = makeThirdPartyContract({
      status: 'signed',
      signed_name: 'Jordan Manager',
      signed_at: new Date('2026-12-19T18:00:00Z'),
      signing_authority_attested: true,
      signing_authority_attested_at: new Date('2026-12-19T18:00:00Z'),
      recipient_email: null,
    });
    const skipped = await signedEmail.sendSignedContractCopy('tp-contract-1');
    expect(skipped).toEqual({ ok: false, skipped: 'no_recipient_email' });
    expect(mockSendOne).not.toHaveBeenCalled();

    const payload = await signedEmail.buildSignedCopyEmail(
      { ...dbState.contractRow, recipient_email: 'jordan.pm@example.test' },
      makeCustomer(),
    );
    expect(payload.text).toContain('Hi Jordan,');
    expect(payload.text).not.toContain('Hi Pat,');
    expect(payload.text).toContain('Signed on behalf of: Pat Homeowner (Property manager)');
  });
});

describe('Contact fan-out, public signing attestation, contact redaction, and PDF', () => {
  test('customer-email-fanout and customer-contact-fanout restrict updates to customer-only rows', () => {
    const emailFanout = fs.readFileSync(path.join(__dirname, '../services/customer-email-fanout.js'), 'utf8');
    const contactFanout = fs.readFileSync(path.join(__dirname, '../services/customer-contact-fanout.js'), 'utf8');
    expect(emailFanout).toContain("COALESCE(recipient_type, 'customer') = 'customer'");
    const matches = contactFanout.match(/COALESCE\(recipient_type, 'customer'\) = 'customer'/g) || [];
    expect(matches.length).toBeGreaterThanOrEqual(2);
  });

  test('public serialization hides third-party email/phone and POST /:token/sign requires agreeSigningAuthority', async () => {
    const token = 'a'.repeat(40);
    const contractRow = makeThirdPartyContract({
      status: 'sent',
      share_token_hash: hashContractToken(token),
      share_token_expires_at: new Date(Date.now() + 86400e3),
    });
    const pub = serializeContract(contractRow, { includeAudit: false });
    expect(pub.recipientType).toBe('third_party');
    expect(pub.recipientRole).toBe('property_manager');
    expect(pub.recipientEmail).toBeNull();
    expect(pub.recipientPhone).toBeNull();

    dbState.contractRow = contractRow;
    const viewed = await apiReq('GET', `/api/contracts/${token}`);
    expect(viewed.status).toBe(200);
    expect(viewed.body.contract.customerDisplayName).toBe('Pat Homeowner');
    const viewedEvent = dbState.insertedEvents.find((e) => e.payload?.event_type === 'viewed');
    expect(viewedEvent?.payload?.actor_type).toBe('third_party');

    const refused = await apiReq('POST', `/api/contracts/${token}/sign`, {
      initials: 'JM',
      signedName: 'Jordan Manager',
      agreeElectronic: true,
      agreeDocumentTerms: true,
      agreeSigningAuthority: false,
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/signing authority/i);

    const signed = await apiReq('POST', `/api/contracts/${token}/sign`, {
      initials: 'JM',
      signedName: 'Jordan Manager',
      agreeElectronic: true,
      agreeDocumentTerms: true,
      agreeSigningAuthority: true,
    });
    expect(signed.status).toBe(200);
    expect(dbState.updatedContract).toMatchObject({
      status: 'signed',
      signed_name: 'Jordan Manager',
      signing_authority_attested: true,
    });
    expect(dbState.updatedContract.signing_authority_attested_at).toBeInstanceOf(Date);
    const signedEvent = dbState.insertedEvents.find((e) => e.payload?.event_type === 'signed');
    expect(signedEvent?.payload?.actor_type).toBe('third_party');
  });

  test('executed PDF and signed-copy email preserve frozen customer name after a customer rename', async () => {
    const renamedCustomer = makeCustomer({ first_name: 'Renamed', last_name: 'Account' });
    const signedContract = makeThirdPartyContract({
      status: 'signed',
      signed_name: 'Jordan Manager',
      recipient_initials: 'JM',
      signed_at: new Date('2026-12-19T18:00:00Z'),
      signing_authority_attested: true,
      signing_authority_attested_at: new Date('2026-12-19T18:00:00Z'),
    });
    const buf = await buildContractPDFBuffer(signedContract, renamedCustomer, { signed: true });
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(500);
    const pdfText = extractPdfText(buf);
    expect(pdfText).toContain('Authorized representative signature');
    expect(pdfText).toContain('Signed on behalf of Pat Homeowner');
    expect(pdfText).not.toContain('Signed on behalf of Renamed Account');

    const copy = await signedEmail.buildSignedCopyEmail(signedContract, renamedCustomer);
    expect(copy.text).toContain('Signed on behalf of: Pat Homeowner (Property manager)');
    expect(copy.text).not.toContain('Renamed Account');
  });

  test('pending-visit-agreement counts attested signed third_party agreements, hides open ones, and refuses visit-card resend', async () => {
    const makeVisitDb = (contractRows) => (table) => {
      const q = {
        leftJoin: () => q,
        where: () => q,
        select: () => q,
        orderBy: () => q,
        limit: () => Promise.resolve(table === 'customer_contracts as cc' ? contractRows : []),
        first: () => Promise.resolve(table === 'scheduled_services' ? { id: 'svc-1', customer_id: 'cust-1' } : contractRows[0] || null),
      };
      return q;
    };

    const openTp = makeThirdPartyContract({ status: 'sent', signing_authority_attested: false });
    const openStatus = await pendingVisitAgreement.loadVisitAgreementStatus(
      { id: 'svc-1', customer_id: 'cust-1', service_type: 'Bora-Care Wood Treatment' },
      { db: makeVisitDb([openTp]) },
    );
    expect(openStatus.status).toBe('missing');
    expect(openStatus.contracts).toEqual([]);

    const signedTp = makeThirdPartyContract({ status: 'signed', signing_authority_attested: true });
    const samePropertyStatus = await pendingVisitAgreement.loadVisitAgreementStatus(
      { id: 'svc-1', customer_id: 'cust-1', service_type: 'Bora-Care Wood Treatment', service_address: '999 Rental Way, Sarasota, FL 34236' },
      { db: makeVisitDb([signedTp]) },
    );
    expect(samePropertyStatus.status).toBe('ok');
    expect(samePropertyStatus.signedCount).toBe(1);

    const otherPropertyStatus = await pendingVisitAgreement.loadVisitAgreementStatus(
      { id: 'svc-2', customer_id: 'cust-1', service_type: 'Bora-Care Wood Treatment', service_address: '500 Other Rental Rd, Bradenton, FL 34205' },
      { db: makeVisitDb([signedTp]) },
    );
    expect(otherPropertyStatus.status).toBe('missing');
    expect(otherPropertyStatus.signedCount).toBe(0);

    const missingAddressStatus = await pendingVisitAgreement.loadVisitAgreementStatus(
      { id: 'svc-3', customer_id: 'cust-1', service_type: 'Bora-Care Wood Treatment' },
      { db: makeVisitDb([signedTp]) },
    );
    expect(missingAddressStatus.status).toBe('missing');
    expect(missingAddressStatus.signedCount).toBe(0);

    // Visit with property_id uses joined property address and never falls back to customer primary address.
    const propMatch = await pendingVisitAgreement.loadVisitAgreementStatus(
      {
        id: 'svc-4',
        customer_id: 'cust-1',
        property_id: 'prop-999',
        service_type: 'Bora-Care Wood Treatment',
        property_address_line1: '999 Rental Way',
        property_city: 'Sarasota',
        property_state: 'FL',
        property_zip: '34236',
        customer_address_line1: '100 Main St',
      },
      { db: makeVisitDb([signedTp]) },
    );
    expect(propMatch.status).toBe('ok');
    expect(propMatch.signedCount).toBe(1);

    const propNoCustomerFallback = await pendingVisitAgreement.loadVisitAgreementStatus(
      {
        id: 'svc-5',
        customer_id: 'cust-1',
        property_id: 'prop-other',
        service_type: 'Bora-Care Wood Treatment',
        customer_address_line1: '999 Rental Way',
        customer_city: 'Sarasota',
        customer_state: 'FL',
        customer_zip: '34236',
      },
      { db: makeVisitDb([signedTp]) },
    );
    expect(propNoCustomerFallback.status).toBe('missing');
    expect(propNoCustomerFallback.signedCount).toBe(0);

    // Spoofed estimate_id/visit_id cannot let Bora-Care satisfy a Termite visit or bypass property address check.
    const crossFamilySigned = makeThirdPartyContract({
      status: 'signed',
      signing_authority_attested: true,
      document_variables_snapshot: {
        estimate_id: 'est-termite-1',
        visit_id: 'svc-termite-1',
        customer: { name: 'Pat Homeowner', address: '999 Rental Way, Sarasota, FL 34236' },
      },
    });
    const wrongFamily = await pendingVisitAgreement.loadVisitAgreementStatus(
      { id: 'svc-termite-1', customer_id: 'cust-1', source_estimate_id: 'est-termite-1', service_type: 'Subterranean Termite Protection', service_address: '999 Rental Way, Sarasota, FL 34236' },
      { db: makeVisitDb([crossFamilySigned]) },
    );
    expect(wrongFamily.status).toBe('missing');
    expect(wrongFamily.signedCount).toBe(0);

    const wrongAddrLinked = await pendingVisitAgreement.loadVisitAgreementStatus(
      { id: 'svc-termite-1', customer_id: 'cust-1', source_estimate_id: 'est-termite-1', service_type: 'Bora-Care Wood Treatment', service_address: '500 Other Rd, Bradenton, FL 34205' },
      { db: makeVisitDb([crossFamilySigned]) },
    );
    expect(wrongAddrLinked.status).toBe('missing');
    expect(wrongAddrLinked.signedCount).toBe(0);

    // SendGrid failures pass suppressErrorLog and never echo recipient email addresses into error strings.
    process.env.GATE_CONTRACT_THIRD_PARTY_SEND = 'true';
    dbState.contractRow = makeThirdPartyContract({ recipient_email: 'secret.pm@example.test' });
    mockSendOne.mockRejectedValueOnce(Object.assign(new Error('Rejected secret.pm@example.test'), { status: 400 }));
    const failedSend = await delivery.deliverDocumentRequestChannels('tp-contract-1', {}, { channels: ['email'], action: 'send' });
    expect(failedSend.ok).toBe(false);
    expect(mockSendOne).toHaveBeenLastCalledWith(expect.objectContaining({ suppressErrorLog: true }));
    expect(failedSend.deliveries[0].error).not.toContain('secret.pm@example.test');
    expect(failedSend.deliveries[0].error).toContain('status 400');

    const resend = await pendingVisitAgreement.resendVisitAgreementEmail({
      serviceId: 'svc-1',
      contractId: 'tp-contract-1',
      db: makeVisitDb([openTp]),
    });
    expect(resend.ok).toBe(false);
    expect(resend.status).toBe(422);
    expect(resend.code).toBe('THIRD_PARTY_RESEND_UNSUPPORTED');
  });

  test('Customer 360 serializer preserves third_party recipient classification and attestation', () => {
    const { mapContractFor360 } = require('../services/customers/serialize-customer-360');
    const signedTp = makeThirdPartyContract({
      status: 'signed',
      signing_authority_attested: true,
      signing_authority_attested_at: '2026-12-19T18:00:00Z',
    });
    const mapped = mapContractFor360(signedTp, () => true);
    expect(mapped).toMatchObject({
      recipientType: 'third_party',
      recipientRole: 'property_manager',
      recipientName: 'Jordan Manager',
      recipientEmail: 'jordan.pm@example.test',
      signingAuthorityAttested: true,
      signingAuthorityAttestedAt: '2026-12-19T18:00:00Z',
    });
  });

  test('migration up quarantines legacy mismatches and down refuses rollback while non-customer rows exist (P0)', async () => {
    const ops = [];
    let nonCustomerRow = null;
    const fakeKnex = Object.assign(
      (table) => ({
        whereNot: () => ({ first: async () => (table === 'customer_contracts' ? nonCustomerRow : null) }),
      }),
      {
        schema: {
          hasColumn: async (_table, col) => ops.some((o) => o === `add:${col}`),
          alterTable: async (_table, cb) => {
            cb({
              string: (c) => ({ notNullable: () => ({ defaultTo: () => ops.push(`add:${c}`) }), nullable: () => ops.push(`add:${c}`) }),
              boolean: (c) => ({ notNullable: () => ({ defaultTo: () => ops.push(`add:${c}`) }) }),
              timestamp: (c) => ({ nullable: () => ops.push(`add:${c}`) }),
              dropColumn: (c) => ops.push(`drop:${c}`),
            });
          },
        },
        raw: async (sql) => {
          if (sql.includes('DROP CONSTRAINT')) ops.push('drop:chk');
          else if (sql.includes('UPDATE customer_contracts')) ops.push('backfill:legacy_unverified');
          else ops.push('add:chk');
        },
      },
    );
    await migration.up(fakeKnex);

    nonCustomerRow = { id: 'tp-1' };
    await expect(migration.down(fakeKnex)).rejects.toThrow(/Refusing rollback/i);

    nonCustomerRow = null;
    await migration.down(fakeKnex);
    expect(ops).toEqual([
      'add:recipient_type',
      'add:recipient_role',
      'add:signing_authority_attested',
      'add:signing_authority_attested_at',
      'add:chk',
      'backfill:legacy_unverified',
      'drop:chk',
      'drop:signing_authority_attested_at',
      'drop:signing_authority_attested',
      'drop:recipient_role',
      'drop:recipient_type',
    ]);
  });
});
