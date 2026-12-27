// Owner 2026-11-26 ("EVERYTHING SHOULD ONLY BE WARNED, NEVER BLOCKED FROM USING, FOR NOW"): the lawn closeout no longer refuses
// for oxadiazon on a home lawn or a bermuda removal step past its limit; each is an application-limit finding with an advisory
// line for the tech and one office alert. (The pair and area data-entry checks stay refusals.) Stock below zero on any visit is
// in pest-stock-advisory.test.js; the cap re-check in the transaction is in lawn-bermuda-removal.db.test.js.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: jest.fn(async () => ({ id: 'alert-1' })),
}));

const fs = require('fs');
const path = require('path');
const compose = require('../services/admin-alert-compose');
const prohibited = require('../services/lawn-prohibited-products');
const { notifyOfficeOfLimitFindings } = require('../services/complete-scheduled-service');

const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
const svc = { id: 'visit-1', customer_id: 'customer-1', service_type: 'Lawn Care' };
const record = { id: 'record-1' };
afterEach(() => jest.clearAllMocks());

describe('oxadiazon on a home lawn: recorded, flagged, alerted', () => {
  const finding = prohibited.lawnProhibitedProductFinding({ ...prohibited.lawnProhibitedProductBlock({ name: 'Ronstar G' }), productId: 'r1' });

  test('one office alert says the label prohibits residential use, and the alert rules accept it', async () => {
    await notifyOfficeOfLimitFindings({ svc, record, findings: [finding] });
    expect(compose.raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = compose.raiseAdminAlert.mock.calls[0];
    expect(category).toBe('service');
    expect(spec).toMatchObject({ action: 'review Ronstar G label use', why: 'Ronstar G was recorded on a home lawn, and its label prohibits residential use.', severity: 'needs-you' });
    expect(opts.detail).toContain('The label prohibits residential use');
    expect(opts.dedupeKey).toBe('application-limit-finding:record-1:application_limit_exceeded:r1:label_prohibits_residential');
    expect(() => compose.composeAdminAlert(spec)).not.toThrow();
  });

  test('the closeout no longer returns the 400 or the payload for it', () => {
    expect(source).not.toContain('lawnProhibitedProductsBlockPayload');
    expect(prohibited.lawnProhibitedProductsBlockPayload).toBeUndefined();
  });
});

describe('a bermuda removal step past its limit: recorded, flagged, alerted', () => {
  const message = 'Recognition: only 21 days since last app (min 42).';
  test('the preflight turns cap, not-configured, pair, and area messages into non-blocking warnings (owner 2026-11-26)', () => {
    expect(source).toContain('if (bermudaLimitMessage) {');
    expect(source).toContain('bermudaConfigFinding(bermudaLimitMessage)');
    expect(source).toContain('bermudaStepFinding(bermudaLimitMessage)');
    expect(source).toContain('if (bermudaAreaMessage) {');
    expect(source).toContain('enforceStepLimitsInTransaction(trx, products, { serviceId: svc.id })');
  });

  test('missing Bermuda limits configuration emits a distinct config warning rather than application_limit_exceeded (P1-4)', async () => {
    const { bermudaConfigFinding } = require('../services/complete-scheduled-service');
    const notCfg = require('../services/lawn-bermuda-removal').NOT_CONFIGURED_MESSAGE;
    const finding = bermudaConfigFinding(notCfg);
    expect(finding.code).toBe('bermuda_config_warning');
    expect(finding.limitType).toBe('bermuda_limits_not_configured');
    await notifyOfficeOfLimitFindings({ svc, record, findings: [finding] });
    const [, spec, opts] = compose.raiseAdminAlert.mock.calls[0];
    expect(spec).toMatchObject({
      action: 'verify Bermuda removal limits configuration',
      why: 'Bermuda removal limits were not configured, so yearly and 42-day limits could not be checked.',
      doneWhen: 'limits_checked',
    });
    expect(opts.detail).toContain(notCfg);
    expect(() => compose.composeAdminAlert(spec)).not.toThrow();
  });

  test('one office alert names the limit, and the alert rules accept it', async () => {
    const eligible = require('../services/complete-scheduled-service');
    expect(eligible).toBeDefined();
    const finding = { code: 'application_limit_exceeded', limitType: 'bermuda_step_limit', productName: 'Bermuda removal', reason: message };
    await notifyOfficeOfLimitFindings({ svc, record, findings: [finding] });
    const [, spec, opts] = compose.raiseAdminAlert.mock.calls[0];
    expect(spec).toMatchObject({ action: 'review Bermuda removal over its limit', why: 'Bermuda removal was recorded past its yearly or 42-day limit.' });
    expect(opts.detail).toContain(message);
    expect(() => compose.composeAdminAlert(spec)).not.toThrow();
  });
});

describe('a flagged over-ceiling line refutes the provisional WaveGuard shortfall (owner 2026-11-26)', () => {
  test('the reconcile treats not_deducted_implausible as a locked outcome that supersedes the preflight shortfall block', () => {
    expect(source).toContain("['deducted', 'deducted_insufficient_stock', 'not_deducted_counted', 'not_deducted_implausible'].includes(");
  });
});

describe('what the technician and the office see', () => {
  const { deductionAdvisoryMessages } = require('../services/complete-scheduled-service');
  const flagged = { status: 'not_deducted_implausible', warning: '101 lb of Celsius WG across 2 lines is too much for one visit, so stock was not changed. Check the amounts.' };
  const short = { status: 'deducted_insufficient_stock', productName: 'Taurus SC', stockAfter: -3, deductedAmount: 4, inventoryUnit: 'fl_oz' };

  test('a product\'s combined lines show one flagged-amount warning; a shortfall shows only where the visit has no WaveGuard stock advisory', () => {
    expect(deductionAdvisoryMessages([flagged, { ...flagged }, { status: 'deducted' }])).toEqual([flagged.warning]);
    expect(deductionAdvisoryMessages([short])).toEqual([]);
    expect(deductionAdvisoryMessages([short], { shortfalls: true })).toEqual(['Taurus SC went to -3 fl_oz on hand after deducting 4 fl_oz.']);
    expect(deductionAdvisoryMessages(undefined)).toEqual([]);
  });

  test('a free-text oxadiazon name does not share an alert key with another (the key falls back to the name)', async () => {
    const a = prohibited.lawnProhibitedProductFinding({ productName: 'Ronstar G' });
    const b = prohibited.lawnProhibitedProductFinding({ productName: 'LESCO Ronstar 20-1-20' });
    await notifyOfficeOfLimitFindings({ svc, record, findings: [a, b] });
    const keys = compose.raiseAdminAlert.mock.calls.map(([, , opts]) => opts.dedupeKey);
    expect(new Set(keys).size).toBe(2);
  });
});

describe('a name the alert rules refuse still alerts, in plain words', () => {
  test('"Ronstar G [granular]" falls back to a plain headline and why, and the alert rules accept them', async () => {
    await notifyOfficeOfLimitFindings({ svc, record, findings: [prohibited.lawnProhibitedProductFinding({ productName: 'Ronstar G [granular]', productId: 'r1' })] });
    const [, spec, opts] = compose.raiseAdminAlert.mock.calls[0];
    expect(spec).toMatchObject({ action: 'review a product label use', why: 'A product was recorded on a home lawn, and its label prohibits residential use.' });
    expect(opts.detail).toContain('Ronstar G [granular]');
    expect(() => compose.composeAdminAlert(spec)).not.toThrow();
  });
});

// Owner 2026-12-26, about a finished visit's product warnings: "i just want an admin notification, thats it".
describe('the findings only the office hears of', () => {
  const office = require('../services/completion-office-findings');
  const line = (over, message) => ({ code: 'application_limit_yearly_chemical_sum', family: 'celsius_lawn_amount', productName: 'Celsius WG', over, message });
  const YEAR = "Celsius WG: 114 g recorded on this lawn in the last 365 days. The label allows 12.2 g a year on 2,537 sq ft, so it is over the yearly limit. Check 4 oz on Sep 26, 2026: more than a full year's amount in one entry. Warning only.";

  test('each kind is one alert in words the alert rules accept, linked to the customer', async () => {
    const findings = [
      ...office.yearlySumFindings([line(true, YEAR), line(false, 'at the maximum')], 'p-cel'),
      ...office.bermudaRateFindings([{ message: 'm', current: 0.15, max: 0.1437 }, { message: 'at 95%', current: 0.14, max: 0.1437 }]),
      ...office.savedRuleFindings({
        blackout: { advisory: true, blocks: [{ code: 'nitrogen_blackout', message: 'the plan' }, { code: 'actual_nitrogen_blackout', message: 'Fixture County restricts nitrogen; actual completion products include nitrogen.' }, { code: 'actual_north_port_product_window', message: 'Fixture TECH is recorded as applied, but North Port holds this product; the plan held it back.' }] },
        nLimit: { advisory: true, blocks: [{ code: 'unquantified_liquid_nitrogen', message: 'Fixture Feed was applied in an amount the nutrient ledger cannot convert' }, { code: 'actual_annual_n_budget_exceeded', message: 'y', pounds: { added: '0.50', total: '4.50', limit: 4 } }] },
        manager: { advisory: true, blocks: [{ code: 'off_protocol_product', message: 'plan' }, { code: 'high_rate_application', productId: 'p-1', productName: 'Fixture SC', message: 'Fixture SC rate 5 oz/1k exceeds label max 3 oz/1k.' }, { code: 'successive_application_limit', productId: 'p-2', productName: 'Fixture WG', message: 'x', evidence: { limit: 2 } }] },
        treeShrub: [{ code: 'tree_shrub_np_blackout', message: 'x' }, { code: 'tree_shrub_pollinator_block', message: 'x' }, { code: 'tree_shrub_photos_required', message: 'x' }],
      }),
    ];
    await notifyOfficeOfLimitFindings({ svc, record, findings });
    const calls = compose.raiseAdminAlert.mock.calls;
    for (const [, spec] of calls) {
      expect(() => compose.composeAdminAlert(spec)).not.toThrow();
      expect(spec.link).toBe('/admin/customers?customerId=customer-1');
    }
    expect(calls.map(([, spec]) => spec.action)).toEqual(['review Celsius WG yearly amount', 'review Recognition yearly amount', 'review a product used during a ban', 'review an insect product used near bees', 'review yearly nitrogen on a lawn', 'review nitrogen not counted on a lawn', 'review Fixture SC label rate', 'review Fixture WG uses in a row']);
    // A shared total: the product took part in it, and may be under its own maximum.
    expect(calls[0][1].why).toBe('With Celsius WG, this property is over a yearly maximum.');
    const details = calls.map(([, , opts]) => opts.detail);
    expect(details[0]).toContain('Check 4 oz on Sep 26, 2026');
    expect(details[0]).not.toContain('Warning only');
    expect(details[2]).toContain('Fixture County restricts nitrogen on this date, and a product with nitrogen was recorded.');
    expect(details[2]).toContain('Fixture TECH was recorded, and North Port holds that product from June to September.');
    expect(details[2]).toContain('Nitrogen and phosphorus are banned on trees and shrubs here from June 1 through September 30');
    expect(details[4]).toContain('which makes 4.50 for the year. The limit is 4.');
    expect(details[5]).toMatch(/^Fixture Feed was recorded in an amount/);
    expect(details[6]).toContain('Fixture SC rate 5 oz per 1,000 sq ft is over the label maximum of 3 oz per 1,000 sq ft.');
    expect(details[7]).toContain('no more than 2 in a row');
    expect(calls[0][2].dedupeKey).toBe('application-limit-finding:record-1:application_limit_yearly_chemical_sum:celsius_lawn_amount:yearly_chemical_sum');
  });

  test('two products of one shared total ring once, and not at all when either already rings for its own yearly rate', () => {
    const pair = ['a', 'b'].flatMap((id) => office.yearlySumFindings([line(true, YEAR)], id));
    expect(office.oneEach(pair)).toHaveLength(1);
    for (const productId of ['a', 'b']) expect(office.notAlreadyRung(pair, [{ limitType: 'annual_max_rate', productId }])).toEqual([]);
    expect(office.notAlreadyRung(pair, [{ limitType: 'annual_max_apps', productId: 'a' }])).toHaveLength(2);
  });

  test('a long catalog name still fits the headline', async () => {
    await notifyOfficeOfLimitFindings({ svc, record, findings: office.yearlySumFindings([{ ...line(true, YEAR), productName: 'Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide' }], 'p-a') });
    expect(() => compose.composeAdminAlert(compose.raiseAdminAlert.mock.calls[0][1])).not.toThrow();
  });

  test('nothing banned, a plan-only line, or one an admin approved at the closeout: no alert', () => {
    const blocks = [{ code: 'actual_nitrogen_blackout', message: 'a; b' }];
    expect(office.savedRuleFindings({ blackout: null, nLimit: null })).toEqual([]);
    expect(office.savedRuleFindings({ blackout: { advisory: true, blocks: [{ code: 'nitrogen_blackout', message: 'plan' }] }, nLimit: null })).toEqual([]);
    expect(office.savedRuleFindings({ blackout: { blocks, approvedByRole: 'admin' }, nLimit: null })).toEqual([]);
  });
});
