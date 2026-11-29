/**
 * WDO hold availability pre-check, GSM-7 ACH SMS copy, held-report email
 * template migration, and GET /api/pay/:token heldReport indicator
 * (owner 2026-11-28 "ok go").
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockHoldLive = { value: true };
const mockCustomerHasCredit = jest.fn(async () => false);
const mockResolveForInvoice = jest.fn(async () => ({ payerId: null }));
const mockBillingEmailRecipient = jest.fn(async () => ({ to: 'taylor@example.com', recipient: { name: 'Taylor' } }));

jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  mock.transaction = jest.fn(async (cb) => cb(mock));
  return mock;
});
jest.mock('../config', () => ({
  jwt: { secret: 'test-jwt-secret' },
  s3: { bucket: 'test-bucket', region: 'us-east-1' },
}));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(() => true),
  wdoReportHoldLive: jest.fn(() => mockHoldLive.value),
}));
jest.mock('../services/project-report-hold', () => ({
  ...jest.requireActual('../services/project-report-hold'),
  customerHasCredit: (...args) => mockCustomerHasCredit(...args),
}));
jest.mock('../services/payer', () => ({
  resolveForInvoice: (...args) => mockResolveForInvoice(...args),
}));
jest.mock('../services/billing-email-sender', () => ({
  billingEmailRecipient: (...args) => mockBillingEmailRecipient(...args),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const adminProjects = require('../routes/admin-projects');
const { resolveWdoHoldAvailability, heldReportInvoiceSms } = adminProjects._private;
const achMigration = require('../models/migrations/20261128220000_wdo_hold_email_ach_note');
const customFallbackMigration = require('../models/migrations/20261128223000_wdo_hold_email_ach_note_custom_fallback');

function tableChain(row = null) {
  return {
    where: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNot: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    orWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    forUpdate: jest.fn().mockReturnThis(),
    first: jest.fn(async () => row),
    select: jest.fn(async () => (row ? [row] : [])),
    update: jest.fn(async () => 1),
    insert: jest.fn().mockReturnValue({ returning: jest.fn(async () => [row || { id: 'ver-new' }]) }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHoldLive.value = true;
  mockCustomerHasCredit.mockResolvedValue(false);
  mockResolveForInvoice.mockResolvedValue({ payerId: null });
  mockBillingEmailRecipient.mockResolvedValue({ to: 'taylor@example.com', recipient: { name: 'Taylor' } });
  db.mockImplementation(() => tableChain(null));
});

describe('resolveWdoHoldAvailability', () => {
  const baseWdo = {
    id: 'p-1',
    project_type: 'wdo_inspection',
    customer_id: 'c-1',
    scheduled_service_id: 'ss-1',
    invoice_id: null,
    sent_at: null,
    sent_outside_portal_at: null,
    report_hold_status: null,
    findings: { inspection_fee: '$175' },
  };

  test('returns available: true for an eligible WDO with billing email and no blockers', async () => {
    const res = await resolveWdoHoldAvailability(baseWdo);
    expect(res).toEqual({
      report_payment_hold_available: true,
      report_payment_hold_unavailable_reason: null,
    });
  });

  test('returns empty object when GATE_WDO_REPORT_HOLD is off', async () => {
    mockHoldLive.value = false;
    expect(await resolveWdoHoldAvailability(baseWdo)).toEqual({});
  });

  test('reports account credit upfront when customer has credit', async () => {
    mockCustomerHasCredit.mockResolvedValueOnce(true);
    const res = await resolveWdoHoldAvailability(baseWdo);
    expect(res.report_payment_hold_available).toBe(false);
    expect(res.report_payment_hold_unavailable_reason).toMatch(/account credit/i);
  });

  test('reports third-party payer from existing invoice or customer/visit payer resolution', async () => {
    db.mockImplementation((table) => (table === 'invoices'
      ? tableChain({ id: 'inv-1', status: 'draft', total: 175, payer_id: 'payer-1', payer_snapshot: null, payer_statement_id: null })
      : tableChain(null)));
    const invRes = await resolveWdoHoldAvailability({ ...baseWdo, invoice_id: 'inv-1' });
    expect(invRes.report_payment_hold_available).toBe(false);
    expect(invRes.report_payment_hold_unavailable_reason).toMatch(/third-party payer/i);

    db.mockImplementation(() => tableChain(null));
    mockResolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-2' });
    const custRes = await resolveWdoHoldAvailability(baseWdo);
    expect(custRes.report_payment_hold_available).toBe(false);
    expect(custRes.report_payment_hold_unavailable_reason).toMatch(/third-party payer/i);
  });

  test('reports monthly payer statement and missing billing email upfront', async () => {
    db.mockImplementation((table) => (table === 'invoices'
      ? tableChain({ id: 'inv-1', status: 'draft', total: 175, payer_id: null, payer_snapshot: null, payer_statement_id: 'stmt-1' })
      : tableChain(null)));
    const stmtRes = await resolveWdoHoldAvailability({ ...baseWdo, invoice_id: 'inv-1' });
    expect(stmtRes.report_payment_hold_available).toBe(false);
    expect(stmtRes.report_payment_hold_unavailable_reason).toMatch(/monthly payer statement/i);

    db.mockImplementation(() => tableChain(null));
    mockBillingEmailRecipient.mockResolvedValueOnce({ refusal: { reason: 'missing_email' } });
    const emailRes = await resolveWdoHoldAvailability(baseWdo);
    expect(emailRes.report_payment_hold_available).toBe(false);
    expect(emailRes.report_payment_hold_unavailable_reason).toMatch(/No billing email on file/i);

    mockBillingEmailRecipient.mockResolvedValueOnce({ refusal: { ok: false, blocked: true, reason: 'Suppressed: bounce' } });
    const suppressedRes = await resolveWdoHoldAvailability(baseWdo);
    expect(suppressedRes.report_payment_hold_available).toBe(false);
    expect(suppressedRes.report_payment_hold_unavailable_reason).toMatch(/Billing email is suppressed/i);
  });

  test('ignores a void project.invoice_id instead of hiding a valid hold', async () => {
    let callIdx = 0;
    db.mockImplementation((table) => {
      if (table !== 'invoices') return tableChain(null);
      callIdx += 1;
      // 1st call: findAlreadyBilledProjectInvoice -> null; 2nd call: prior void invoice -> skipped; 3rd call: visit lookup -> null
      if (callIdx === 2) return tableChain({ id: 'inv-void', status: 'void', total: 175 });
      return tableChain(null);
    });
    const res = await resolveWdoHoldAvailability({ ...baseWdo, invoice_id: 'inv-void' });
    expect(res.report_payment_hold_available).toBe(true);
  });

  test('hides hold for $0 fee and surfaces releasing message while in flight', async () => {
    const zeroRes = await resolveWdoHoldAvailability({ ...baseWdo, findings: { inspection_fee: '0' } });
    expect(zeroRes).toEqual({ report_payment_hold_available: false });

    const relRes = await resolveWdoHoldAvailability({ ...baseWdo, report_hold_status: 'releasing' });
    expect(relRes.report_payment_hold_available).toBe(false);
    expect(relRes.report_payment_hold_unavailable_reason).toMatch(/being sent right now/i);
  });
});

describe('heldReportInvoiceSms', () => {
  test('uses plain GSM-7 ASCII within 2 SMS segments and explains card vs bank timing', () => {
    const body = heldReportInvoiceSms({
      customer: { first_name: 'Christopher' },
      typeLabel: 'WDO Inspection',
      invoice: { invoice_number: 'WPC-2026-0999' },
      payUrl: 'https://portal.wavespestcontrol.com/pay/0123456789abcdef0123456789abcdef',
    });
    expect(body).toContain('Card unlocks it in minutes; bank transfer takes 3-5 business days.');
    expect(body).not.toMatch(/[—–“”’]/);
    // All characters are basic ASCII/GSM-7 so Twilio never upgrades to UCS-2.
    expect(/^[\x0A\x20-\x7E]+$/.test(body)).toBe(true);
    expect(body.length).toBeLessThanOrEqual(306);
  });
});

describe('20261128220000_wdo_hold_email_ach_note migration', () => {
  test('publishes a new active version from the active version (ignoring drafts) and is idempotent', async () => {
    const state = {
      template: { id: 'tpl-1', template_key: 'project.invoice_before_report', active_version_id: 'ver-1' },
      versions: [
        {
          id: 'ver-1',
          template_id: 'tpl-1',
          version_number: 1,
          status: 'active',
          subject: 'Your Waves {{report_type}} is complete — invoice {{invoice_number}}',
          preview_text: 'Pay your invoice online',
          blocks: JSON.stringify([
            { type: 'paragraph', content: 'Hi {{first_name}}' },
            { type: 'paragraph', content: 'Custom staff note: As soon as your invoice is paid, your official report is emailed to you automatically.' },
          ]),
          text_body: 'Custom staff note: As soon as your invoice is paid, your official report is emailed to you automatically.',
        },
        {
          id: 'ver-2-draft',
          template_id: 'tpl-1',
          version_number: 2,
          status: 'draft',
          subject: 'UNPUBLISHED DRAFT SUBJECT',
          preview_text: 'Draft',
          blocks: JSON.stringify([{ type: 'paragraph', content: 'Draft text' }]),
          text_body: null,
        },
      ],
    };

    const makeTrx = () => {
      const trx = (table) => {
        if (table === 'email_templates') {
          let whereObj = {};
          return {
            where(w) { whereObj = w; return this; },
            forUpdate() { return this; },
            async first() { return whereObj.template_key === state.template.template_key ? state.template : null; },
            async update(patch) { Object.assign(state.template, patch); return 1; },
          };
        }
        if (table === 'email_template_versions') {
          let filter = {};
          let notFilter = null;
          let ordered = false;
          return {
            where(w) { filter = { ...filter, ...w }; return this; },
            whereNot(w) { notFilter = w; return this; },
            orderBy() { ordered = true; return this; },
            async first() {
              let rows = state.versions.filter((v) => Object.entries(filter).every(([k, val]) => v[k] === val));
              if (ordered) rows = [...rows].sort((a, b) => b.version_number - a.version_number);
              return rows[0] || null;
            },
            insert(row) {
              const created = { id: `ver-${row.version_number}`, ...row };
              state.versions.push(created);
              return { returning: async () => [created] };
            },
            async update(patch) {
              for (const v of state.versions) {
                const match = Object.entries(filter).every(([k, val]) => v[k] === val);
                const excluded = notFilter && Object.entries(notFilter).every(([k, val]) => v[k] === val);
                if (match && !excluded) Object.assign(v, patch);
              }
              return 1;
            },
          };
        }
        return tableChain(null);
      };
      return trx;
    };

    const knex = {
      schema: { hasTable: jest.fn(async () => true) },
      transaction: jest.fn(async (cb) => cb(makeTrx())),
    };

    await achMigration.up(knex);
    expect(state.versions).toHaveLength(3);
    const active = state.versions.find((v) => v.id === state.template.active_version_id);
    expect(active.version_number).toBe(3);
    expect(active.subject).not.toBe('UNPUBLISHED DRAFT SUBJECT');
    expect(JSON.parse(active.blocks)[1].content).toContain('Custom staff note:');
    expect(JSON.parse(active.blocks)[1].content).toContain('Card or debit unlocks your report in minutes; bank transfers take 3–5 business days to clear.');
    expect(active.text_body).toContain('Custom staff note:');
    expect(active.text_body).toContain('Card or debit unlocks your report in minutes; bank transfers take 3–5 business days to clear.');
    expect(state.versions.find((v) => v.id === 'ver-1').status).toBe('archived');
    expect(state.versions.find((v) => v.id === 'ver-2-draft').status).toBe('draft');

    // Re-running is a no-op because the active version already carries the note.
    await achMigration.up(knex);
    expect(state.versions).toHaveLength(3);
  });

  test('never publishes an unpublished draft when no active version exists', async () => {
    const state = {
      template: { id: 'tpl-1', template_key: 'project.invoice_before_report', active_version_id: null },
      versions: [
        {
          id: 'ver-draft-only',
          template_id: 'tpl-1',
          version_number: 1,
          status: 'draft',
          subject: 'DRAFT ONLY',
          blocks: JSON.stringify([{ type: 'paragraph', content: 'As soon as your invoice is paid, your official report is emailed to you automatically.' }]),
        },
      ],
    };
    const trx = (table) => {
      if (table === 'email_templates') {
        return { where: () => ({ forUpdate: () => ({ first: async () => state.template }) }) };
      }
      if (table === 'email_template_versions') {
        let filter = {};
        return {
          where(w) { filter = { ...filter, ...w }; return this; },
          orderBy() { return this; },
          async first() {
            return state.versions.find((v) => Object.entries(filter).every(([k, val]) => v[k] === val)) || null;
          },
          insert: jest.fn(),
        };
      }
      return tableChain(null);
    };
    await achMigration.up({
      schema: { hasTable: jest.fn(async () => true) },
      transaction: jest.fn(async (cb) => cb(trx)),
    });
    expect(state.versions).toHaveLength(1);
    expect(state.template.active_version_id).toBeNull();
  });
});

describe('20261128223000_wdo_hold_email_ach_note_custom_fallback migration', () => {
  test('appends a notice paragraph before details/cta and updates text_body when staff reworded the template', async () => {
    const state = {
      template: { id: 'tpl-1', template_key: 'project.invoice_before_report', active_version_id: 'ver-1' },
      versions: [
        {
          id: 'ver-1',
          template_id: 'tpl-1',
          version_number: 1,
          status: 'active',
          subject: 'Custom WDO invoice subject',
          preview_text: 'Custom preview',
          blocks: JSON.stringify([
            { type: 'paragraph', content: 'Your official WDO report will be sent once your invoice has been paid.' },
            { type: 'cta', label: 'Pay now', url_variable: 'pay_url' },
          ]),
          text_body: 'Your official WDO report will be sent once your invoice has been paid.',
        },
      ],
    };

    const makeTrx = () => (table) => {
      if (table === 'email_templates') {
        return {
          where() { return this; },
          forUpdate() { return this; },
          async first() { return state.template; },
          async update(patch) { Object.assign(state.template, patch); return 1; },
        };
      }
      if (table === 'email_template_versions') {
        let filter = {};
        let notFilter = null;
        let ordered = false;
        return {
          where(w) { filter = { ...filter, ...w }; return this; },
          whereNot(w) { notFilter = w; return this; },
          orderBy() { ordered = true; return this; },
          async first() {
            let rows = state.versions.filter((v) => Object.entries(filter).every(([k, val]) => v[k] === val));
            if (ordered) rows = [...rows].sort((a, b) => b.version_number - a.version_number);
            return rows[0] || null;
          },
          insert(row) {
            const created = { id: `ver-${row.version_number}`, ...row };
            state.versions.push(created);
            return { returning: async () => [created] };
          },
          async update(patch) {
            for (const v of state.versions) {
              const match = Object.entries(filter).every(([k, val]) => v[k] === val);
              const excluded = notFilter && Object.entries(notFilter).every(([k, val]) => v[k] === val);
              if (match && !excluded) Object.assign(v, patch);
            }
            return 1;
          },
        };
      }
      return tableChain(null);
    };

    const knex = {
      schema: { hasTable: jest.fn(async () => true) },
      transaction: jest.fn(async (cb) => cb(makeTrx())),
    };

    await customFallbackMigration.up(knex);
    expect(state.versions).toHaveLength(2);
    const active = state.versions.find((v) => v.id === state.template.active_version_id);
    const blocks = JSON.parse(active.blocks);
    expect(blocks).toHaveLength(3);
    expect(blocks[0].content).toBe('Your official WDO report will be sent once your invoice has been paid.');
    expect(blocks[1].content).toContain('Card or debit unlocks your report in minutes; bank transfers take 3–5 business days to clear.');
    expect(blocks[2].type).toBe('cta');
    expect(active.text_body).toContain('Your official WDO report will be sent once your invoice has been paid.');
    expect(active.text_body).toContain('Card or debit unlocks your report in minutes; bank transfers take 3–5 business days to clear.');

    // Idempotent on re-run
    await customFallbackMigration.up(knex);
    expect(state.versions).toHaveLength(2);
  });
});
