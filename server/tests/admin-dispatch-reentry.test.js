/**
 * Admin re-entry correction (adjustable interior/exterior dry-down windows).
 *
 * Owner rule 2026-08-03: interior and exterior spray re-entry both default
 * to 30 minutes, and an admin can adjust either per visit — mirroring the
 * time-on-site correction's after-the-fact leg:
 *  - PATCH /:serviceId/reentry corrects a completed row's report advisory.
 *    Pure data write — no status transition, no markComplete, NO customer
 *    communications. Admin-only, validated fail-closed.
 *  - The typed windows are authoritative on every read surface: the stored
 *    `reentry_adjusted: true` marker short-circuits scope-derived zeroing in
 *    normalizeAdvisoryForTreatmentScope.
 *
 * Mirrors the time-on-site suite's layers: pure helpers from the route's
 * _test bag, source-contract pins on the route wiring, and a behavioral
 * drive of the PATCH handler against a scripted knex mock.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

// The PATCH behavioral tests drive the real route handler — the module-level
// db is swapped per test via this holder (permissive default so the huge
// route module's dependency tree loads without a database).
let mockDbCurrent = null;
jest.mock('../models/db', () => {
  const defaultChain = () => {
    const chain = {};
    const methods = [
      'where', 'whereIn', 'whereNot', 'whereNull', 'whereNotNull', 'andWhere',
      'orWhere', 'join', 'leftJoin', 'select', 'orderBy', 'groupBy', 'limit',
      'offset', 'update', 'insert', 'del', 'onConflict', 'merge', 'ignore',
    ];
    for (const m of methods) chain[m] = () => chain;
    chain.first = async () => null;
    chain.returning = async () => [];
    chain.count = async () => [{ count: 0 }];
    chain.columnInfo = async () => ({});
    chain.then = (resolve) => Promise.resolve([]).then(resolve);
    chain.catch = () => chain;
    return chain;
  };
  const proxy = (...args) => (mockDbCurrent ? mockDbCurrent(...args) : defaultChain());
  proxy.transaction = (...args) => (mockDbCurrent?.transaction
    ? mockDbCurrent.transaction(...args)
    : Promise.resolve());
  proxy.raw = (...args) => (mockDbCurrent?.raw ? mockDbCurrent.raw(...args) : {});
  proxy.fn = { now: () => new Date() };
  proxy.schema = { hasTable: async () => true, hasColumn: async () => true };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// resolveServiceRecord stays REAL — the behavioral tests exercise the actual
// FK-then-legacy resolution against the scripted db (same posture as the
// time-on-site suite).
jest.mock('../services/job-costing', () => ({
  calculateJobCost: jest.fn(async () => ({})),
  resolveServiceRecord: jest.requireActual('../services/job-costing').resolveServiceRecord,
}));
jest.mock('../services/time-tracking', () => ({
  adminEditEntry: jest.fn(async () => ({})),
}));

const fs = require('fs');
const path = require('path');

const router = require('../routes/admin-dispatch');
const { reentryEditPlan } = require('../routes/admin-dispatch')._test;
const { completionReentryPlan, productReentryFloor, REENTRY_EDIT_MAX_MINUTES } = require('../services/complete-scheduled-service');
const { normalizeAdvisoryForTreatmentScope, buildCompletionAdvisory } = require('../services/service-report/report-data');
const { buildReentryContextFromRecord } = require('../services/service-report/reentry');
const { SERVICE_LINE_CONFIGS, getAdvisoryDefaults, isSprayApplicationMethod, isNonBaitPesticideProduct } = require('../services/service-report/service-line-configs');
const { reentryAdjustedPdfSignature } = require('../services/service-report/pdf-storage');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');

const source = (fs.readFileSync(path.join(__dirname, '../routes/admin-dispatch.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8'));
const pdfQueueSource = fs.readFileSync(path.join(__dirname, '../services/service-report/pdf-queue.js'), 'utf8');
const reportsPublicSource = fs.readFileSync(path.join(__dirname, '../routes/reports-public.js'), 'utf8');

// ---------------------------------------------------------------------------
// Defaults (owner rule 2026-08-11: exterior 30 min, interior 2 hours —
// supersedes 2026-08-03's 30-min interior)
// ---------------------------------------------------------------------------

describe('service-line advisory defaults', () => {
  test('pest re-entry defaults to 30 min exterior, 120 min interior', () => {
    expect(SERVICE_LINE_CONFIGS.pest.advisoryDefaults).toMatchObject({
      exterior_reentry_min: 30,
      interior_reentry_min: 120,
    });
  });

  // Owner 2026-10-25 ("safety A"): the Ready to Re-enter card's precaution names people and pets in the spray
  // labels' own words, the line the product cards print. Roach visits take the pest line through the override.
  test('pest, roach and mosquito precautions are the label line for people and pets', () => {
    const line = 'Keep people and pets off treated areas until sprays have dried.';
    expect(SERVICE_LINE_CONFIGS.pest.advisoryDefaults.pet_advisory).toBe(line);
    expect(SERVICE_LINE_CONFIGS.mosquito.advisoryDefaults.pet_advisory).toBe(line);
    expect(getAdvisoryDefaults('Cockroach Control').pet_advisory).toBe(line);
    expect(customerCopyViolations(line)).toEqual([]);
  });

  // Owner rule 2026-08-11: cockroach-family visits default to a 2-hour
  // INTERIOR re-entry window; the exterior dry-down keeps the pest line's
  // 30-minute default.
  test('cockroach-family service types default to 120 min interior, 30 min exterior', () => {
    for (const type of [
      'Cockroach Control',
      'German Roach Knockdown',
      'Native Roach Knockdown',
      'Palmetto Bug Treatment', // legacy pre-rename naming
      'German Roach Cleanout',
      // Keyed catalog values — snake_case has no \b before "roach"
      // (underscore is \w), so detection normalizes separators first.
      'cockroach_control',
      'german_roach_cleanout',
      'german_roach_knockdown',
      'german-roach-cleanout',
    ]) {
      expect(getAdvisoryDefaults(type)).toMatchObject({
        exterior_reentry_min: 30,
        interior_reentry_min: 120,
      });
    }
  });

  // Pre-existing quirk, pinned deliberately: the KEY 'palmetto_roach_knockdown'
  // slips past detectServiceLine's early \bpalmetto\b → pest check (no word
  // boundary in snake_case) and the service-normalizer's substring
  // includes('palm') then classifies it tree_shrub — so the whole report,
  // not just re-entry, would render as tree & shrub for that key. The
  // cockroach override correctly stays out of non-pest lines; display names
  // ("Palmetto Bug Treatment", "Native Roach Knockdown") are unaffected.
  test('the palmetto snake_case KEY stays on its detected line (tree_shrub) — override does not fire', () => {
    expect(getAdvisoryDefaults('palmetto_roach_knockdown')).toMatchObject({
      exterior_reentry_min: 30,
      interior_reentry_min: 0,
    });
  });

  test('non-cockroach types keep their line defaults', () => {
    expect(getAdvisoryDefaults('Quarterly Pest Control')).toMatchObject({
      exterior_reentry_min: 30,
      interior_reentry_min: 120,
    });
    expect(getAdvisoryDefaults('Lawn Care')).toMatchObject({
      exterior_reentry_min: 30,
      interior_reentry_min: 0,
    });
  });

  // Owner rule 2026-08-27: termite visits with no liquid/foam application
  // (station checks, bait monitoring, cartridge/installation, inspections,
  // warranty/bond renewals) have no re-entry concept — nothing is sprayed,
  // so both windows are 0 and the customer report shows no countdown.
  test('termite station/monitoring/inspection/warranty types default to 0/0', () => {
    for (const type of [
      'Termite Bait Station System Service',
      'Termite Bait Monitoring',
      'Termite Cartridge Replacement Service',
      'Termite Installation Setup Fee Service',
      'Termite Inspection Service',
      'Termite Warranty Renewal Service',
      'Termite Bond (1 Year)',
      // Keyed catalog values — separators normalize before matching.
      'termite_bait',
      'termite_monitoring',
      'termite_active_bait_quarterly',
      'termite_installation_setup',
      'termite_inspection',
      'termite_renewal',
      'termite_bond_10yr',
    ]) {
      expect(getAdvisoryDefaults(type)).toMatchObject({
        exterior_reentry_min: 0,
        interior_reentry_min: 0,
      });
    }
  });

  test('bait/station/injection methods are never spray evidence; spray-class methods are', () => {
    expect(isSprayApplicationMethod('bait_placement')).toBe(false);
    expect(isSprayApplicationMethod('station_check')).toBe(false);
    expect(isSprayApplicationMethod('trunk_injection')).toBe(false);
    expect(isSprayApplicationMethod(null)).toBe(false);
    expect(isSprayApplicationMethod('')).toBe(false);
    expect(isSprayApplicationMethod('perimeter_spray')).toBe(true);
    expect(isSprayApplicationMethod('spot_treatment')).toBe(true);
    expect(isSprayApplicationMethod('Foam Application')).toBe(true);
  });

  test('product identity: non-bait pesticides are evidence, bait/station families never are', () => {
    expect(isNonBaitPesticideProduct({ name: 'Termidor Foam', category: 'termiticide', epaReg: '' })).toBe(true);
    expect(isNonBaitPesticideProduct({ name: 'Taurus SC', category: '', epaReg: '53883-279' })).toBe(true);
    expect(isNonBaitPesticideProduct({ name: 'Trelona ATBS Annual Bait Cartridge', category: 'termite bait', epaReg: '499-557' })).toBe(false);
    expect(isNonBaitPesticideProduct({ name: 'Advance Termite Bait Station', category: 'equipment', epaReg: '' })).toBe(false);
    expect(isNonBaitPesticideProduct({ name: 'Mulch rake', category: 'tools', epaReg: '' })).toBe(false);
    expect(isNonBaitPesticideProduct({})).toBe(false);
  });

  test('a no-spray termite identity keeps 30/120 when the completion recorded applications', () => {
    expect(getAdvisoryDefaults('Termite Bait Station System Service', { applicationsRecorded: true })).toMatchObject({
      exterior_reentry_min: 30,
      interior_reentry_min: 120,
    });
    expect(getAdvisoryDefaults('termite_inspection', { applicationsRecorded: true })).toMatchObject({
      exterior_reentry_min: 30,
      interior_reentry_min: 120,
    });
  });

  test('liquid/foam/trench termite forms keep the 30/120 line defaults', () => {
    for (const type of [
      // Mixed identities that ALSO apply product keep their guidance —
      // a no-spray token beside a treatment token never zeroes the
      // windows (uncapped codex P1 on this lane).
      'Termite Liquid Treatment & Inspection',
      'Termite Station Check & Liquid Treatment',
      'Termite Bait Service & Trenching',
      'Termite Inspection & Spot Treatment',
      'Termite Liquid Treatment Service',
      'Slab Pre-Treat Termite Service',
      'Termite Trenching Service',
      'Termite Foam Service',
      'Recurring Termite Foam Service',
      'Bora-Care Wood Treatment Service',
      'termite_liquid',
      'termite_trenching',
      'termite_spot_treatment',
      'foam_drill',
      'foam_recurring',
    ]) {
      expect(getAdvisoryDefaults(type)).toMatchObject({
        exterior_reentry_min: 30,
        interior_reentry_min: 120,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// Tech re-entry steppers at completion (owner rule 2026-08-11)
// ---------------------------------------------------------------------------

describe('completionReentryPlan — the tech stepper intake gate', () => {
  test('omitted / blank sides pass through as undefined (default path untouched)', () => {
    expect(completionReentryPlan({})).toEqual({ exterior: undefined, interior: undefined });
    expect(completionReentryPlan({ exteriorMinutes: '', interiorMinutes: null }))
      .toEqual({ exterior: undefined, interior: undefined });
    expect(completionReentryPlan()).toEqual({ exterior: undefined, interior: undefined });
  });

  test('valid minutes round and pass, including an explicit 0 ("no wait")', () => {
    expect(completionReentryPlan({ exteriorMinutes: 45, interiorMinutes: 0 }))
      .toEqual({ exterior: 45, interior: 0 });
    expect(completionReentryPlan({ exteriorMinutes: '25' }))
      .toEqual({ exterior: 25, interior: undefined });
    expect(completionReentryPlan({ interiorMinutes: 105.4 }))
      .toEqual({ exterior: undefined, interior: 105 });
  });

  test('out-of-range or non-numeric values 400 with reentry_invalid', () => {
    for (const bad of [
      { exteriorMinutes: -5 },
      { exteriorMinutes: REENTRY_EDIT_MAX_MINUTES + 1 },
      { interiorMinutes: 'soon' },
      { exteriorMinutes: 30, interiorMinutes: Infinity },
    ]) {
      const plan = completionReentryPlan(bad);
      expect(plan.status).toBe(400);
      expect(plan.error.code).toBe('reentry_invalid');
    }
  });

  test('the /complete route validates the stepper fields through the plan', () => {
    expect(source).toMatch(/completionReentryPlan\(\{\s*exteriorMinutes:\s*reentryExteriorMinutes/);
  });
});

describe('completion-time tech override — advisory semantics', () => {
  // What /complete builds when the tech moved a stepper: the override value
  // plus the same per-side reentry_adjusted marker the admin edit writes.
  // A tech-adjusted interior must survive scope normalization on an
  // exterior-only visit exactly like an after-the-fact admin correction.
  test('adjusted interior survives exterior-only scope; untouched side still normalizes', () => {
    const built = buildCompletionAdvisory({
      advisoryDefaults: {
        exterior_reentry_min: 30,
        interior_reentry_min: 45,
        reentry_adjusted: { exterior: false, interior: true },
      },
      completionAreas: ['Perimeter'],
      applications: [],
    });
    expect(built).toMatchObject({ exterior_reentry_min: 30, interior_reentry_min: 45 });
    expect(built.reentry_adjusted).toEqual({ exterior: false, interior: true });
  });

  test('unadjusted interior still zeroes on an explicitly exterior-only visit', () => {
    const built = buildCompletionAdvisory({
      advisoryDefaults: { exterior_reentry_min: 30, interior_reentry_min: 120 },
      completionAreas: ['Perimeter'],
      applications: [],
    });
    expect(built).toMatchObject({ exterior_reentry_min: 30, interior_reentry_min: 0 });
  });

  test('the /complete route floors a tech-lowered exterior at the product-label REI', () => {
    // The override block must keep Math.max(techExterior, productReentryMin)
    // — a stepper can undercut the line default but never the label.
    expect(source).toMatch(/exterior_reentry_min:\s*Math\.max\(techExterior,\s*productReentryMin\s*\|\|\s*0\)/);
  });

  test('an UNVERIFIABLE label floor drops a lowering exterior override (codex P1 #3360)', () => {
    // When productReentryFloor reports verified:false, a below-default
    // exterior override must be discarded (default stands, unmarked) —
    // never applied against a floor of 0.
    expect(source).toMatch(/!productReentry\.verified\s*&&\s*techExterior\s*<\s*computedExteriorMin/);
    expect(source).toMatch(/re-entry exterior override dropped — product REI floor unverifiable/);
  });
});

describe('productReentryFloor — label-REI resolution with verification', () => {
  const stubKnex = ({ rows, fail = false } = {}) => ({
    transaction: async (fn) => {
      if (fail) throw new Error('catalog unavailable');
      return fn(() => ({ whereIn: () => ({ select: async () => rows }) }));
    },
  });

  test('no submitted products → no floor, trivially verified', async () => {
    expect(await productReentryFloor(stubKnex(), [])).toEqual({ minutes: null, verified: true });
    expect(await productReentryFloor(stubKnex(), [{ rate: 1 }])).toEqual({ minutes: null, verified: true });
  });

  test('every product resolved → max REI in minutes, verified', async () => {
    const knex = stubKnex({ rows: [{ id: 'a', rei_hours: 4 }, { id: 'b', rei_hours: 0.5 }] });
    expect(await productReentryFloor(knex, [{ productId: 'a' }, { productId: 'b' }]))
      .toEqual({ minutes: 240, verified: true });
  });

  test('a resolved product with no label REI reads as a 0-hr (until-dry) floor, verified', async () => {
    // Pre-existing contract: Number(null) → 0 minutes, which the caller
    // then keeps no lower than the line default via Math.max — an
    // until-dry product still shows a sensible dry-down window.
    const knex = stubKnex({ rows: [{ id: 'a', rei_hours: null }] });
    expect(await productReentryFloor(knex, [{ productId: 'a' }]))
      .toEqual({ minutes: 0, verified: true });
  });

  test('a missing catalog row (deleted product / deploy skew) → unverified', async () => {
    const knex = stubKnex({ rows: [{ id: 'a', rei_hours: 1 }] });
    expect(await productReentryFloor(knex, [{ productId: 'a' }, { productId: 'gone' }]))
      .toEqual({ minutes: 60, verified: false });
  });

  test('a failed lookup degrades to unverified without throwing (savepoint-isolated)', async () => {
    expect(await productReentryFloor(stubKnex({ fail: true }), [{ productId: 'a' }]))
      .toEqual({ minutes: null, verified: false });
  });

  test('the lookup runs in a savepoint, not bare on the caller trx (waves-db §5b)', () => {
    expect(source).toMatch(/rows = await knex\.transaction\(async \(sp\) => sp\('products_catalog'\)/);
  });
});

// ---------------------------------------------------------------------------
// Pure helper
// ---------------------------------------------------------------------------

describe('reentryEditPlan — the after-the-fact edit gate', () => {
  const COMPLETED = { status: 'completed' };

  test('invalid minutes on either side → 400 reentry_invalid', () => {
    for (const bad of [-5, REENTRY_EDIT_MAX_MINUTES + 1, 'abc', NaN, {}]) {
      for (const body of [{ exteriorMinutes: bad }, { interiorMinutes: bad }, { exteriorMinutes: 30, interiorMinutes: bad }]) {
        const plan = reentryEditPlan({ ...body, service: COMPLETED });
        expect(plan.status).toBe(400);
        expect(plan.error.code).toBe('reentry_invalid');
      }
    }
  });

  test('neither side provided → 400 reentry_invalid (blank is not an edit)', () => {
    for (const body of [{}, { exteriorMinutes: '' }, { exteriorMinutes: null, interiorMinutes: undefined }]) {
      const plan = reentryEditPlan({ ...body, service: COMPLETED });
      expect(plan.status).toBe(400);
      expect(plan.error.code).toBe('reentry_invalid');
    }
  });

  test('non-completed row → 409 service_not_completed', () => {
    for (const status of ['pending', 'confirmed', 'en_route', 'on_site', 'cancelled', 'no_show', undefined]) {
      const plan = reentryEditPlan({ exteriorMinutes: 30, service: { status } });
      expect(plan.status).toBe(409);
      expect(plan.error.code).toBe('service_not_completed');
    }
  });

  test('valid values pass through; one-sided edits leave the other side undefined', () => {
    expect(reentryEditPlan({ exteriorMinutes: 30, interiorMinutes: 45, service: COMPLETED }))
      .toEqual({ exterior: 30, interior: 45 });
    expect(reentryEditPlan({ exteriorMinutes: 20, service: COMPLETED }))
      .toEqual({ exterior: 20, interior: undefined });
    expect(reentryEditPlan({ interiorMinutes: 90, service: COMPLETED }))
      .toEqual({ exterior: undefined, interior: 90 });
  });

  test('zero is legal (removes the wait) and fractional input rounds to an integer', () => {
    expect(reentryEditPlan({ exteriorMinutes: 0, service: COMPLETED }))
      .toEqual({ exterior: 0, interior: undefined });
    expect(reentryEditPlan({ interiorMinutes: '45.6', service: COMPLETED }))
      .toEqual({ exterior: undefined, interior: 46 });
    expect(reentryEditPlan({ exteriorMinutes: REENTRY_EDIT_MAX_MINUTES, service: COMPLETED }))
      .toEqual({ exterior: REENTRY_EDIT_MAX_MINUTES, interior: undefined });
  });
});

// ---------------------------------------------------------------------------
// Read-surface authority of the adjusted marker
// ---------------------------------------------------------------------------

describe('normalizeAdvisoryForTreatmentScope honors the admin correction', () => {
  const EXTERIOR_ONLY_SCOPE = {
    service: { areas_serviced: JSON.stringify(['Exterior perimeter']) },
    applications: [{ application_area: 'Exterior perimeter' }],
  };
  const UNKNOWN_SCOPE = {
    service: { areas_serviced: JSON.stringify([]) },
    applications: [],
  };

  test('without the marker, scope zeroing applies (baseline unchanged)', () => {
    const normalized = normalizeAdvisoryForTreatmentScope(
      { exterior_reentry_min: 45, interior_reentry_min: 60 },
      EXTERIOR_ONLY_SCOPE,
    );
    expect(normalized).toMatchObject({ exterior_reentry_min: 45, interior_reentry_min: 0 });
  });

  test('with reentry_adjusted, the typed windows survive scope zeroing', () => {
    const adjusted = { exterior_reentry_min: 45, interior_reentry_min: 60, reentry_adjusted: true };
    expect(normalizeAdvisoryForTreatmentScope(adjusted, EXTERIOR_ONLY_SCOPE))
      .toMatchObject({ exterior_reentry_min: 45, interior_reentry_min: 60 });
    // Unknown scope would zero the exterior row at read time (owner rule
    // 2026-07-27) — the correction outranks that too.
    expect(normalizeAdvisoryForTreatmentScope(adjusted, UNKNOWN_SCOPE))
      .toMatchObject({ exterior_reentry_min: 45, interior_reentry_min: 60 });
  });

  test('the marker is PER-SIDE — a one-sided edit never resurrects the untouched side (codex P1 PR #3180)', () => {
    // Interior-only correction on an exterior-only-classified visit: the
    // corrected interior survives, the untouched exterior keeps its
    // scope-derived treatment.
    const interiorOnly = {
      exterior_reentry_min: 30,
      interior_reentry_min: 60,
      reentry_adjusted: { exterior: false, interior: true },
    };
    // Unknown scope: without the exterior marker, the exterior row still
    // zeroes at read time (owner rule 2026-07-27) — the write path retained
    // the raw default only for later trace evidence, never for display.
    expect(normalizeAdvisoryForTreatmentScope(interiorOnly, UNKNOWN_SCOPE))
      .toMatchObject({ exterior_reentry_min: 0, interior_reentry_min: 60 });
    // Exterior-only scope: corrected interior survives the interior zeroing.
    expect(normalizeAdvisoryForTreatmentScope(interiorOnly, EXTERIOR_ONLY_SCOPE))
      .toMatchObject({ exterior_reentry_min: 30, interior_reentry_min: 60 });
    // And the mirror: exterior-only correction leaves interior governed by
    // scope (zeroed on an exterior-only visit).
    const exteriorOnly = {
      exterior_reentry_min: 45,
      interior_reentry_min: 60,
      reentry_adjusted: { exterior: true, interior: false },
    };
    expect(normalizeAdvisoryForTreatmentScope(exteriorOnly, EXTERIOR_ONLY_SCOPE))
      .toMatchObject({ exterior_reentry_min: 45, interior_reentry_min: 0 });
    expect(normalizeAdvisoryForTreatmentScope(exteriorOnly, UNKNOWN_SCOPE))
      .toMatchObject({ exterior_reentry_min: 45, interior_reentry_min: 60 });
  });

  test('marker is a strict boolean gate — truthy strings do not bypass', () => {
    for (const marker of ['yes', 1, { exterior: 'yes', interior: 1 }]) {
      const normalized = normalizeAdvisoryForTreatmentScope(
        { exterior_reentry_min: 45, interior_reentry_min: 60, reentry_adjusted: marker },
        EXTERIOR_ONLY_SCOPE,
      );
      expect(normalized).toMatchObject({ interior_reentry_min: 0 });
    }
  });

  test('the re-entry context builds both targets from an adjusted advisory', () => {
    const context = buildReentryContextFromRecord({
      id: 'service-adjusted',
      ended_at: '2026-08-03T13:20:00.000Z',
      areas_serviced: JSON.stringify(['Exterior perimeter']),
      applications: [{ appliedAt: '2026-08-03T13:20:00.000Z', application_area: 'Exterior perimeter' }],
      advisory: { exterior_reentry_min: 30, interior_reentry_min: 30, reentry_adjusted: true },
    }, new Date('2026-08-03T13:25:00.000Z'));
    expect(context.targets.map((t) => t.key)).toEqual(['exterior', 'interior']);
    expect(context.targets[0].durationMin).toBe(30);
    expect(context.targets[1].durationMin).toBe(30);
  });

  test('exterior-only Mosquito and Fire Ant visits keep exterior dry-down wait even when areas_serviced is empty', () => {
    const advisory = { exterior_reentry_min: 30, interior_reentry_min: 120 };
    const mosquitoNorm = normalizeAdvisoryForTreatmentScope(advisory, {
      service: { service_type: 'Monthly Mosquito Control Service', service_key: 'mosquito_control', areas_serviced: [] },
      applications: [{ product_name: 'Suspend Polyzone', application_method: 'mist_blower' }],
      treatmentEvidence: true,
    });
    expect(mosquitoNorm).toMatchObject({ exterior_reentry_min: 30, interior_reentry_min: 0 });

    const fireAntNorm = normalizeAdvisoryForTreatmentScope(advisory, {
      service: { service_type: 'Fire Ant Service', service_key: 'fire_ant_control', areas_serviced: [] },
      applications: [{ product_name: 'TopChoice', application_method: 'granular_broadcast' }],
      treatmentEvidence: true,
    });
    expect(fireAntNorm).toMatchObject({ exterior_reentry_min: 30, interior_reentry_min: 0 });
  });
});

// ---------------------------------------------------------------------------
// Source-contract pins on the route wiring
// ---------------------------------------------------------------------------

function routeLayer(method, routePath) {
  return router.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method],
  );
}

describe('route wiring contracts', () => {
  test('GET and PATCH /:serviceId/reentry are open to the technician of the visit (router.param and the locked row, tech-visit-actions-postgres)', () => {
    for (const method of ['get', 'patch']) {
      const layer = routeLayer(method, '/:serviceId/reentry');
      expect(layer).toBeTruthy();
      expect(layer.route.stack.map((s) => s.handle.name)).not.toContain('requireAdmin');
    }
  });

  test('the PATCH block is a pure data write: pdf invalidation yes, comms/transitions never', () => {
    const start = source.indexOf("router.patch('/:serviceId/reentry'");
    expect(start).toBeGreaterThan(-1);
    const closer = '} catch (err) { next(err); }\n});';
    const end = source.indexOf(closer, start);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end + closer.length);
    expect(block).toMatch(/pdf_storage_key = null|pdf_storage_key: null/);
    for (const forbidden of [
      'sendCustomerMessage',
      'sendCompletionSms',
      'markComplete',
      'transitionJobStatus',
      'notifyCustomer',
      'twilio',
      'calculateJobCost',
    ]) {
      expect(block).not.toMatch(new RegExp(forbidden, 'i'));
    }
    // Record resolution runs under the row lock, before any write — an
    // in-flight completion finalization's fresh record is seen, and a
    // resolution failure aborts the whole correction.
    const lockAt = block.indexOf('.forUpdate().first();');
    const resolveAt = block.indexOf('.resolveServiceRecord(trx, lockedSvc || svc, serviceRecordCols)');
    const writeAt = block.indexOf("await trx('service_records').where({ id: record.id }).update(recordUpdate);");
    expect(lockAt).toBeGreaterThan(-1);
    expect(resolveAt).toBeGreaterThan(lockAt);
    expect(writeAt).toBeGreaterThan(resolveAt);
    // The audit rides the correction transaction.
    const auditAt = block.indexOf("await trx('activity_log').insert({");
    expect(auditAt).toBeGreaterThan(writeAt);
  });

  test('the advisory merge is a single-statement jsonb expression with first-edit prior capture', () => {
    const start = source.indexOf("router.patch('/:serviceId/reentry'");
    const block = source.slice(start, source.indexOf('} catch (err) { next(err); }\n});', start));
    expect(block).toMatch(/COALESCE\(advisory::jsonb, '\{\}'::jsonb\) \|\| \?::jsonb/);
    expect(block).toMatch(/CASE WHEN COALESCE\(advisory::jsonb, '\{\}'::jsonb\) -> 'reentry_prior' IS NOT NULL\s*\n\s*THEN '\{\}'::jsonb/);
    expect(block).toMatch(/jsonb_build_object\('reentry_prior', jsonb_build_object\(/);
    // The stale-render fence bumps structured_notes.reentryRev in the same
    // atomic-merge shape (codex P1 PR #3180).
    expect(block).toMatch(/jsonb_build_object\('reentryRev',\s*\n\s*COALESCE\(NULLIF\(COALESCE\(structured_notes::jsonb, '\{\}'::jsonb\) ->> 'reentryRev', ''\), '0'\)::int \+ 1\)/);
  });

  test('the queued report email defers on a mid-build correction and holds a send seal through dispatch (codex P1 PR #3180 r2/r3)', () => {
    const emailSource = fs.readFileSync(
      path.join(__dirname, '../services/service-report/email-delivery.js'),
      'utf8',
    );
    // Version boundary captured from the same row load the body/attachment
    // derive from…
    const captureAt = emailSource.indexOf('const preSendReentryRev = reentryRevFromNotes(service.structured_notes);');
    // …re-verified under the shared advisory lock after the render: a
    // mismatch defers retryably, a match stamps the send-window seal the
    // correction PATCH refuses to write through.
    const renderAt = emailSource.indexOf('await getOrRenderServiceReportPdf(recordId, {');
    const sealTxnAt = emailSource.indexOf('const sealFresh = await db.transaction(async (trx) => {');
    const lockAt = emailSource.indexOf('[REENTRY_SEND_LOCK_CLASS, String(recordId)]');
    const fenceAt = emailSource.indexOf('!== preSendReentryRev) return false;');
    const sealStampAt = emailSource.indexOf("jsonb_build_object('${REENTRY_SEND_SEAL_KEY}', to_jsonb(?::text))");
    const deferAt = emailSource.indexOf("error: 'Re-entry guidance corrected during render — deferring send', retryable: true");
    const dispatchAt = emailSource.indexOf('...meet }).sendTemplate({', captureAt);
    // …and released however dispatch ends, with the PATCH-side TTL as the
    // crash guard.
    const sealClearAt = emailSource.indexOf("- '${REENTRY_SEND_SEAL_KEY}'", dispatchAt);
    for (const [label, at] of [['capture', captureAt], ['render', renderAt], ['sealTxn', sealTxnAt], ['lock', lockAt], ['fence', fenceAt], ['stamp', sealStampAt], ['defer', deferAt], ['dispatch', dispatchAt], ['clear', sealClearAt]]) {
      expect({ label, found: at > -1 }).toEqual({ label, found: true });
    }
    expect(renderAt).toBeGreaterThan(captureAt);
    expect(sealTxnAt).toBeGreaterThan(renderAt);
    expect(lockAt).toBeGreaterThan(sealTxnAt);
    expect(fenceAt).toBeGreaterThan(lockAt);
    expect(sealStampAt).toBeGreaterThan(fenceAt);
    expect(dispatchAt).toBeGreaterThan(deferAt);
    expect(sealClearAt).toBeGreaterThan(dispatchAt);
    // The dispatch tail sits in a try whose finally releases the seal.
    expect(emailSource.slice(deferAt, dispatchAt)).toMatch(/try \{/);
    expect(emailSource.slice(dispatchAt, sealClearAt)).toMatch(/\} finally \{/);
    // No soft-catch inside the check-and-seal transaction — failing to
    // prove the revision defers, never sends unverified.
    const sealTxnBlock = emailSource.slice(sealTxnAt, deferAt);
    expect(sealTxnBlock).not.toMatch(/\.catch\(/);
  });

  test('the re-entry PDF signature rides EVERY storage-key composition site (codex P1 PR #3180)', () => {
    // Same contract the time-on-site fence carries: pdf-queue renderAndStore
    // + getOrRender, reports-public expected-key + store-key. A site missing
    // the component lets a stale in-flight render re-occupy the key.
    expect((pdfQueueSource.match(/reentryAdjustedPdfSignature\(service\)/g) || []).length).toBe(2);
    expect((reportsPublicSource.match(/reentryAdjustedPdfSignature\(service\)/g) || []).length).toBe(2);
    // And every site pairs it with the time-on-site component (same
    // signature string, no site diverges).
    for (const src of [pdfQueueSource, reportsPublicSource]) {
      expect((src.match(/timeOnSiteAdjustedPdfSignature\(service\) \+ reentryAdjustedPdfSignature\(service\)/g) || []).length).toBe(2);
    }
  });
});

// ---------------------------------------------------------------------------
// PDF signature component
// ---------------------------------------------------------------------------

describe('reentryAdjustedPdfSignature', () => {
  test('empty for uncorrected records, rev-keyed for corrected ones', () => {
    expect(reentryAdjustedPdfSignature({})).toBe('');
    expect(reentryAdjustedPdfSignature({ structured_notes: JSON.stringify({ timeOnSiteAdjusted: true }) })).toBe('');
    expect(reentryAdjustedPdfSignature({ structured_notes: JSON.stringify({ reentryAdjusted: true, reentryRev: 1 }) })).toBe('-rer1');
    expect(reentryAdjustedPdfSignature({ structured_notes: { reentryAdjusted: true, reentryRev: 3 } })).toBe('-rer3');
    // Strict marker + malformed notes fail soft to no component.
    expect(reentryAdjustedPdfSignature({ structured_notes: JSON.stringify({ reentryAdjusted: 'yes', reentryRev: 2 }) })).toBe('');
    expect(reentryAdjustedPdfSignature({ structured_notes: '{not json' })).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Behavioral: the PATCH handler against a scripted knex mock
// ---------------------------------------------------------------------------

function makeRecordingDb({ svc, record, recordCols, legacyRows = null, serviceProducts = null, catalogRows = null }) {
  // `record` answers resolveServiceRecord's FK query (.first()); `legacyRows`
  // (when set) answers its awaited (customer, date, type) soft-join so the
  // pre-FK shapes exercise the REAL legacy resolution path. `serviceProducts`
  // / `catalogRows` script the REI-floor lookups (applied products and their
  // products_catalog rei_hours).
  const calls = [];
  const chainFor = (table) => {
    const op = { table };
    calls.push(op);
    const chain = {
      where(criteria) { op.whereCriteria = criteria; return chain; },
      whereIn(col, vals) { op.whereInCriteria = [col, vals]; return chain; },
      orderBy(col, dir) { op.orderBy = [col, dir]; return chain; },
      limit(n) { op.limited = n; return chain; },
      count(spec) { op.counted = spec; return chain; },
      whereNot(col, val) { op.whereNot = [col, val]; return chain; },
      select(...cols) { op.selected = cols; return chain; },
      forUpdate() { op.locked = true; return chain; },
      async first() {
        if (table === 'scheduled_services') return op.counted ? { c: 1 } : svc;
        if (table === 'service_records') return record;
        return null;
      },
      async update(payload) { op.updatePayload = payload; return 1; },
      async insert(payload) { op.insertPayload = payload; return [1]; },
      async columnInfo() { return recordCols; },
      then(resolve, reject) {
        if (table === 'products_catalog' && catalogRows instanceof Error) {
          return Promise.reject(catalogRows).then(resolve, reject);
        }
        let rows = [];
        if (table === 'service_records' && op.limited) rows = legacyRows || [];
        else if (table === 'service_products') rows = serviceProducts || [];
        else if (table === 'products_catalog') rows = catalogRows || [];
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    chain.catch = () => chain;
    return chain;
  };
  const trxFn = (table) => chainFor(table);
  trxFn.raw = (sql, bindings) => ({ __raw: true, sql, bindings });
  const dbMock = (table) => chainFor(table);
  dbMock.transaction = async (fn) => fn(trxFn);
  dbMock.calls = calls;
  return dbMock;
}

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
}

function patchHandler() {
  const layer = routeLayer('patch', '/:serviceId/reentry');
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

const RECORD_COLS = {
  id: {}, structured_notes: {}, advisory: {}, pdf_storage_key: {},
  scheduled_service_id: {}, ended_at: {}, completed_at: {},
  report_template_version: {},
};

const COMPLETED_SVC = {
  id: 'svc-1',
  customer_id: 'cust-1',
  status: 'completed',
  service_type: 'Quarterly Pest Control',
};
const RECORD = {
  id: 'rec-1',
  report_template_version: 'service_report_v1',
  status: 'completed',
  advisory: JSON.stringify({ exterior_reentry_min: 30, interior_reentry_min: 30, irrigation_hold_hr: 24 }),
};

describe('PATCH /:serviceId/reentry — behavioral', () => {
  afterEach(() => { mockDbCurrent = null; jest.clearAllMocks(); });

  test('happy path: atomic advisory merge, pdf invalidation, in-trx audit', async () => {
    const dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: RECORD, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 20, interiorMinutes: 45 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      exteriorMinutes: 20,
      interiorMinutes: 45,
      recordUpdated: true,
    });

    const recUpdate = dbMock.calls.find((c) => c.table === 'service_records' && c.updatePayload);
    expect(recUpdate.whereCriteria).toEqual({ id: 'rec-1' });
    expect(recUpdate.updatePayload.pdf_storage_key).toBeNull();
    const advisoryRaw = recUpdate.updatePayload.advisory;
    expect(advisoryRaw.__raw).toBe(true);
    expect(advisoryRaw.sql).toMatch(/\|\| \?::jsonb/);
    expect(advisoryRaw.sql).toMatch(/COALESCE\(advisory::jsonb, '\{\}'::jsonb\)/);
    expect(JSON.parse(advisoryRaw.bindings[0])).toEqual({
      reentry_adjusted: { exterior: true, interior: true },
      exterior_reentry_min: 20,
      interior_reentry_min: 45,
    });
    // The stale-render fence rides the same update: reentryAdjusted marker +
    // per-save rev bump in structured_notes (codex P1 PR #3180).
    const notesRaw = recUpdate.updatePayload.structured_notes;
    expect(notesRaw.__raw).toBe(true);
    expect(notesRaw.sql).toMatch(/'reentryRev'/);
    expect(JSON.parse(notesRaw.bindings[0])).toEqual({ reentryAdjusted: true });
    // An FK-linked record needs no heal — the linkage column stays untouched.
    expect(recUpdate.updatePayload.scheduled_service_id).toBeUndefined();

    // The visit row is locked but never written — re-entry is report data.
    const lockedRead = dbMock.calls.find((c) => c.table === 'scheduled_services' && c.locked);
    expect(lockedRead).toBeTruthy();
    expect(dbMock.calls.find((c) => c.table === 'scheduled_services' && c.updatePayload)).toBeUndefined();

    const audit = dbMock.calls.find((c) => c.table === 'activity_log');
    expect(audit.insertPayload.action).toBe('reentry_adjusted');
    expect(audit.insertPayload.admin_user_id).toBe('admin-1');
    expect(JSON.parse(audit.insertPayload.metadata)).toMatchObject({
      scheduled_service_id: 'svc-1',
      service_record_id: 'rec-1',
      previous: { exterior_reentry_min: 30, interior_reentry_min: 30 },
      new: { exterior_reentry_min: 20, interior_reentry_min: 45 },
    });
  });

  test('one-sided edit: only that key travels, and the marker claims ONLY that side', async () => {
    const dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: RECORD, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { interiorMinutes: 0 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, interiorMinutes: 0, recordUpdated: true });
    const recUpdate = dbMock.calls.find((c) => c.table === 'service_records' && c.updatePayload);
    expect(JSON.parse(recUpdate.updatePayload.advisory.bindings[0])).toEqual({
      reentry_adjusted: { exterior: false, interior: true },
      interior_reentry_min: 0,
    });
  });

  test('a later one-sided edit UNIONS the marker with the prior sides — earlier corrections stay authoritative', async () => {
    const priorAdjusted = {
      ...RECORD,
      advisory: JSON.stringify({
        exterior_reentry_min: 20,
        interior_reentry_min: 30,
        reentry_adjusted: { exterior: true, interior: false },
      }),
    };
    const dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: priorAdjusted, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { interiorMinutes: 45 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
    const recUpdate = dbMock.calls.find((c) => c.table === 'service_records' && c.updatePayload);
    expect(JSON.parse(recUpdate.updatePayload.advisory.bindings[0])).toEqual({
      reentry_adjusted: { exterior: true, interior: true },
      interior_reentry_min: 45,
    });
    // A legacy both-sides `true` marker unions the same way.
    const legacyTrue = {
      ...RECORD,
      advisory: JSON.stringify({ exterior_reentry_min: 20, reentry_adjusted: true }),
    };
    const dbMock2 = makeRecordingDb({ svc: COMPLETED_SVC, record: legacyTrue, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock2;
    const res2 = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 25 }, technicianId: 'admin-1', techRole: 'admin' },
      res2,
      (err) => { throw err; },
    );
    const recUpdate2 = dbMock2.calls.find((c) => c.table === 'service_records' && c.updatePayload);
    expect(JSON.parse(recUpdate2.updatePayload.advisory.bindings[0])).toEqual({
      reentry_adjusted: { exterior: true, interior: true },
      exterior_reentry_min: 25,
    });
  });

  test('an exterior correction below the applied products\' label REI is rejected, at-or-above passes (codex P1 PR #3180)', async () => {
    const withRei = {
      serviceProducts: [{ product_id: 'prod-1' }, { product_id: 'prod-2' }],
      // Most restrictive wins: 4h → 240 min floor.
      catalogRows: [{ rei_hours: 0.5 }, { rei_hours: 4 }],
    };
    let dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: RECORD, recordCols: RECORD_COLS, ...withRei });
    mockDbCurrent = dbMock;
    let res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 30 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('reentry_below_product_rei');
    expect(res.body.productReiMinutes).toBe(240);
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();

    // Exactly at the floor is legal.
    dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: RECORD, recordCols: RECORD_COLS, ...withRei });
    mockDbCurrent = dbMock;
    res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 240 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);

    // Interior-only corrections are not floored (rei_hours is the
    // outdoor-treatment REI — mirrors the completion path).
    dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: RECORD, recordCols: RECORD_COLS, ...withRei });
    mockDbCurrent = dbMock;
    res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { interiorMinutes: 10 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
  });

  test('a catalog lookup failure fails the correction CLOSED — never a skipped floor (codex P1 PR #3180 r2)', async () => {
    const dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: RECORD,
      recordCols: RECORD_COLS,
      serviceProducts: [{ product_id: 'prod-1' }],
      catalogRows: new Error('catalog timeout'),
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    let propagated = null;
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 0 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { propagated = err; },
    );
    expect(propagated).toBeTruthy();
    expect(String(propagated.message)).toContain('catalog timeout');
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();
    // Contract pin: the REI resolution is inline in the PATCH block with no
    // soft-catch anywhere — the fail-open maxProductReentryMinutes helper
    // stays a completion-path tool.
    const start = source.indexOf("router.patch('/:serviceId/reentry'");
    const block = source.slice(start, source.indexOf('} catch (err) { next(err); }\n});', start));
    expect(block).not.toMatch(/maxProductReentryMinutes\(/);
    const reiBlock = block.slice(block.indexOf('const appliedRows ='), block.indexOf('reentry_below_product_rei'));
    expect(reiBlock).not.toMatch(/\.catch\(/);
  });

  test('an applied product that no longer resolves to the catalog refuses exterior edits (codex P1 PR #3180 r3)', async () => {
    // Deleted catalog product: ON DELETE SET NULL leaves product_id null —
    // its label REI is unverifiable, so the exterior window is not editable.
    let dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: RECORD,
      recordCols: RECORD_COLS,
      serviceProducts: [{ product_id: 'prod-1' }, { product_id: null }],
      catalogRows: [{ id: 'prod-1', rei_hours: 0.5 }],
    });
    mockDbCurrent = dbMock;
    let res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 0 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('reentry_rei_unverifiable');
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();

    // Same for a product_id whose catalog row is gone (data drift).
    dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: RECORD,
      recordCols: RECORD_COLS,
      serviceProducts: [{ product_id: 'prod-gone' }],
      catalogRows: [],
    });
    mockDbCurrent = dbMock;
    res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 0 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('reentry_rei_unverifiable');

    // INTERIOR edits stay allowed — the unverifiable REI only governs the
    // exterior window (mirrors the completion path's exterior-only floor).
    dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: RECORD,
      recordCols: RECORD_COLS,
      serviceProducts: [{ product_id: null }],
    });
    mockDbCurrent = dbMock;
    res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { interiorMinutes: 45 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
  });

  test('a fresh report-email send seal refuses the correction; a stale one is ignored (codex P1 PR #3180 r3)', async () => {
    const sealed = {
      ...RECORD,
      structured_notes: JSON.stringify({ reentrySendStartedAt: new Date(Date.now() - 30 * 1000).toISOString() }),
    };
    let dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: sealed, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    let res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 45 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('send_in_flight');
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();

    // A seal older than the TTL is a crashed sender — corrections proceed.
    const staleSealed = {
      ...RECORD,
      structured_notes: JSON.stringify({ reentrySendStartedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }),
    };
    dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: staleSealed, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 45 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);

    // Contract pin: the PATCH takes the sender's advisory lock BEFORE the
    // seal read, keyed on the record — the handshake that closes the
    // check-to-dispatch window.
    const lockAt = source.indexOf("[REENTRY_SEND_LOCK_CLASS, String(record.id)]");
    const sealReadAt = source.indexOf('const sealRow = await trx');
    expect(lockAt).toBeGreaterThan(-1);
    expect(sealReadAt).toBeGreaterThan(lockAt);
  });

  test('incomplete-visit record → 409 record_incomplete, nothing written (codex P2 PR #3180 r2)', async () => {
    const dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: { ...RECORD, status: 'incomplete' },
      recordCols: RECORD_COLS,
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 20 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('record_incomplete');
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();
  });

  test('legacy (pre-v1) record → 409 record_legacy, nothing written (codex P2 PR #3180)', async () => {
    const legacyRecord = { ...RECORD, report_template_version: null };
    const dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: legacyRecord, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 20 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('record_legacy');
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();
  });

  test('legacy record found through the soft-join gets the FK heal stamped', async () => {
    const legacyRecord = { ...RECORD, id: 'rec-legacy' };
    const dbMock = makeRecordingDb({
      svc: { ...COMPLETED_SVC, scheduled_date: '2026-08-01' },
      record: null,
      recordCols: RECORD_COLS,
      legacyRows: [legacyRecord],
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 15 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
    const recUpdate = dbMock.calls.find((c) => c.table === 'service_records' && c.updatePayload);
    expect(recUpdate.whereCriteria).toEqual({ id: 'rec-legacy' });
    expect(recUpdate.updatePayload.scheduled_service_id).toBe('svc-1');
  });

  test('no report record → 404 record_not_found, nothing written', async () => {
    const dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: null, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 20 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe('record_not_found');
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();
    expect(dbMock.calls.find((c) => c.table === 'activity_log')).toBeUndefined();
  });

  test('ambiguous legacy match → 409 record_ambiguous, nothing written (no half-landed correction)', async () => {
    const dbMock = makeRecordingDb({
      svc: { ...COMPLETED_SVC, scheduled_date: '2026-08-01' },
      record: null,
      recordCols: RECORD_COLS,
      legacyRows: [{ ...RECORD, id: 'rec-a' }, { ...RECORD, id: 'rec-b' }],
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 20 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('record_ambiguous');
    expect(dbMock.calls.find((c) => c.updatePayload)).toBeUndefined();
  });

  test('non-completed visit → 409 before any transaction opens', async () => {
    const dbMock = makeRecordingDb({ svc: { ...COMPLETED_SVC, status: 'on_site' }, record: RECORD, recordCols: RECORD_COLS });
    let transacted = false;
    const origTransaction = dbMock.transaction;
    dbMock.transaction = async (fn) => { transacted = true; return origTransaction(fn); };
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 20 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('service_not_completed');
    expect(transacted).toBe(false);
  });

  test('deployment without an advisory column → 409 advisory_unsupported', async () => {
    const dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: RECORD, recordCols: { id: {}, structured_notes: {} } });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await patchHandler()(
      { params: { serviceId: 'svc-1' }, body: { exteriorMinutes: 20 }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('advisory_unsupported');
  });
});

// ---------------------------------------------------------------------------
// Behavioral: the GET seed endpoint
// ---------------------------------------------------------------------------

function getHandler() {
  const layer = routeLayer('get', '/:serviceId/reentry');
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

describe('GET /:serviceId/reentry — behavioral', () => {
  afterEach(() => { mockDbCurrent = null; jest.clearAllMocks(); });

  test('returns raw stored windows, adjusted flag, and service-line defaults', async () => {
    const dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: { ...RECORD, advisory: JSON.stringify({ exterior_reentry_min: 20, interior_reentry_min: 45, reentry_adjusted: true }) },
      recordCols: RECORD_COLS,
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await getHandler()(
      { params: { serviceId: 'svc-1' }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      hasRecord: true,
      exteriorMinutes: 20,
      interiorMinutes: 45,
      adjusted: true,
      defaults: { exteriorMinutes: 30, interiorMinutes: 120 },
    });
  });

  test('no record → hasRecord false with defaults still present for the UI', async () => {
    const dbMock = makeRecordingDb({ svc: COMPLETED_SVC, record: null, recordCols: RECORD_COLS });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await getHandler()(
      { params: { serviceId: 'svc-1' }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      hasRecord: false,
      defaults: { exteriorMinutes: 30, interiorMinutes: 120 },
    });
  });

  test('legacy (pre-v1) record → hasRecord false so the editor stays hidden (codex P2 PR #3180)', async () => {
    const dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: { ...RECORD, report_template_version: 'legacy' },
      recordCols: RECORD_COLS,
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await getHandler()(
      { params: { serviceId: 'svc-1' }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      hasRecord: false,
      legacyRecord: true,
      defaults: { exteriorMinutes: 30, interiorMinutes: 120 },
    });
  });

  test('incomplete-visit record → hasRecord false so the editor stays hidden (codex P2 PR #3180 r2)', async () => {
    const dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: { ...RECORD, status: 'incomplete' },
      recordCols: RECORD_COLS,
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await getHandler()(
      { params: { serviceId: 'svc-1' }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      hasRecord: false,
      incompleteRecord: true,
      defaults: { exteriorMinutes: 30, interiorMinutes: 120 },
    });
  });

  test('a per-side marker reads back as adjusted', async () => {
    const dbMock = makeRecordingDb({
      svc: COMPLETED_SVC,
      record: {
        ...RECORD,
        advisory: JSON.stringify({ interior_reentry_min: 45, reentry_adjusted: { exterior: false, interior: true } }),
      },
      recordCols: RECORD_COLS,
    });
    mockDbCurrent = dbMock;
    const res = makeRes();
    await getHandler()(
      { params: { serviceId: 'svc-1' }, technicianId: 'admin-1', techRole: 'admin' },
      res,
      (err) => { throw err; },
    );
    expect(res.body).toMatchObject({ hasRecord: true, interiorMinutes: 45, adjusted: true });
  });
});
