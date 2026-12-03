/**
 * Positive-WDO treatment follow-up alert (owner 2026-11-28 "ok go").
 * Verifies:
 *  - Raises one internal office alert via raiseAdminAlert on closed WDO with
 *    "Visible evidence of WDO observed" when no recent treatment estimate exists.
 *  - Skips clean WDOs, non-WDO projects, and customers who already have a recent
 *    termite/WDO treatment estimate (while ignoring WDO-only inspection quotes
 *    and rodent bait quotes).
 *  - Selects only real `estimates` schema columns (`estimates.id`, `estimates.estimate_data`).
 *  - Auto-closes cleanly in admin-alert-relevance.js once a treatment estimate
 *    is handed off after the bell.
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
  deliveredTermiteTreatmentEstimate,
  buildPositiveWdoAction,
  notifyPositiveWdoFindingIfNeeded,
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
} = require('../services/wdo-positive-finding-alert');
const relevance = require('../services/admin-alert-relevance');

function estimateChain(rows = []) {
  return {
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
  fn._est = est;
  return fn;
}

beforeEach(() => {
  jest.clearAllMocks();
  NotificationService.notifyAdmin.mockResolvedValue({ id: 'notif-1' });
});

describe('isPositiveWdoProject', () => {
  test('matches WDO projects with any Section 2 visible-evidence variant', () => {
    expect(isPositiveWdoProject({
      project_type: 'wdo_inspection',
      findings: { wdo_finding: 'Visible evidence of WDO observed' },
    })).toBe(true);
    expect(isPositiveWdoProject({
      project_type: 'wdo_inspection',
      findings: { wdo_finding: 'Visible evidence of WDOs was observed as follows' },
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
  test('recognizes termite bait, liquid, spot, trench, pre-slab, foam, Bora-Care, and engineResult.lineItems quotes', () => {
    expect(isTermiteTreatmentEstimate({
      estimate_data: { inputs: { svcTermiteBait: true } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ serviceKey: 'termite_liquid', name: 'Termite Liquid Treatment', price: 1100 }] } } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { specItems: [{ serviceKey: 'onetime_boracare', name: 'Bora-Care Attic Treatment', price: 890 }] } } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { engineResult: { lineItems: [{ service: 'trenching', name: 'Trenching', price: 1450 }] } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { engineResult: { lineItems: [{ service: 'foam_drill', name: 'Termite Foam Service', price: 650 }] } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ name: 'Trenching', price: 1450 }] } } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ name: 'Pre-Slab', price: 980 }] } } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { results: { oneTime: { items: [{ name: 'Trenching', price: 1450 }] } } } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: {
        proposal: {
          enabled: true,
          correctiveWork: [{ description: 'Termite Liquid Barrier Treatment', price: 1850 }],
        },
      },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: {
        proposal: {
          enabled: true,
          programs: [{ service: 'termite', label: 'Quarterly station checks', annual: 600 }],
        },
      },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { inputs: { svcFoamRecurring: true } },
    })).toBe(true);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { engineInputs: { services: { boraCare: true } } },
    })).toBe(true);
  });

  test('ignores WDO-only inspection quotes, rodent bait quotes, stale pre-reprice engineResult, quoteRequiredItems, and plain pest quotes', () => {
    expect(isTermiteTreatmentEstimate({
      pricing_authority: 'SERVER',
      estimate_data: {
        result: { recurring: { services: [{ service: 'pest_control', mo: 59 }] } },
        engineResult: { lineItems: [{ service: 'trenching', name: 'Trenching', price: 1450 }] },
      },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: {
        inputs: { svcBoracare: true },
        engineResult: { quoteRequiredItems: [{ service: 'bora_care', name: 'Bora-Care Wood Treatment Service' }] },
      },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ serviceKey: 'wdo_inspection', service: 'wdo', name: 'WDO Inspection Service', price: 175 }] } } },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { engineResult: { lineItems: [{ service: 'wdo_inspection', name: 'WDO Inspection', price: 175 }] } },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: {
        inputs: { svcBoracare: true },
        engineResult: { lineItems: [{ service: 'bora_care', name: 'Bora-Care Wood Treatment Service', quoteRequired: true, price: null }] },
      },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ name: 'Trenching', price: 0 }] } } },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { recurring: { services: [{ serviceKey: 'rodent_bait', name: 'Rodent Bait Stations', mo: 49 }] } } },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { recurring: { services: [{ serviceKey: 'commercial_rodent_bait', name: 'Commercial Rodent Bait Stations', mo: 89 }] } } },
    })).toBe(false);
    expect(isTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ serviceKey: 'onetime_pest', name: 'One-Time Pest Control', price: 195 }] } } },
    })).toBe(false);
  });
});

describe('buildPositiveWdoAction', () => {
  test('formats short customer name within headline cap and falls back safely on forbidden tokens', () => {
    expect(buildPositiveWdoAction({ first_name: 'Taylor', last_name: 'Brooks' })).toBe('Quote WDO treatment for Taylor B.');
    expect(buildPositiveWdoAction({ first_name: 'bad_snake', last_name: 'Case' })).toBe('Quote WDO treatment after inspection');
    expect(buildPositiveWdoAction(null)).toBe('Quote WDO treatment after inspection');
  });
});

describe('notifyPositiveWdoFindingIfNeeded', () => {
  const positiveProject = {
    id: '11111111-1111-4111-8111-111111111111',
    customer_id: '22222222-2222-4222-8222-222222222222',
    project_type: 'wdo_inspection',
    findings: { wdo_finding: 'Visible evidence of WDO observed' },
  };

  test('raises one structured Estimates alert when only a WDO-only quote exists and queries valid columns', async () => {
    const knex = makeKnex({
      estimates: [{
        id: 'e-wdo',
        estimate_data: { result: { oneTime: { items: [{ serviceKey: 'wdo_inspection', name: 'WDO Inspection' }] } } },
      }],
    });
    const res = await notifyPositiveWdoFindingIfNeeded({ project: positiveProject, knex });
    expect(res.raised).toBe(true);
    expect(knex._est.select).toHaveBeenCalledWith('estimates.id', 'estimates.estimate_data', 'estimates.pricing_authority');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe(ALERT_CATEGORY);
    expect(title).toBe('Estimates — Quote WDO treatment for Taylor B.');
    expect(body).toBe('WDO inspection found visible WDO evidence with no treatment quote on file.');
    expect(opts.link).toBe(`/admin/projects?projectId=${positiveProject.id}`);
    expect(opts.bellDefault).toBe(true);
    expect(opts.dedupeKey).toBe(`${DEDUPE_PREFIX}${positiveProject.id}`);
    expect(opts.metadata.doneWhen).toBe(ALERT_DONE_WHEN);
    expect(opts.metadata.customerId).toBe(positiveProject.customer_id);
    expect(opts.metadata.draftQuoteLink).toBe(`/admin/estimates?new=1&customerId=${positiveProject.customer_id}&serviceInterest=termite_treatment`);
  });

  test('skips alert when a recent termite treatment estimate already exists', async () => {
    const knex = makeKnex({
      estimates: [{ id: 'e-termite', estimate_data: { inputs: { svcTermiteBait: true } } }],
    });
    const res = await notifyPositiveWdoFindingIfNeeded({ project: positiveProject, knex });
    expect(res).toEqual({ raised: false, reason: 'termite_estimate_exists' });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('does NOT skip alert when customer only has a rodent bait quote', async () => {
    const knex = makeKnex({
      estimates: [{ id: 'e-rodent', estimate_data: { result: { recurring: { services: [{ serviceKey: 'rodent_bait', name: 'Rodent Bait' }] } } } }],
    });
    const res = await notifyPositiveWdoFindingIfNeeded({ project: positiveProject, knex });
    expect(res.raised).toBe(true);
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
  test('classifies positive WDO bells and settles once a treatment estimate is handed off', () => {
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

  test('deliveredTermiteTreatmentEstimate checks sendSnapshot scope/scopeHistory and ignores unsent proposal edits', () => {
    const bellAt = '2026-11-28T12:00:00Z';
    // Non-treatment estimate delivered after bell, then proposal edited in place to add termite WITHOUT resending -> false
    expect(deliveredTermiteTreatmentEstimate({
      estimate_data: {
        proposal: {
          enabled: true,
          correctiveWork: [{ description: 'Termite Liquid Barrier Treatment', price: 1850 }],
        },
        sendSnapshot: {
          scope: { lines: [{ identity: { service: 'pest_control' }, names: ['Pest Control'], recurring: true, oneTime: false }] },
          scopeHistory: [{
            deliveredAt: '2026-11-28T13:00:00Z',
            scope: { lines: [{ identity: { service: 'pest_control' }, names: ['Pest Control'], recurring: true, oneTime: false }] },
          }],
        },
      },
    }, bellAt)).toBe(false);

    // Delivered scope actually carried priced termite trenching after bell (object identity) -> true
    expect(deliveredTermiteTreatmentEstimate({
      estimate_data: {
        sendSnapshot: {
          scopeHistory: [{
            deliveredAt: '2026-11-28T14:00:00Z',
            scope: { lines: [{ identity: { service: 'trenching' }, names: ['Liquid Barrier'], recurring: false, oneTime: true }] },
          }],
        },
      },
    }, bellAt)).toBe(true);

    // Authored commercial termite program with custom label delivered after bell -> true
    expect(deliveredTermiteTreatmentEstimate({
      estimate_data: {
        sendSnapshot: {
          scopeHistory: [{
            deliveredAt: '2026-11-28T14:00:00Z',
            scope: { lines: [{ authored: true, names: ['Quarterly station checks', 'termite', 'Termite'], recurring: true, oneTime: false }] },
          }],
        },
      },
    }, bellAt)).toBe(true);

    // WDO-only delivered scope (object identity) or missing sendSnapshot -> false
    expect(deliveredTermiteTreatmentEstimate({
      estimate_data: {
        sendSnapshot: {
          scope: { lines: [{ identity: { service: 'wdo_inspection' }, names: ['WDO Inspection'], recurring: false, oneTime: true }] },
        },
      },
    }, bellAt)).toBe(false);
    expect(deliveredTermiteTreatmentEstimate({
      estimate_data: { result: { oneTime: { items: [{ name: 'Trenching', price: 1450 }] } } },
    }, bellAt)).toBe(false);
  });
});
