// server/tests/closeout-handoff.test.js
//
// Phase 1B Part 1 unit & Activity-feed tests:
// - loadLastTechHandoff: resolves property scope via visit-property-scope (omits when ambiguous),
//   falls back to matching service_type / detectServiceLine for legacy null service_line rows,
//   redacts access codes, collapses whitespace, caps length, and fails soft.
// - handoffContextField: honors eligible:false context wrappers and skips queries.
// - flagShortDwellIfNeeded: flags <8m treatment stops quietly via deliverOpsDigest (ops_digest,
//   audience: 'fyi', ownerOnly: true) visible in Activity feed; skips WDO / inspection-only
//   profiles, missing profiles, assessments, callbacks, backfills, incomplete, adjusted>=8m.
const {
  HANDOFF_MAX_CHARS,
  loadLastTechHandoff,
  phase1ContextField,
  handoffContextField,
  flagShortDwellIfNeeded,
  summarizeHandoffNote,
} = require('../services/closeout-handoff');
const { extractHotspotMemory, buildTechCustomerRequest } = require('../services/closeout-hotspots');
const { breaksAlertRules } = require('../services/admin-alert-compose');
const { deliverOpsDigest } = require('../services/ops-digest');
const agentActivity = require('../services/agent-activity');
const NotificationService = require('../services/notification-service');

function buildMockKnex({
  currentVisit = null,
  properties = {},
  estimates = {},
  selfBookedAppointments = {},
  propertyPreferences = [],
  customerAccessCodes = [],
  serviceRecords = [],
  throwsOn = null,
  spy = null,
} = {}) {
  return (tableRaw) => {
    const table = String(tableRaw).split(/\s+as\s+/i)[0];
    if (throwsOn === table) {
      const boom = {
        join: () => boom,
        leftJoin: () => boom,
        where: () => boom,
        whereNot: () => boom,
        orderBy: () => boom,
        limit: () => boom,
        first: async () => { throw new Error('db down'); },
        select: async () => { throw new Error('db down'); },
      };
      return boom;
    }
    if (table === 'scheduled_services') {
      return {
        where: () => ({
          first: async () => currentVisit,
        }),
      };
    }
    if (table === 'customer_properties') {
      let idFilter = null;
      return {
        where: (cond) => { idFilter = cond?.id || null; return { first: async () => properties[idFilter] || null }; },
      };
    }
    if (table === 'estimates') {
      let idFilter = null;
      return {
        where: (cond) => { idFilter = cond?.id || null; return { first: async () => estimates[idFilter] || null }; },
      };
    }
    if (table === 'self_booked_appointments') {
      return {
        where: (cond) => ({
          first: async () => {
            const row = selfBookedAppointments[cond?.id] || null;
            return row && String(row.customer_id) === String(cond?.customer_id) ? row : null;
          },
        }),
      };
    }
    if (table === 'property_preferences') {
      return {
        where: () => ({ select: async () => propertyPreferences }),
      };
    }
    if (table === 'customer_access_codes') {
      return {
        where: () => ({ whereNotNull: () => ({ select: async () => customerAccessCodes }) }),
      };
    }
    let pageOffset = 0;
    let pageLimit = serviceRecords.length;
    const chain = {
      join: () => chain,
      leftJoin: () => chain,
      where: (...a) => { spy?.where?.(...a); return chain; },
      whereNull: (...a) => { spy?.whereNull?.(...a); return chain; },
      whereNot: (...a) => { spy?.whereNot?.(...a); return chain; },
      orderBy: () => chain,
      offset: (n) => { pageOffset = n; return chain; },
      limit: (n) => { pageLimit = n; return chain; },
      select: async () => serviceRecords.slice(pageOffset, pageOffset + pageLimit),
    };
    return chain;
  };
}

const PROPERTY_A = { address_line1: '100 Main St', address_line2: null, city: 'Sarasota', zip: '34236' };
const PROPERTY_B = { address_line1: '200 Bay Rd', address_line2: null, city: 'Sarasota', zip: '34236' };
const TREATMENT_PROFILE = {
  serviceKey: 'pest_general_quarterly',
  category: 'pest',
  completionMode: 'service_report',
  projectBacked: false,
  specialProject: false,
  requiresProject: false,
  createsServiceRecord: true,
};

describe('summarizeHandoffNote, loadLastTechHandoff, & handoffContextField', () => {
  test('redacts access codes, collapses whitespace, and caps length at HANDOFF_MAX_CHARS', async () => {
    const longNote = `  Gate code 1234. Treated kitchen pantry and exterior perimeter along lanai. ${'Checked baseboards thoroughly. '.repeat(8)}  `;
    const knex = buildMockKnex({
      currentVisit: { id: 'svc-2', property_id: 'prop-1' },
      properties: { 'prop-1': PROPERTY_A },
      serviceRecords: [{
        service_date: '2026-11-18',
        service_line: 'pest',
        service_type: 'Quarterly Pest Control',
        tech_name: 'Adam Smith',
        technician_notes: longNote,
        property_id: 'prop-1',
      }],
    });

    const result = await loadLastTechHandoff({
      knex,
      customerId: 'cust-1',
      propertyId: 'prop-1',
      serviceLine: 'pest',
      excludeServiceId: 'svc-2',
    });

    expect(result).toEqual({
      date: 'Nov 18',
      techName: 'Adam Smith',
      summary: expect.any(String),
    });
    expect(result.summary).not.toContain('1234');
    expect(result.summary.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(result.summary.startsWith('Gate code [redacted].')).toBe(true);
  });

  test('omits handoff when visits lack resolvable property identity or point to different properties', async () => {
    const ambiguousKnex = buildMockKnex({
      currentVisit: { id: 'svc-2', property_id: null, source_estimate_id: null, service_address_line1: null },
      serviceRecords: [{
        service_date: '2026-11-18',
        service_line: 'pest',
        service_type: 'Quarterly Pest Control',
        tech_name: 'Adam Smith',
        technician_notes: 'Treated another address.',
        property_id: null,
      }],
    });
    expect(await loadLastTechHandoff({
      knex: ambiguousKnex,
      customerId: 'cust-1',
      propertyId: null,
      serviceLine: 'pest',
      excludeServiceId: 'svc-2',
    })).toBeNull();

    const mismatchedKnex = buildMockKnex({
      currentVisit: { id: 'svc-2', property_id: 'prop-1' },
      properties: { 'prop-1': PROPERTY_A, 'prop-2': PROPERTY_B },
      serviceRecords: [{
        service_date: '2026-11-18',
        service_line: 'pest',
        service_type: 'Quarterly Pest Control',
        tech_name: 'Adam Smith',
        technician_notes: 'Property B note should not leak.',
        property_id: 'prop-2',
      }],
    });
    expect(await loadLastTechHandoff({
      knex: mismatchedKnex,
      customerId: 'cust-1',
      propertyId: 'prop-1',
      serviceLine: 'pest',
      excludeServiceId: 'svc-2',
    })).toBeNull();
  });

  test('includes legacy records with null service_line matching the service line / type and skips unrelated lines', async () => {
    const whereCalls = [];
    const knex = buildMockKnex({
      currentVisit: { id: 'svc-3', property_id: 'prop-1' },
      properties: { 'prop-1': PROPERTY_A },
      serviceRecords: [
        {
          service_date: '2026-11-25',
          service_line: null,
          service_type: 'Lawn Treatment',
          tech_name: 'Chris',
          technician_notes: 'Wrong service line.',
          property_id: 'prop-1',
        },
        {
          service_date: '2026-11-18',
          service_line: null,
          service_type: 'Quarterly Pest Control',
          tech_name: 'Adam Smith',
          technician_notes: 'Legacy null service_line note.',
          property_id: 'prop-1',
        },
      ],
      spy: { where: (...a) => whereCalls.push(a) },
    });

    const result = await loadLastTechHandoff({
      knex,
      customerId: 'cust-1',
      propertyId: 'prop-1',
      serviceLine: 'pest',
      serviceType: 'Quarterly Pest Control',
      excludeServiceId: 'svc-3',
      beforeDate: '2026-12-01',
    });

    expect(result).toEqual({
      date: 'Nov 18',
      techName: 'Adam Smith',
      summary: 'Legacy null service_line note.',
    });
    expect(whereCalls).toContainEqual(['sr.service_date', '<=', '2026-12-01']);
  });

  test('pages past 25 newer visits at other properties to find the latest matching property note', async () => {
    const otherRecords = Array.from({ length: 27 }, (_, idx) => ({
      id: `other-${idx}`,
      service_date: '2026-11-29',
      service_line: 'pest',
      service_type: 'Quarterly Pest Control',
      tech_name: 'Bob',
      technician_notes: `Other property ${idx}`,
      property_id: 'prop-2',
    }));
    const matchingRecord = {
      id: 'match-1',
      service_date: '2026-10-15',
      service_line: 'pest',
      service_type: 'Quarterly Pest Control',
      tech_name: 'Adam Smith',
      technician_notes: 'Gate stays unlocked on side.',
      property_id: 'prop-1',
    };
    const knex = buildMockKnex({
      currentVisit: { id: 'svc-99', property_id: 'prop-1' },
      properties: { 'prop-1': PROPERTY_A, 'prop-2': PROPERTY_B },
      serviceRecords: [...otherRecords, matchingRecord],
    });

    const result = await loadLastTechHandoff({
      knex,
      customerId: 'cust-1',
      propertyId: 'prop-1',
      serviceLine: 'pest',
      excludeServiceId: 'svc-99',
    });

    expect(result).toEqual({
      date: 'Oct 15',
      techName: 'Adam Smith',
      summary: 'Gate stays unlocked on side.',
    });
  });

  test('phase1ContextField and handoffContextField stay dark (zero DB queries) while GATE_FAST_COMPLETE_PHASE1 is off', async () => {
    const prev = process.env.GATE_FAST_COMPLETE_PHASE1;
    delete process.env.GATE_FAST_COMPLETE_PHASE1;
    try {
      expect(phase1ContextField()).toEqual({});
      let queried = false;
      const knex = () => { queried = true; return {}; };
      const out = await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-1', customerId: 'cust-1', serviceType: 'Quarterly Pest Control' },
      });
      expect(out).toEqual({});
      expect(queried).toBe(false);

      process.env.GATE_FAST_COMPLETE_PHASE1 = 'false';
      expect(phase1ContextField()).toEqual({});
      expect(await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-1', customerId: 'cust-1', serviceType: 'Quarterly Pest Control' },
      })).toEqual({});
      expect(queried).toBe(false);

      process.env.GATE_FAST_COMPLETE_PHASE1 = '1';
      expect(phase1ContextField()).toEqual({});

      process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
      expect(phase1ContextField()).toEqual({ fastCompletePhase1: true });
    } finally {
      if (prev === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
      else process.env.GATE_FAST_COMPLETE_PHASE1 = prev;
    }
  });

  test('all four fast-complete context routes wire phase1ContextField', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin-dispatch.js'), 'utf8');
    const matches = src.match(/closeout-handoff'\)\.phase1ContextField\(\)/g) || [];
    expect(matches).toHaveLength(4);
  });

  test('handoffContextField returns {} when context wrapper says eligible: false', async () => {
    const prev = process.env.GATE_FAST_COMPLETE_PHASE1;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
    try {
      let queried = false;
      const knex = () => { queried = true; return {}; };
      const out = await handoffContextField(knex, {
        ok: true,
        eligible: false,
        service: { id: 'svc-1', customerId: 'cust-1', serviceType: 'Quarterly Pest Control' },
      });
      expect(out).toEqual({});
      expect(queried).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
      else process.env.GATE_FAST_COMPLETE_PHASE1 = prev;
    }
  });

  test('returns null on blank note, missing inputs, or DB failure (fails soft)', async () => {
    expect(summarizeHandoffNote('   ')).toBe('');
    expect(await loadLastTechHandoff({ knex: buildMockKnex(), customerId: null, serviceLine: 'pest' })).toBeNull();
    expect(await loadLastTechHandoff({ knex: buildMockKnex({ currentVisit: { id: 'svc-1', property_id: 'p1' }, properties: { p1: PROPERTY_A } }), customerId: 'cust-1', serviceLine: 'pest', excludeServiceId: 'svc-1' })).toBeNull();
    expect(await loadLastTechHandoff({
      knex: buildMockKnex({
        currentVisit: { id: 'svc-1', property_id: 'p1' },
        properties: { p1: PROPERTY_A },
        serviceRecords: [{ service_date: '2026-11-18', service_line: 'pest', property_id: 'p1', technician_notes: '   ' }],
      }),
      customerId: 'cust-1',
      serviceLine: 'pest',
      excludeServiceId: 'svc-1',
    })).toBeNull();
    expect(await loadLastTechHandoff({
      knex: buildMockKnex({
        currentVisit: { id: 'svc-1', property_id: 'p1' },
        properties: { p1: PROPERTY_A },
        throwsOn: 'service_records',
      }),
      customerId: 'cust-1',
      serviceLine: 'pest',
      excludeServiceId: 'svc-1',
    })).toBeNull();
  });
});

describe('treatmentAddonsContextField, evaluateAddOnBillingReview, buildAddOnBillingHoldAlertInput, & ensureSkippedAddonFollowupAlert (Same-Driveway PR 1C)', () => {
  const {
    isTreatmentAddon,
    treatmentAddonsContextField,
    evaluateAddOnBillingReview,
    buildAddOnBillingHoldAlertInput,
    ensureSkippedAddonFollowupAlert,
  } = require('../services/closeout-handoff');

  test('filters out billing-only items (Termite Bond, WaveGuard Membership, WaveGuard Initial Setup) and area_addon_* while keeping physical treatment installs', () => {
    expect(isTreatmentAddon({ service_key_snapshot: 'termite_bait_station', service_name: 'Termite Bait Station' })).toBe(true);
    expect(isTreatmentAddon({ service_key_snapshot: 'rodent_bait_station', service_name: 'Rodent Bait Station' })).toBe(true);
    expect(isTreatmentAddon({ service_key_snapshot: 'termite_installation_setup', service_name: 'Termite Installation Setup' })).toBe(true);
    expect(isTreatmentAddon({ service_key_snapshot: 'rodent_bait_setup', service_name: 'Rodent Bait Setup' })).toBe(true);
    expect(isTreatmentAddon({ service_key_snapshot: 'mosquito_treatment', service_name: 'Mosquito Treatment' })).toBe(true);
    expect(isTreatmentAddon({ service_key_snapshot: 'mosquito_treatment', service_name: 'WaveGuard Mosquito Treatment' })).toBe(true);
    expect(isTreatmentAddon({ service_key_snapshot: 'termite_bond', service_name: 'Termite Bond' })).toBe(false);
    expect(isTreatmentAddon({ service_key_snapshot: 'waveguard_membership', service_name: 'WaveGuard Membership' })).toBe(false);
    expect(isTreatmentAddon({ service_key_snapshot: 'waveguard_initial_setup', service_name: 'WaveGuard Initial Setup Service' })).toBe(false);
    expect(isTreatmentAddon({ service_key_snapshot: null, service_name: 'WaveGuard Initial Setup Service' })).toBe(false);
    expect(isTreatmentAddon({ service_key_snapshot: 'area_addon_fire_ant', service_name: 'Fire Ant Spot Treatment' })).toBe(false);
  });

  test('returns { treatmentAddons } when treatments exist, {} when none, and { treatmentAddonsUnavailable: true } on DB failure', async () => {
    const fakeKnex = (rows) => () => ({
      where() { return this; },
      orderBy() { return this; },
      select: async () => rows,
    });
    expect(await treatmentAddonsContextField(fakeKnex([
      { id: 'a1', service_id: 's1', service_key_snapshot: 'termite_bond', service_name: 'Termite Bond' },
      { id: 'a2', service_id: 's2', service_key_snapshot: 'termite_bait_station', service_name: 'Termite Bait Station' },
    ]), 'svc-1')).toEqual({
      treatmentAddons: [{ id: 'a2', serviceId: 's2', serviceKey: 'termite_bait_station', serviceName: 'Termite Bait Station' }],
    });
    expect(await treatmentAddonsContextField(fakeKnex([
      { id: 'a1', service_id: 's1', service_key_snapshot: 'termite_bond', service_name: 'Termite Bond' },
    ]), 'svc-1')).toEqual({});
    const failingKnex = () => ({ where() { return this; }, orderBy() { return this; }, select: async () => { throw new Error('db down'); } });
    expect(await treatmentAddonsContextField(failingKnex, 'svc-1')).toEqual({ treatmentAddonsUnavailable: true });
  });

  test('verifies every scheduled treatment add-on by ID (including snake_case/emoji names), holds on missing or skipped outcomes, and fails closed on DB errors', async () => {
    const fakeKnex = (rows) => () => ({ where() { return this; }, select: async () => rows });
    const rows = [
      { id: 'a1', service_key_snapshot: 'termite_bond', service_name: 'Termite Bond' },
      { id: 'a2', service_key_snapshot: 'termite_bait_station', service_name: 'termite_bait_station' },
    ];
    // Legacy/automated closeouts that do not carry the interactive add-on check signal preserve existing billing
    const legacy = await evaluateAddOnBillingReview({ knex: fakeKnex(rows), serviceId: 'svc-1', completionInput: { body: {} } });
    expect(legacy.hold).toBe(false);
    expect(legacy.treatmentAddonHold).toBe(false);

    // Interactive closeouts carrying treatmentAddonCheckEnforced hold when scheduled add-ons are unconfirmed
    const missing = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1', completionInput: { body: { treatmentAddonCheckEnforced: true } },
    });
    expect(missing.hold).toBe(true);
    expect(missing.treatmentAddonHold).toBe(true);
    expect(missing.missingRows).toHaveLength(1);
    expect(missing.missingRows[0].label).toBe('Additional treatment');

    // Explicit done outcome with a non-blank note for every treatment add-on allows normal billing
    const allDone = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1',
      completionInput: { body: { treatmentAddonOutcomes: [{ id: 'a2', status: 'done', note: 'Checked 12 stations' }] } },
    });
    expect(allDone.hold).toBe(false);
    expect(allDone.skippedRows).toEqual([]);
    expect(allDone.missingRows).toEqual([]);

    // Done outcome with empty/blank or non-string note stays unconfirmed and holds billing
    const blankDoneNote = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1',
      completionInput: { body: { treatmentAddonOutcomes: [{ id: 'a2', status: 'done', note: '   ' }] } },
    });
    expect(blankDoneNote.hold).toBe(true);
    expect(blankDoneNote.missingRows).toHaveLength(1);

    const objectNote = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1',
      completionInput: { body: { treatmentAddonOutcomes: [{ id: 'a2', status: 'done', note: { bogus: true } }] } },
    });
    expect(objectNote.hold).toBe(true);
    expect(objectNote.missingRows).toHaveLength(1);

    // Duplicate IDs with conflicting outcomes (not_done followed by done) MUST hold billing
    const conflictingDupes = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1',
      completionInput: {
        body: {
          treatmentAddonOutcomes: [
            { id: 'a2', status: 'not_done', reason: 'Locked gate' },
            { id: 'a2', status: 'done', note: 'Attempted override' },
          ],
        },
      },
    });
    expect(conflictingDupes.hold).toBe(true);
    expect(conflictingDupes.missingRows).toHaveLength(1);

    // Contradictory entry in notDoneTreatmentAddons carrying status:'done' MUST hold billing
    const contradictoryNotDone = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1',
      completionInput: { body: { notDoneTreatmentAddons: [{ id: 'a2', status: 'done', note: 'Sneaky done' }] } },
    });
    expect(contradictoryNotDone.hold).toBe(true);
    expect(contradictoryNotDone.missingRows).toHaveLength(1);

    // Stale/wrong ID with matching name must NOT confirm a different scheduled row
    const staleId = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1',
      completionInput: { body: { treatmentAddonOutcomes: [{ id: 'stale-99', serviceName: 'termite_bait_station', status: 'done', note: 'Done' }] } },
    });
    expect(staleId.hold).toBe(true);
    expect(staleId.missingRows).toHaveLength(1);

    const skippedSnake = await evaluateAddOnBillingReview({
      knex: fakeKnex(rows), serviceId: 'svc-1',
      completionInput: { body: { treatmentAddonOutcomes: [{ id: 'a2', serviceName: 'termite_bait_station', status: 'not_done', reason: 'Locked gate' }] } },
    });
    expect(skippedSnake.hold).toBe(true);
    expect(skippedSnake.skippedRows).toHaveLength(1);
    expect(skippedSnake.skippedRows[0].label).toBe('Additional treatment (Locked gate)');

    const billingOnly = await evaluateAddOnBillingReview({
      knex: fakeKnex([rows[0]]), serviceId: 'svc-1',
      completionInput: { body: { notDoneTreatmentAddons: [{ id: 'a1', serviceName: 'Termite Bond' }] } },
    });
    expect(billingOnly.hold).toBe(false);
    expect(billingOnly.skippedRows).toEqual([]);

    const failingKnex = () => ({ where() { return this; }, select: async () => { throw new Error('db down'); } });
    const dbErr = await evaluateAddOnBillingReview({
      knex: failingKnex, serviceId: 'svc-1', completionInput: { body: { treatmentAddonCheckEnforced: true } },
    });
    expect(dbErr.hold).toBe(true);
    expect(dbErr.lookupFailed).toBe(true);
  });

  test('builds distinct billing-hold alert copy for skipped treatment add-ons vs unverified chemical add-ons', () => {
    const svc = { id: 'svc-1', customer_id: 'cust-1', service_type: 'Quarterly Pest Control' };
    const chemAlert = buildAddOnBillingHoldAlertInput({
      svc, record: { id: 'rec-1' },
      review: { hold: true, chemicalHold: true, treatmentAddonHold: false, skippedRows: [], missingRows: [] },
      unpaidExistingOnChemicalHold: false, applicationRequiredCode: 'CHEMICAL_ADDON_APPLICATION_REQUIRED',
    });
    expect(chemAlert.spec.action).toBe('review held invoice for unverified chemical add-on');
    expect(chemAlert.options.metadata.reason).toBe('CHEMICAL_ADDON_APPLICATION_REQUIRED');
    expect(breaksAlertRules(chemAlert.spec.why)).toBe(false);

    const skippedAlert = buildAddOnBillingHoldAlertInput({
      svc, record: { id: 'rec-1' },
      review: { hold: true, chemicalHold: false, treatmentAddonHold: true, skippedRows: [{ label: 'Rodent Bait Station (Locked gate)' }], missingRows: [] },
      unpaidExistingOnChemicalHold: false, applicationRequiredCode: 'CHEMICAL_ADDON_APPLICATION_REQUIRED',
    });
    expect(skippedAlert.spec.action).toBe('review held invoice for skipped add-on');
    expect(skippedAlert.spec.why).not.toMatch(/chemical/i);
    expect(skippedAlert.options.metadata.reason).toBe('treatment_addon_not_done');
    expect(skippedAlert.options.detail).toContain('Rodent Bait Station (Locked gate)');
    expect(breaksAlertRules(skippedAlert.spec.why)).toBe(false);
  });

  test('raises verified office schedule bell for skipped or unconfirmed add-ons with accurate billing wording, and fails closed (503) on error', async () => {
    const notifySpy = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue({ id: 'notif-1' });
    const svc = {
      id: '11111111-1111-4111-8111-111111111111',
      customer_id: 'cust-1',
      technician_id: 'tech-1',
      scheduled_date: new Date(2026, 11, 10),
      window_start: '09:00:00',
      service_type: 'Quarterly Pest Control',
      customer_first_name: 'Pat',
      customer_last_name: 'Rivera',
    };
    const review = { skippedRows: [{ id: 'a2', label: 'Termite Bait Station (Locked back gate)' }], missingRows: [] };
    try {
      // Neutral wording when neither billingHeld nor confirmedCovered is proven
      const okNeutral = await ensureSkippedAddonFollowupAlert({
        svc, record: { id: 'rec-1' }, review, billingHeld: false, confirmedCovered: false,
        completionInput: { actor: { technician: { name: 'Alex Tech' } } },
      });
      expect(okNeutral).toBeNull();
      expect(notifySpy).toHaveBeenCalledWith(
        'schedule',
        'Schedule — follow up on skipped add-on treatment',
        'Alex Tech skipped 1 add-on treatment for Pat Rivera',
        expect.objectContaining({
          bell: true,
          link: '/admin/dispatch?tab=schedule&date=2026-12-10&appointment=11111111-1111-4111-8111-111111111111',
          dedupeKey: 'tech_not_done_addon:11111111-1111-4111-8111-111111111111:2026-12-10:09:00',
        }),
      );
      expect(breaksAlertRules(notifySpy.mock.calls[0][2])).toBe(false);
      expect(notifySpy.mock.calls[0][3].detail).toContain('verify whether billing adjustment is needed');
      expect(notifySpy.mock.calls[0][3].detail).not.toContain('already paid');

      // Covered visit with unconfirmed (missingRows) add-on still raises follow-up when no billing alert covers it
      const okUnconfirmed = await ensureSkippedAddonFollowupAlert({
        svc, record: { id: 'rec-1' },
        review: { skippedRows: [], missingRows: [{ id: 'a2', label: 'Termite Bait Station' }] },
        billingHeld: false, confirmedCovered: true, billingAlertSent: false,
      });
      expect(okUnconfirmed).toBeNull();
      expect(notifySpy).toHaveBeenCalledTimes(2);
      expect(notifySpy.mock.calls[1][1]).toBe('Schedule — verify unconfirmed add-on treatment');
      expect(notifySpy.mock.calls[1][3].detail).toContain('already paid or covered');

      notifySpy.mockResolvedValueOnce(null);
      const releaseMock = jest.fn(async () => true);
      const fail503 = await ensureSkippedAddonFollowupAlert({
        svc, record: { id: 'rec-1' }, review, billingHeld: false, confirmedCovered: true,
        completionAttempt: { id: 'att-1' },
        CompletionAttempts: { releaseCompletionAttemptForResume: releaseMock, STALE_SIDE_EFFECTS_MS: 300000 },
      });
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect(fail503).toMatchObject({ status: 503, body: { code: 'skipped_addon_alert_failed', serviceRecordId: 'rec-1' } });
    } finally {
      notifySpy.mockRestore();
    }
  });
});

describe('flagShortDwellIfNeeded', () => {
  let prevPhase1Gate;
  beforeEach(() => {
    prevPhase1Gate = process.env.GATE_FAST_COMPLETE_PHASE1;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
  });
  afterEach(() => {
    if (prevPhase1Gate === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
    else process.env.GATE_FAST_COMPLETE_PHASE1 = prevPhase1Gate;
  });

  const baseSvc = {
    id: '11111111-1111-1111-1111-111111111111',
    customer_id: 'cust-1',
    technician_id: 'tech-2',
    tech_name: 'Jordan Lee',
    first_name: 'Pat',
    last_name: 'Jones',
    service_type: 'Quarterly Pest Control',
    service_key: 'pest_general_quarterly',
    actual_start_time: '2026-12-01T14:00:00.000Z',
    is_callback: false,
  };

  test('stays dark and sends zero digest while GATE_FAST_COMPLETE_PHASE1 is off', async () => {
    delete process.env.GATE_FAST_COMPLETE_PHASE1;
    const sendDigest = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'd1' }));
    const res = await flagShortDwellIfNeeded({
      svc: baseSvc,
      record: { id: 'rec-dark', status: 'completed' },
      completionEndedAt: new Date('2026-12-01T14:05:30.000Z'),
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    });
    expect(res).toEqual({ flagged: false, reason: 'gate_off' });
    expect(sendDigest).not.toHaveBeenCalled();
  });

  test('writes quiet fyi ops_digest row retrievable by the owner via Activity feed', async () => {
    const prevInApp = process.env.GATE_OPS_DIGESTS_IN_APP;
    const prevActivity = process.env.GATE_AGENT_ACTIVITY;
    process.env.GATE_OPS_DIGESTS_IN_APP = 'true';
    process.env.GATE_AGENT_ACTIVITY = 'true';

    const writtenRows = [];
    const notifySpy = jest.spyOn(NotificationService, 'notifyAdmin').mockImplementation(
      async (category, title, body, opts = {}) => {
        const row = {
          id: 'notif-1',
          recipient_type: 'admin',
          category,
          title,
          body,
          detail: opts.detail || null,
          link: opts.link || null,
          metadata: opts.metadata || {},
          created_at: new Date('2026-12-01T14:05:30.000Z'),
          read_at: null,
          done_at: null,
          resolution: null,
          version: 'v1',
        };
        writtenRows.push(row);
        return row;
      },
    );

    try {
      const res = await flagShortDwellIfNeeded({
        svc: baseSvc,
        record: { id: 'rec-1', status: 'completed' },
        completionEndedAt: new Date('2026-12-01T14:05:30.000Z'),
        completionProfile: TREATMENT_PROFILE,
        sendDigest: deliverOpsDigest,
      });

      expect(res).toEqual({ flagged: true, elapsedMinutes: 5 });
      expect(writtenRows).toHaveLength(1);
      const row = writtenRows[0];
      expect(row.category).toBe('ops_digest');
      expect(row.title).toBe('Schedule — Short stop under 8 min');
      expect(row.body).toContain('Jordan closed Pat Jones');
      expect(row.body).toContain('in 5 min.');
      expect(breaksAlertRules(row.body)).toBe(false);
      expect(row.metadata).toMatchObject({
        opsKey: 'short-stop',
        kind: 'FYI',
        audience: 'fyi',
        feed: 'activity',
        ownerOnly: true,
        severity: 'fyi',
        serviceId: baseSvc.id,
        serviceRecordId: 'rec-1',
        elapsedMinutes: 5,
        technicianId: 'tech-2',
      });

      const feed = agentActivity.buildActivity({ digests: writtenRows });
      expect(feed.items).toHaveLength(1);
      expect(feed.items[0]).toMatchObject({
        kind: 'digest',
        title: 'Schedule — Short stop under 8 min',
        subtitle: 'short stop · FYI',
        status: 'completed',
        link: '/admin/dispatch',
      });
    } finally {
      notifySpy.mockRestore();
      if (prevInApp === undefined) delete process.env.GATE_OPS_DIGESTS_IN_APP;
      else process.env.GATE_OPS_DIGESTS_IN_APP = prevInApp;
      if (prevActivity === undefined) delete process.env.GATE_AGENT_ACTIVITY;
      else process.env.GATE_AGENT_ACTIVITY = prevActivity;
    }
  });

  test('reports flagged: false when in-app digests are disabled or notification write fails', async () => {
    const prevInApp = process.env.GATE_OPS_DIGESTS_IN_APP;
    const prevActivity = process.env.GATE_AGENT_ACTIVITY;

    try {
      process.env.GATE_OPS_DIGESTS_IN_APP = 'false';
      process.env.GATE_AGENT_ACTIVITY = 'true';
      const offResult = await flagShortDwellIfNeeded({
        svc: baseSvc,
        record: { id: 'rec-off', status: 'completed' },
        completionEndedAt: new Date('2026-12-01T14:05:30.000Z'),
        completionProfile: TREATMENT_PROFILE,
        sendDigest: deliverOpsDigest,
      });
      expect(offResult).toEqual({ flagged: false, reason: 'not_delivered' });

      process.env.GATE_OPS_DIGESTS_IN_APP = 'true';
      const notifySpy = jest.spyOn(NotificationService, 'notifyAdmin').mockRejectedValueOnce(new Error('db write failed'));
      const failResult = await flagShortDwellIfNeeded({
        svc: baseSvc,
        record: { id: 'rec-fail', status: 'completed' },
        completionEndedAt: new Date('2026-12-01T14:05:30.000Z'),
        completionProfile: TREATMENT_PROFILE,
        sendDigest: deliverOpsDigest,
      });
      expect(failResult).toEqual({ flagged: false, reason: 'not_delivered' });
      notifySpy.mockRestore();
    } finally {
      if (prevInApp === undefined) delete process.env.GATE_OPS_DIGESTS_IN_APP;
      else process.env.GATE_OPS_DIGESTS_IN_APP = prevInApp;
      if (prevActivity === undefined) delete process.env.GATE_AGENT_ACTIVITY;
      else process.env.GATE_AGENT_ACTIVITY = prevActivity;
    }
  });

  test('sanitizes dotted or bracketed customer/service names so alert rules never trip', async () => {
    const sendDigest = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'd1' }));
    const res = await flagShortDwellIfNeeded({
      svc: {
        ...baseSvc,
        first_name: 'Dr. St.',
        last_name: 'Augustine [VIP]',
        service_type: 'Quarterly_Pest! Follow. Next',
      },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    });
    expect(res.flagged).toBe(true);
    expect(breaksAlertRules(sendDigest.mock.calls[0][0].summary)).toBe(false);
  });

  test('excludes WDO and inspection-only profiles, missing profiles, >=8m stops, backfills, incomplete, callbacks, and adjusted>=8m', async () => {
    const sendDigest = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'd1' }));

    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, actual_start_time: null, check_in_time: '2026-12-01T14:02:00.000Z' },
      completionEndedAt: new Date('2026-12-01T14:05:00.000Z'),
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: true, elapsedMinutes: 3 });
    sendDigest.mockClear();

    // WDO inspection (special_project + inspection serviceKey/service_type)
    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, service_key: 'wdo_inspection', service_type: 'WDO Inspection' },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      completionProfile: {
        serviceKey: 'wdo_inspection',
        category: 'inspection',
        completionMode: 'special_project',
        projectType: 'wdo_inspection',
        projectBacked: true,
        specialProject: true,
        requiresProject: true,
      },
      sendDigest,
    })).toEqual({ flagged: false, reason: 'not_eligible' });

    // Inspection-only service_report profile (even without "WDO" in name)
    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, service_key: 'pest_check', service_type: 'Annual Check' },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      completionProfile: {
        serviceKey: 'pest_check',
        category: 'inspection',
        completionMode: 'service_report',
        findingsType: 'rodent_inspection',
        projectBacked: false,
      },
      sendDigest,
    })).toEqual({ flagged: false, reason: 'not_eligible' });

    // Missing completionProfile fails closed
    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      completionProfile: null,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'not_eligible' });

    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:08:00.000Z'),
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'duration_ok_or_missing' });

    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, actual_start_time: null, check_in_time: null, arrived_at: null, on_site_at: null },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'duration_ok_or_missing' });

    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      effectiveTimeOnSite: 12,
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'duration_ok_or_missing' });

    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      isBackfill: true,
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'not_eligible' });

    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      isIncomplete: true,
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'not_eligible' });

    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, is_callback: true },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'not_eligible' });

    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, time_on_site_adjusted_minutes: 15 },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      completionProfile: TREATMENT_PROFILE,
      sendDigest,
    })).toEqual({ flagged: false, reason: 'adjusted_above_threshold' });

    expect(sendDigest).not.toHaveBeenCalled();
  });
});

describe('Phase 2 Per-Home Hotspot Memory & Verbatim Customer Request Proof', () => {
  test('extractHotspotMemory finds repeated Phase 1A pest+zone pairs (>=2 visits within 365d), ignores routine boilerplate, and distinguishes Fire ants from Ants', () => {
    const records = [
      { service_date: '2026-11-12', technician_notes: 'Activity noted: Ants at kitchen. Swept accessible eaves.', structured_notes: { observations: ['Activity noted: Ants at kitchen.'] } },
      { service_date: '2026-10-10', technician_notes: 'Saw ants near kitchen pantry. Fire ants by front entry.', structured_notes: {} },
      { service_date: '2026-09-05', technician_notes: 'Perimeter barrier completed. Swept accessible eaves. No visible pest activity observed (all clear).', structured_notes: {} },
      { service_date: '2026-08-01', technician_notes: 'Fire ants near front entry again. No wasps observed.', structured_notes: {} },
      { service_date: '2025-01-01', technician_notes: 'Roaches in garage.', structured_notes: {} }, // >365d before 2026-12-01 -> excluded
      { service_date: '2024-11-01', technician_notes: 'Roaches in garage.', structured_notes: {} }, // >365d -> excluded
    ];

    const hotspots = extractHotspotMemory(records, { beforeDate: '2026-12-01' });
    expect(hotspots).toEqual([
      { label: 'Ants · Kitchen', count: 2, scannedVisits: 4, lastDate: 'Nov 12' },
      { label: 'Fire ants · Front entry', count: 2, scannedVisits: 4, lastDate: 'Oct 10' },
    ]);
  });

  test('buildTechCustomerRequest redacts access codes, strips call-sourced words, and blocks money wording', () => {
    expect(buildTechCustomerRequest({
      customer_request: 'Please check ants by kitchen sink, gate code 4821',
      customer_request_source: 'picker',
      customer_request_pests: ['ants'],
    }, 'pest')).toEqual({
      text: 'Please check ants by kitchen sink, gate code [redacted]',
      pests: ['Ants'],
      quoted: true,
    });

    // Owner ruling D1 A: call-sourced words stay off tech screen
    expect(buildTechCustomerRequest({
      customer_request: 'Caller said ants in master bedroom',
      customer_request_source: 'call',
    }, 'pest')).toBeNull();

    // No prices on tech screens
    expect(buildTechCustomerRequest({
      customer_request: 'Quoted $149 for extra perimeter spray',
      customer_request_source: 'text',
    }, 'pest')).toBeNull();

    // Unknown/missing authorship withholds customer_request text; office stays unquoted
    expect(buildTechCustomerRequest({
      customer_request: 'Legacy unattributed request',
      customer_request_source: null,
    }, 'pest')).toBeNull();
    expect(buildTechCustomerRequest({
      customer_request: 'Check north side near pool',
      customer_request_source: 'office',
    }, 'pest')).toEqual({ text: 'Check north side near pool', pests: [], quoted: false });

    // Self-booked fallback note requires proven public-form booking provenance (Codex P2)
    expect(buildTechCustomerRequest({
      notes: 'Self-booked. Notes: Please spray around the back patio.',
    }, 'pest')).toBeNull();
    expect(buildTechCustomerRequest({
      self_booking_id: 'sb-ai',
      notes: 'Self-booked. Notes: Assistant summary of call.',
    }, 'pest', { bookingRow: { source: null, customer_notes: 'Assistant summary of call.' } })).toBeNull();
    expect(buildTechCustomerRequest({
      self_booking_id: 'sb-pub',
      notes: 'Self-booked. Notes: Stale copied note.',
    }, 'pest', { bookingRow: { source: 'direct', customer_notes: 'Please spray around the back patio.' } })).toEqual({
      text: 'Please spray around the back patio.',
      pests: [],
      quoted: true,
    });
  });

  test('handoffContextField returns lastTechHandoff, same-property hotspotMemory, and customerRequest together when Phase 1 is live', async () => {
    const prev = process.env.GATE_FAST_COMPLETE_PHASE1;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
    try {
      const knex = buildMockKnex({
        currentVisit: {
          id: 'svc-10',
          property_id: 'prop-1',
          customer_request: 'We see ants on the lanai every evening.',
          customer_request_source: 'picker',
          customer_request_pests: ['ants'],
        },
        properties: { 'prop-1': PROPERTY_A, 'prop-2': PROPERTY_B },
        serviceRecords: [
          { id: 'r1', service_date: '2026-11-12', service_line: 'pest', property_id: 'prop-1', tech_name: 'Jordan', technician_notes: 'Activity noted: Ants at lanai / patio.' },
          { id: 'r2', service_date: '2026-10-12', service_line: 'pest', property_id: 'prop-2', tech_name: 'Bob', technician_notes: 'Activity noted: Roaches at garage.' },
          { id: 'r3', service_date: '2026-09-12', service_line: 'pest', property_id: 'prop-1', tech_name: 'Jordan', technician_notes: 'Ants along lanai track again.' },
          { id: 'r4', service_date: '2026-08-12', service_line: 'pest', property_id: 'prop-2', tech_name: 'Bob', technician_notes: 'Roaches in garage.' },
        ],
      });

      const out = await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-10', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-01' },
      });

      expect(out.lastTechHandoff).toEqual({ date: 'Nov 12', techName: 'Jordan', summary: 'Activity noted: Ants at lanai / patio.' });
      expect(out.hotspotMemory).toEqual([{ label: 'Ants · Lanai / patio', count: 2, scannedVisits: 2, lastDate: 'Nov 12' }]);
      expect(out.customerRequest).toEqual({ text: 'We see ants on the lanai every evening.', pests: ['Ants'], quoted: true });
    } finally {
      if (prev === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
      else process.env.GATE_FAST_COMPLETE_PHASE1 = prev;
    }
  });

  test('P1-3 & P1-4: never cross-pairs pests and zones across separate observations, counts each pair once per visit, and preserves 1,000-record handoff scan depth', async () => {
    const hotspots = extractHotspotMemory([
      { service_date: '2026-11-12', technician_notes: 'Ants in kitchen and wasps in garage. Ants by kitchen sink.', structured_notes: { observations: ['Ants in kitchen. Inspected garage.'] } },
      { service_date: '2026-10-12', technician_notes: 'Ants in kitchen and wasps in garage.', structured_notes: { observations: ['Ants in kitchen. Inspected garage.'] } },
    ], { beforeDate: '2026-12-01' });
    const labels = hotspots.map((h) => h.label);
    expect(labels).toEqual(['Ants · Kitchen', 'Wasps · Garage']);
    expect(labels).not.toContain('Ants · Garage');
    expect(labels).not.toContain('Wasps · Kitchen');
    expect(hotspots[0].count).toBe(2);

    // Routine inspection-only and negative-finding notes (including "for ant activity") never produce a repeat hotspot
    expect(extractHotspotMemory([
      { service_date: '2026-11-12', technician_notes: 'Inspected garage. Checked kitchen for ant activity. Inspected eaves for wasps.', structured_notes: {} },
      { service_date: '2026-10-12', technician_notes: 'Inspected garage. Checked kitchen for ant activity. Checked pantry for ants, none found.', structured_notes: {} },
    ], { beforeDate: '2026-12-01' })).toEqual([]);

    // Mixed positive + inspection clause keeps only the positive hotspot; inspection + explicit finding counts cleanly
    expect(extractHotspotMemory([
      { service_date: '2026-11-12', technician_notes: 'Ants in kitchen and inspected garage.', structured_notes: {} },
      { service_date: '2026-10-12', technician_notes: 'Checked kitchen for ants, found trail and inspected garage.', structured_notes: {} },
    ], { beforeDate: '2026-12-01' }).map((h) => h.label)).toEqual(['Ants · Kitchen']);

    // Busy multi-property account: 300 non-matching rows before matching property handoff (>250, <=1000)
    const prev = process.env.GATE_FAST_COMPLETE_PHASE1;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
    try {
      const filler = Array.from({ length: 300 }, (_, i) => ({
        id: `other-${i}`, service_date: '2026-11-01', service_line: 'pest', property_id: 'prop-2', tech_name: 'Bob', technician_notes: 'Routine visit at prop 2.',
      }));
      const knex = buildMockKnex({
        currentVisit: { id: 'svc-99', property_id: 'prop-1' },
        properties: { 'prop-1': PROPERTY_A, 'prop-2': PROPERTY_B },
        serviceRecords: [
          ...filler,
          { id: 'r-match', service_date: '2025-05-01', service_line: 'pest', property_id: 'prop-1', tech_name: 'Jordan', technician_notes: 'Treated foundation seam.' },
        ],
      });
      const out = await handoffContextField(knex, {
        ok: true, eligible: true,
        service: { id: 'svc-99', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-01' },
      });
      expect(out.lastTechHandoff).toEqual({ date: 'May 1', techName: 'Jordan', summary: 'Treated foundation seam.' });

      // Codex P2 booking provenance through handoffContextField:
      // 1) Recurring child with copied "Self-booked. Notes:" but no self_booking_id -> omitted
      const seededOut = await handoffContextField(buildMockKnex({
        currentVisit: { id: 'svc-seed', customer_id: 'cust-1', property_id: 'prop-1', notes: 'Self-booked. Notes: First visit only note.' },
        properties: { 'prop-1': PROPERTY_A },
      }), { ok: true, eligible: true, service: { id: 'svc-seed', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-01' } });
      expect(seededOut.customerRequest).toBeUndefined();

      // 2) AI-assistant booking (source: null) -> omitted
      const aiBookingOut = await handoffContextField(buildMockKnex({
        currentVisit: { id: 'svc-ai', customer_id: 'cust-1', property_id: 'prop-1', self_booking_id: 'sb-ai', notes: 'Self-booked. Notes: AI wrote this summary.' },
        selfBookedAppointments: { 'sb-ai': { id: 'sb-ai', customer_id: 'cust-1', source: null, customer_notes: 'AI wrote this summary.' } },
        properties: { 'prop-1': PROPERTY_A },
      }), { ok: true, eligible: true, service: { id: 'svc-ai', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-01' } });
      expect(aiBookingOut.customerRequest).toBeUndefined();

      // 3) Cross-customer self_booking_id -> omitted
      const wrongCustOut = await handoffContextField(buildMockKnex({
        currentVisit: { id: 'svc-wrong', customer_id: 'cust-1', property_id: 'prop-1', self_booking_id: 'sb-other', notes: 'Self-booked. Notes: Other customer note.' },
        selfBookedAppointments: { 'sb-other': { id: 'sb-other', customer_id: 'cust-2', source: 'direct', customer_notes: 'Other customer note.' } },
        properties: { 'prop-1': PROPERTY_A },
      }), { ok: true, eligible: true, service: { id: 'svc-wrong', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-01' } });
      expect(wrongCustOut.customerRequest).toBeUndefined();

      // 4) Verified public-form booking -> prefers original customer_notes and renders quoted
      const publicBookingOut = await handoffContextField(buildMockKnex({
        currentVisit: { id: 'svc-pub', customer_id: 'cust-1', property_id: 'prop-1', self_booking_id: 'sb-pub', notes: 'Self-booked. Notes: Fallback text' },
        selfBookedAppointments: { 'sb-pub': { id: 'sb-pub', customer_id: 'cust-1', source: 'direct', customer_notes: 'Please check ants near the back lanai.' } },
        properties: { 'prop-1': PROPERTY_A },
      }), { ok: true, eligible: true, service: { id: 'svc-pub', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-01' } });
      expect(publicBookingOut.customerRequest).toEqual({ text: 'Please check ants near the back lanai.', pests: [], quoted: true });
    } finally {
      if (prev === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
      else process.env.GATE_FAST_COMPLETE_PHASE1 = prev;
    }
  });

  test('handoffContextField gates SMS through GATE_TECH_VISIT_TEXTS + visitTexts, screens calls/emails via tech privacy rules, and fails closed if stored codes cannot be read', async () => {
    const prevPhase1 = process.env.GATE_FAST_COMPLETE_PHASE1;
    const prevCallGate = process.env.GATE_TECH_REPORT_CALL_COMMS;
    const prevWriterRules = process.env.GATE_REPORT_WRITER_RULES;
    const prevVisitTexts = process.env.GATE_TECH_VISIT_TEXTS;
    const commsCtx = require('../services/completion-comms-context');
    const techVisitTexts = require('../services/tech-visit-texts');
    const visitTextsSpy = jest.spyOn(techVisitTexts, 'visitTexts').mockResolvedValue({
      texts: [
        { id: 't-1', direction: 'inbound', at: '2026-12-17T15:00:00.000Z', body: 'Seeing ants by the kitchen pantry.' },
        { id: 't-out', direction: 'outbound', at: '2026-12-17T16:00:00.000Z', body: 'We will check the kitchen pantry.' },
      ],
      hidden: 0,
    });
    const spy = jest.spyOn(commsCtx, 'buildCustomerWordsContext').mockResolvedValue({
      text: [
        'Customer text 2026-12-17: Raw SMS from buildCustomerWordsContext must never bypass visitTexts.',
        'Call 2026-12-16 (the customer called; customer-reported service issue only, not verified): Customer reported ghost ants near sink.',
        'Customer email 2026-12-15: Please spray the lanai screen.',
        'Customer email 2026-12-15: Gate code 9876 for the side yard.',
        'Customer email 2026-12-15: Can you check my invoice of $120?',
        'Customer email 2026-12-15: See https://pay.example.com/123 for details.',
        'Customer email 2026-12-15: Use bluebird at the side latch.',
        'Customer email 2026-12-10: Fourth safe item should be capped.',
      ].join('\n'),
      promptHint: 'internal hint',
    });
    try {
      process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
      process.env.GATE_TECH_REPORT_CALL_COMMS = 'true';
      process.env.GATE_REPORT_WRITER_RULES = 'true';
      process.env.GATE_TECH_VISIT_TEXTS = 'true';
      const knex = buildMockKnex({
        currentVisit: { id: 'svc-comms', property_id: 'prop-1' },
        properties: { 'prop-1': PROPERTY_A },
        propertyPreferences: [{ garage_code: 'bluebird' }],
      });
      // Non-pest callers (default includeRecentComms=false) skip customer comms queries entirely
      const skippedOut = await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Lawn Treatment', scheduledDate: '2026-12-18' },
      }, 'lawn');
      expect(skippedOut.recentCustomerComms).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();

      const out = await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-18' },
      }, null, { includeRecentComms: true });
      expect(visitTextsSpy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        customerId: 'cust-1',
        scheduledServiceId: 'svc-comms',
        excludeCalls: false,
        structuredCallsOnly: true,
      }));
      expect(out.recentCustomerComms).toEqual([
        'Customer text 2026-12-17: Seeing ants by the kitchen pantry.',
        'Call 2026-12-16: Customer reported ghost ants near sink.',
        'Customer email 2026-12-15: Please spray the lanai screen.',
      ]);
      // The same screened entries, structured for the complete sheets: no code, price or link reaches them either.
      expect(out.customerMessages).toEqual({
        reported: [
          { pest: 'Ants', place: 'Kitchen pantry', source: 'Text', day: '2026-12-17' },
          { pest: 'Ghost ants near sink', place: '', source: 'Call', day: '2026-12-16' },
        ],
        messages: [
          { source: 'Text', day: '2026-12-17', text: 'Seeing ants by the kitchen pantry.' },
          { source: 'Email', day: '2026-12-15', text: 'Please spray the lanai screen.' },
          { source: 'Email', day: '2026-12-10', text: 'Fourth safe item should be capped.' },
        ],
      });

      // A service of any type since then hides every older message (owner 2026-12-23).
      const lastDaySpy = jest.spyOn(techVisitTexts, 'lastServiceDay').mockResolvedValue('2026-12-16');
      try {
        const sinceOut = await handoffContextField(knex, {
          ok: true,
          eligible: true,
          service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-18' },
        }, null, { includeRecentComms: true });
        expect(sinceOut.recentCustomerComms).toEqual([
          'Customer text 2026-12-17: Seeing ants by the kitchen pantry.',
          'Call 2026-12-16: Customer reported ghost ants near sink.',
        ]);
        expect(sinceOut.customerMessages.messages.map((m) => m.day)).toEqual(['2026-12-17']);
      } finally {
        lastDaySpy.mockRestore();
      }

      // When GATE_TECH_VISIT_TEXTS is off, SMS is withheld completely (never falls back to buildCustomerWordsContext SMS)
      visitTextsSpy.mockClear();
      process.env.GATE_TECH_VISIT_TEXTS = 'false';
      const smsOffOut = await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-18' },
      }, null, { includeRecentComms: true });
      expect(visitTextsSpy).not.toHaveBeenCalled();
      expect(smsOffOut.recentCustomerComms).toEqual([
        'Call 2026-12-16: Customer reported ghost ants near sink.',
        'Customer email 2026-12-15: Please spray the lanai screen.',
        'Customer email 2026-12-10: Fourth safe item should be capped.',
      ]);
      process.env.GATE_TECH_VISIT_TEXTS = 'true';

      // Fails closed when stored access codes cannot be read (never calls buildCustomerWordsContext or visitTexts)
      spy.mockClear();
      visitTextsSpy.mockClear();
      const codesBrokenKnex = buildMockKnex({
        currentVisit: { id: 'svc-comms', property_id: 'prop-1' },
        properties: { 'prop-1': PROPERTY_A },
        throwsOn: 'property_preferences',
      });
      const closedOut = await handoffContextField(codesBrokenKnex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-18' },
      }, null, { includeRecentComms: true });
      expect(closedOut.recentCustomerComms).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
      expect(visitTextsSpy).not.toHaveBeenCalled();

      // When GATE_REPORT_WRITER_RULES is false, excludes calls even when GATE_TECH_REPORT_CALL_COMMS is true
      process.env.GATE_REPORT_WRITER_RULES = 'false';
      await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-18' },
      }, null, { includeRecentComms: true });
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ excludeCalls: true, structuredCallsOnly: true }));

      // When GATE_TECH_REPORT_CALL_COMMS is false, excludes calls
      process.env.GATE_REPORT_WRITER_RULES = 'true';
      process.env.GATE_TECH_REPORT_CALL_COMMS = 'false';
      await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-18' },
      }, null, { includeRecentComms: true });
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ excludeCalls: true, structuredCallsOnly: true }));

      // Fails soft when comms lookup throws
      spy.mockRejectedValueOnce(new Error('comms down'));
      const softOut = await handoffContextField(knex, {
        ok: true,
        eligible: true,
        service: { id: 'svc-comms', customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-18' },
      }, null, { includeRecentComms: true });
      expect(softOut.recentCustomerComms).toBeUndefined();
    } finally {
      spy.mockRestore();
      visitTextsSpy.mockRestore();
      if (prevPhase1 === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
      else process.env.GATE_FAST_COMPLETE_PHASE1 = prevPhase1;
      if (prevCallGate === undefined) delete process.env.GATE_TECH_REPORT_CALL_COMMS;
      else process.env.GATE_TECH_REPORT_CALL_COMMS = prevCallGate;
      if (prevWriterRules === undefined) delete process.env.GATE_REPORT_WRITER_RULES;
      else process.env.GATE_REPORT_WRITER_RULES = prevWriterRules;
      if (prevVisitTexts === undefined) delete process.env.GATE_TECH_VISIT_TEXTS;
      else process.env.GATE_TECH_VISIT_TEXTS = prevVisitTexts;
    }
  });
});
