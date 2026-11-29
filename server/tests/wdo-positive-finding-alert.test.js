/**
 * Positive-WDO termite treatment follow-up alert (owner 2026-11-28 "ok go").
 * Verifies:
 *  - Raises one internal office alert via raiseAdminAlert on closed WDO with
 *    "Visible evidence of WDO observed" when no recent termite estimate exists.
 *  - Skips clean WDOs, non-WDO projects, and customers who already have a recent
 *    termite treatment estimate (while ignoring WDO-only inspection quotes).
 *  - Auto-closes cleanly in admin-alert-relevance.js once a termite treatment
 *    estimate is handed off after the bell.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn().mockResolvedValue({ id: 'notif-1' }),
}));

const NotificationService = require('../services/notification-service');
const {
  isPositiveWdoProject,
  isTermiteTreatmentEstimate,
  buildPositiveWdoAction,
  notifyPositiveWdoFindingIfNeeded,
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
} = require('../services/wdo-positive-finding-alert');
const relevance = require('../services/admin-alert-relevance');

function estimateChain(rows = []) {
  const c = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orWhere: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    select: jest.fn().mockResolvedValue(rows),
    first: jest.fn().mockResolvedValue(rows[0] || null),
  };
  return c;
}

function makeKnex({ estimates = [], customer = { id: 'c1', first_name: 'Taylor', last_name: 'Brooks' } } = {}) {
  const est = estimateChain(estimates);
  const cust = {
    where: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(customer),
  };
  const fn = jest.fn((table) => {
    if (String(table).startsWith('estimates')) return est;
    if (String(table).startsWith('customers')) return cust;
    return estimateChain([]);
  });
  fn.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return fn;
}

beforeEach(() => {
  jest.clearAllMocks();
  NotificationService.notifyAdmin.mockResolvedValue({ id: 'notif-1' });
});

describe('isPositiveWdoProject', () => {
  test('matches only WDO projects with visible WDO evidence', () => {
    expect(isPositiveWdoProject({
      project_type: 'wdo_inspection',
      findings: { wdo_finding: 'Visible evidence of WDO observed' },
    })).toBe(true);
    expect(isPositiveWdoProject({
      project_type: 'wdo_inspection',
      findings: JSON.stringify({ wdo_finding: 'Visible evidence of WDO observed' }),
    })).toBe(true);
    expect(isPositiveWdoProject({
      project_type: 'wdo_inspection',
      findings: { wdo_finding: 'No visible signs of WDO observed' },
    })).toBe(false);
    expect(isPositiveWdoProject({
      project_type: 'pest_inspection',
      findings: { wdo_finding: 'Visible evidence of WDO observed' },
    })).toBe(false);
  });
});

describe('isTermiteTreatmentEstimate', () => {
  test('recognizes termite bait, liquid, spot, trench, and Bora-Care quotes', () => {
    expect(isTermiteTreatmentEstimate({
      estimate_data: { inputs: { svcTermiteBait: true } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ serviceKey: 'termite_liquid', name: 'Termite Liquid Treatment' }] } } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { specItems: [{ serviceKey: 'onetime_boracare', name: 'Bora-Care Attic Treatment' }] } } },
    })).toBe(true);
  });

  test('does NOT treat a WDO-only inspection quote or plain pest quote as termite treatment', () => {
    expect(isTermiteTreatmentEstimate({
      estimate_data: { oneTimeServices: [{ serviceKey: 'wdo_inspection', name: 'WDO Inspection Service' }] },
      title: 'WDO Inspection',
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { oneTimeServices: [{ serviceKey: 'onetime_pest', name: 'One-Time Pest Control' }] },
      title: 'General Pest Control',
    })).toBe(false);
  });
});

describe('buildPositiveWdoAction', () => {
  test('formats short customer name within headline cap and falls back safely on forbidden tokens', () => {
    expect(buildPositiveWdoAction({ first_name: 'Taylor', last_name: 'Brooks' })).toBe('Quote termite treatment for Taylor B.');
    expect(buildPositiveWdoAction({ first_name: 'bad_snake', last_name: 'Case' })).toBe('Quote termite treatment after WDO');
    expect(buildPositiveWdoAction(null)).toBe('Quote termite treatment after WDO');
  });
});

describe('notifyPositiveWdoFindingIfNeeded', () => {
  const positiveProject = {
    id: '11111111-1111-4111-8111-111111111111',
    customer_id: '22222222-2222-4222-8222-222222222222',
    project_type: 'wdo_inspection',
    findings: { wdo_finding: 'Visible evidence of WDO observed' },
  };

  test('raises one structured Estimates alert when no recent termite treatment quote exists', async () => {
    const knex = makeKnex({
      estimates: [{ id: 'e-wdo', estimate_data: { oneTimeServices: [{ serviceKey: 'wdo_inspection', name: 'WDO Inspection' }] } }],
    });
    const res = await notifyPositiveWdoFindingIfNeeded({ project: positiveProject, knex });
    expect(res.raised).toBe(true);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe(ALERT_CATEGORY);
    expect(title).toBe('Estimates — Quote termite treatment for Taylor B.');
    expect(body).toBe('WDO inspection found visible termite evidence with no termite quote on file.');
    expect(opts.link).toBe(`/admin/projects?projectId=${positiveProject.id}`);
    expect(opts.dedupeKey).toBe(`${DEDUPE_PREFIX}${positiveProject.id}`);
    expect(opts.metadata.doneWhen).toBe(ALERT_DONE_WHEN);
    expect(opts.metadata.customerId).toBe(positiveProject.customer_id);
  });

  test('skips alert when a recent termite treatment estimate already exists', async () => {
    const knex = makeKnex({
      estimates: [{ id: 'e-termite', estimate_data: { inputs: { svcTermiteBait: true } } }],
    });
    const res = await notifyPositiveWdoFindingIfNeeded({ project: positiveProject, knex });
    expect(res).toEqual({ raised: false, reason: 'termite_estimate_exists' });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('skips clean WDO reports with no visible signs', async () => {
    const knex = makeKnex();
    const res = await notifyPositiveWdoFindingIfNeeded({
      project: { ...positiveProject, findings: { wdo_finding: 'No visible signs of WDO observed' } },
      knex,
    });
    expect(res).toEqual({ raised: false, reason: 'not_positive_wdo' });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });
});

describe('admin-alert-relevance wdo_positive_finding class', () => {
  test('classifies positive WDO bells and settles once a termite treatment estimate is handed off', () => {
    const row = {
      id: 'n-1',
      category: ALERT_CATEGORY,
      created_at: '2026-11-28T12:00:00Z',
      metadata: {
        dedupeKey: `${DEDUPE_PREFIX}11111111-1111-4111-8111-111111111111`,
        customerId: '22222222-2222-4222-8222-222222222222',
        doneWhen: ALERT_DONE_WHEN,
      },
    };
    const cls = relevance.classify(row);
    expect(cls?.key).toBe('wdo_positive_finding');
    expect(cls.rule({ meta: row.metadata, quoteHandedOff: false })).toBeNull();
    expect(cls.rule({ meta: row.metadata, quoteHandedOff: true })).toBe('Termite estimate was sent');
  });
});
