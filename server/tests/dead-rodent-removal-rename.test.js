/**
 * "Dead Rodent Removal & Odor Treatment" became "Dead Rodent Removal" (owner 2026-12-24). New work carries the new
 * name; a visit booked before keeps the old one, so every reader that goes by name must accept both.
 */
jest.mock('../models/db', () => jest.fn());

const migration = require('../models/migrations/20261224220000_dead_rodent_removal_rename');
const seed = require('../models/migrations/20261029130000_dead_rodent_removal_catalog');
const { SERVICE_RENAMES, counterpartServiceName } = require('../config/service-name-aliases');
const { serviceNameCandidates } = require('../services/service-completion-profiles');
const { filterAndRankServices } = require('../../shared/service-search.cjs');
const TaxCalculator = require('../services/tax-calculator');
const { serviceNameKey } = require('../services/call-one-time-job');
const { judgePrice, judgeService } = require('../services/call-booking-check')._private;
const expectedMinutes = require('../services/scheduling/expected-service-minutes');
const { requestedServiceLines } = require('../routes/admin-schedule')._test;
const { resolveCloseoutRequirementsForJobs } = require('../services/service-closeout-requirements');
const { normalizeBookingServiceKey, canonicalBookingServiceLabel } = require('../routes/booking')._internals;

const KEY = 'rodent_dead_animal_removal';
const OLD = 'Dead Rodent Removal & Odor Treatment';
const NEW = 'Dead Rodent Removal';

function fakeKnex(db) {
  const knex = (table) => {
    let cond = {};
    const hits = () => db[table].filter((r) => Object.entries(cond).every(([k, v]) => r[k] === v));
    const q = {
      where(c) { cond = { ...cond, ...c }; return q; },
      first: async () => hits()[0],
      update: async (patch) => { const rows = hits(); rows.forEach((r) => Object.assign(r, patch)); return rows.length; },
    };
    return q;
  };
  knex.schema = { hasTable: async (t) => t in db };
  knex.fn = { now: () => 'now' };
  return knex;
}

const live = () => ({
  services: [
    { service_key: KEY, name: OLD, description: seed.SERVICE.description, internal_notes: seed.SERVICE.internal_notes, base_price: 199 },
    { service_key: 'rodent_trapping', name: 'Rodent Trapping Service', internal_notes: '$169 alone / $119 riding' },
  ],
  pricing_config: [{ config_key: KEY, name: `${OLD} (fixed tier prices)`, data: { reachable: { alone: 199 } } }],
});

describe('20261224220000 rename', () => {
  test('renames the catalog and price rows and corrects the retired prices in the staff notes, nothing else', async () => {
    const db = live();
    await migration.up(fakeKnex(db));
    expect(db.services[0]).toMatchObject({ name: NEW, description: seed.SERVICE.description, base_price: 199 });
    expect(db.services[0].internal_notes).toContain('Easy reach 45 min $199; attic search 90 min $299; in a wall or ceiling = custom quote.');
    expect(db.services[0].internal_notes).not.toMatch(/169|119|269|219|riding/);
    expect(db.pricing_config[0]).toMatchObject({ name: `${NEW} (fixed tier prices)`, data: { reachable: { alone: 199 } } });
    expect(db.services[1]).toEqual(live().services[1]);
  });

  test('a name staff changed by hand is left alone, and missing tables are skipped', async () => {
    const db = live();
    db.services[0].name = 'Dead Critter Pickup';
    await migration.up(fakeKnex(db));
    expect(db.services[0].name).toBe('Dead Critter Pickup');
    await expect(migration.up(fakeKnex({}))).resolves.toBeUndefined();
  });

  test('down() restores the names', async () => {
    const db = live();
    await migration.up(fakeKnex(db));
    await migration.down(fakeKnex(db));
    expect([db.services[0].name, db.pricing_config[0].name]).toEqual([OLD, `${OLD} (fixed tier prices)`]);
  });
});

describe('both names keep working', () => {
  test('the runtime rename list is the migration rename', () => {
    expect(SERVICE_RENAMES).toContainEqual([migration.NAMES[0].from, migration.NAMES[0].to]);
  });

  test('each name resolves to the other when a visit has no catalog link', () => {
    expect(counterpartServiceName(OLD)).toBe(NEW);
    expect(serviceNameCandidates(OLD)).toContain(NEW);
    expect(serviceNameCandidates(NEW)).toContain(OLD);
  });

  // No service_id on the visit: the closeout rules come from the catalog row its name points at.
  test.each([[OLD, NEW], [NEW, NEW], [NEW, OLD], [OLD.toLowerCase(), NEW], [NEW.toUpperCase(), NEW], [NEW.toLowerCase(), OLD]])('a visit named "%s" gets the closeout rules of the row named "%s"', async (visitName, rowName) => {
    const row = { id: 'svc-1', ...seed.SERVICE, ...seed.CLOSEOUT, name: rowName };
    const knex = () => {
      let names = [];
      const q = {
        select: () => q,
        where(fn) { fn({ whereIn: (_col, list) => { names = list; } }); return q; },
        catch: () => q,
        then: (resolve) => resolve(names.includes(row.name) ? [row] : []),
      };
      return q;
    };
    const rules = (await resolveCloseoutRequirementsForJobs([{ id: 'v1', service_type: visitName }], { knex })).get('v1');
    expect(rules).toMatchObject({ requiresApplicationLog: false, requiresCustomerNotice: false, requiresLicense: true, licenseCategory: 'GHP' });
  });

  test.each([OLD, NEW, 'Dead Rodent Removal & Odor Control'])('a booking request that only sends the label "%s" is accepted under the new name', (label) => {
    expect(normalizeBookingServiceKey(label)).toBe(KEY);
    expect(canonicalBookingServiceLabel(label)).toBe(NEW);
  });

  describe('scheduling minutes for a visit that only has a name', () => {
    const row = (name, min = 45, max = 75) => ({ service_key: KEY, name, min_duration_minutes: min, max_duration_minutes: max });
    const minutes = async (rows, serviceType) => {
      expectedMinutes.clearExpectedServiceMinutesCache();
      return expectedMinutes.expectedServiceMinutes(() => ({ select: async () => rows }), { serviceType, windowMinutes: 90 });
    };
    afterEach(() => expectedMinutes.clearExpectedServiceMinutesCache());

    test.each([[OLD, NEW], [NEW, NEW], [NEW, OLD]])('"%s" reads the row named "%s"', async (visitName, rowName) => {
      expect(await minutes([row(rowName)], visitName)).toBe(60);
    });

    test('a name two rows share still resolves to nothing, even when the other name has one row', async () => {
      expect(await minutes([row(NEW), row(NEW)], OLD)).toBe(90);
      expect(await minutes([row(OLD), row(OLD), row(NEW)], OLD)).toBe(90);
    });
  });

  test('the double-booking check sees both names as the same service', () => {
    const both = [OLD, NEW].map((n) => n.toLowerCase()).sort();
    for (const name of [OLD, NEW]) {
      const lines = requestedServiceLines(name, null, []);
      expect([...lines.names].sort()).toEqual(both);
      expect([...lines.idlessNames].sort()).toEqual(both);
    }
    expect(requestedServiceLines('Rodent Trapping Service', 'svc-9', []).names).toEqual(['rodent trapping service']);
  });

  test('typing the whole old name in the service picker still finds it', () => {
    const rows = [{ name: NEW, service_key: KEY, category: 'rodent' }, { name: 'Rodent Trapping Service', service_key: 'rodent_trapping', category: 'rodent' }];
    expect(filterAndRankServices(rows, OLD).map((r) => r.service_key)).toEqual([KEY]);
  });

  describe('the check for a phone booking whose call stated a price the visit does not have', () => {
    const term = { amount_usd: 299, amount_max_usd: null, unit: 'one_time', accepted: true, stated_by: 'agent' };
    const booked = ({ heard = OLD, label = OLD, row = NEW } = {}) => ({
      id: 'v1', status: 'confirmed', estimated_price: null, service_type: label, row_name: row, row_service_key: KEY, row_billing_type: 'one_time',
      v2_extraction_status: 'valid',
      ai_extraction_enriched: { service_request: { specific_service_name: heard, service_intent: 'active_infestation_treatment', quoted_price_usd: null, price: term, prices: [term] } },
    });
    const billing = new Map([[serviceNameKey(NEW), 'one_time']]);

    test.each([
      ['call and visit from before the rename', {}],
      ['call and visit from after it', { heard: NEW, label: NEW }],
      ['old call, visit relabeled since', { label: NEW }],
    ])('still alerts: %s', (_name, over) => {
      expect(judgePrice(booked(over), billing)).toEqual({ verdict: 'problem', amount: 299 });
    });

    test('another service, or a name the catalog holds under two billing types, still says nothing', () => {
      expect(judgePrice(booked({ heard: 'Rodent Trapping Service' }), billing).verdict).toBe('unknown');
      expect(judgePrice(booked(), new Map([[serviceNameKey(NEW), null]])).verdict).toBe('unknown');
    });

    test('a plan visit whose call named the old one-time service is still a problem', () => {
      expect(judgeService({ ...booked({ row: 'Monthly Pest Control Service' }), row_billing_type: 'recurring' }, billing).verdict).toBe('problem');
    });
  });

  // The tax rule is found by looking for the visit's name inside the rule's label, so the label must keep the long name.
  test.each([OLD, NEW])('%s still finds its tax rule', async (serviceType) => {
    const rule = { service_key: KEY, service_label: seed.SERVICE.name, is_taxable: true, residential_taxable: false };
    const conn = () => {
      let match = false;
      const like = (value, pattern) => value.toLowerCase().includes(pattern.replace(/%/g, '').toLowerCase());
      const group = {
        where(col, v) { match ||= rule[col] === v; return group; },
        orWhere(col, op, v) { match ||= v === undefined ? rule[col] === op : like(rule[col], v); return group; },
      };
      return { where(fn) { fn.call(group); return this; }, first: async () => (match ? rule : undefined) };
    };
    expect(migration.NAMES.map((n) => n.table)).not.toContain('service_taxability');
    await expect(TaxCalculator.serviceNotTaxable(conn, serviceType, false)).resolves.toMatchObject({ taxable: false });
    await expect(TaxCalculator.serviceNotTaxable(conn, serviceType, true)).resolves.toBeNull();
  });
});

test.each(['dead animal', 'dead rat', 'dead rodent', 'dead mouse', 'odor'])('the New Appointment search finds it for "%s"', (query) => {
  const catalog = [
    { service_key: KEY, name: NEW, short_name: NEW, category: 'rodent' },
    { service_key: 'rodent_trapping', name: 'Rodent Trapping Service', category: 'rodent' },
    { service_key: 'pest_general_quarterly', name: 'Quarterly Pest Control Service', category: 'pest_control' },
  ];
  expect(filterAndRankServices(catalog, query, { includeDescription: false })[0]?.service_key).toBe(KEY);
});
