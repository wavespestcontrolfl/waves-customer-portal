'use strict';

const protocols = require('../config/protocols.json');
const { matchServiceProtocol } = require('../services/protocol-matcher');
const {
  EXPLICIT_KEY_APPLICATION_LOG,
  normalizeRequirements,
  isNoPesticideCloseoutEligible,
  hasRodentBaitRefillEvidence,
  resolveCloseoutRequirementsForJobs,
} = require('../services/service-closeout-requirements');
const { PROJECT_TYPES } = require('../services/project-types');
const {
  rodentTrapCountOutWarning,
  buildTodaysResult,
  customerLabelForField,
  validateTypedFindings,
} = require('../services/service-report/activity-indicators');
const { reportReconciliationIssues } = require('../services/service-report/report-reconciliation');
const { FORMERLY_PUBLIC_KEYS } = require('../services/public-services-menu');
const migration = require('../models/migrations/20261203230000_audit_closeout_truth_and_wildlife');

describe('PR 1 audit closeout truth, trap count-out & explicit routing', () => {
  describe('explicit per-key closeout requirements table', () => {
    const CASES = [
      // EPA rodenticide stations MUST log pesticide applications + allow noPesticideApplied on monitoring-only stops
      { key: 'rodent_bait_quarterly', cat: 'rodent', name: 'Quarterly Rodent Bait Station Service', appLog: true, notice: true, photos: 2, noPest: true },
      { key: 'rodent_bait_setup', cat: 'rodent', name: 'Rodent Bait Station Setup Fee Service', appLog: true, notice: true, photos: 2, noPest: true },
      // Rodent non-chemical & billing keys MUST NOT require pesticide logs
      { key: 'rodent_general_one_time', cat: 'rodent', name: 'Rodent Pest Control Service', appLog: false, notice: false, photos: 2, noPest: false },
      { key: 'rodent_guarantee', cat: 'rodent', name: 'Rodent Guarantee Service', appLog: false, notice: false, photos: 2, noPest: false },
      { key: 'rodent_trapping', cat: 'rodent', name: 'Rodent Trapping Service', appLog: false, notice: false, photos: 2, noPest: false },
      { key: 'rodent_exclusion_only', cat: 'rodent', name: 'Rodent Exclusion Service', appLog: false, notice: false, photos: 2, noPest: false },
      // Mechanical zero-chemical lawn services MUST NOT require pesticide logs
      { key: 'dethatching', cat: 'lawn_care', name: 'Lawn Dethatching Service', appLog: false, notice: false, photos: 0, noPest: false },
      { key: 'plugging', cat: 'lawn_care', name: 'Lawn Plugging Service', appLog: false, notice: false, photos: 0, noPest: false },
      { key: 'top_dressing', cat: 'lawn_care', name: 'Lawn Top Dressing Service', appLog: false, notice: false, photos: 0, noPest: false },
      // Tick control applies EPA pesticides when unparked
      { key: 'tick_control', cat: 'specialty', name: 'Tick Control Service', appLog: true, notice: true, photos: 0, noPest: false },
      // Wildlife refer-out applies zero pesticides
      { key: 'wildlife_trapping', cat: 'specialty', name: 'Wildlife Trapping Service', appLog: false, notice: false, photos: 0, noPest: false },
    ];

    test.each(CASES)('$key resolves expected application log ($appLog) & notice ($notice)', ({
      key, cat, name, appLog, notice, photos, noPest,
    }) => {
      const req = normalizeRequirements({
        id: `svc-${key}`,
        service_key: key,
        category: cat,
        name,
        closeout_requirements_source: 'inferred_v1',
      });
      expect(req.requiresApplicationLog).toBe(appLog);
      expect(req.requiresCustomerNotice).toBe(notice);
      expect(req.requiredPhotoCount).toBe(photos);
      expect(isNoPesticideCloseoutEligible({ serviceKey: key, serviceType: name })).toBe(noPest);
    });

    test('EXPLICIT_KEY_APPLICATION_LOG covers every audited override key', () => {
      expect(Object.keys(EXPLICIT_KEY_APPLICATION_LOG).sort()).toEqual([
        'dethatching',
        'plugging',
        'rodent_bait_quarterly',
        'rodent_bait_setup',
        'rodent_general_one_time',
        'rodent_guarantee',
        'tick_control',
        'top_dressing',
        'wildlife_trapping',
      ]);
      expect(isNoPesticideCloseoutEligible({ serviceType: 'Rodent Bait Station Check' })).toBe(true);
      expect(hasRodentBaitRefillEvidence({ station_actions: 'Cleaned, Refilled' })).toBe(true);
      expect(hasRodentBaitRefillEvidence({ bait_replaced: 'Yes' })).toBe(true);
      expect(hasRodentBaitRefillEvidence({ station_actions: 'Cleaned, Secured', bait_replaced: 'No' })).toBe(false);
    });

    test('resolveCloseoutRequirementsForJobs preserves service_key_snapshot when catalog lookup misses', async () => {
      const emptyKnex = () => {
        const b = {
          select() { return b; },
          where() { return b; },
          whereIn() { return b; },
          orWhereIn() { return b; },
          catch() { return Promise.resolve([]); },
          then(res) { return Promise.resolve([]).then(res); },
        };
        return b;
      };
      emptyKnex.schema = { hasTable: async () => false };
      const map = await resolveCloseoutRequirementsForJobs(
        [{ id: 'job-1', service_id: null, service_type: 'Tick Control Service', service_key_snapshot: 'tick_control' }],
        { knex: emptyKnex, strict: true },
      );
      expect(map.get('job-1').requiresApplicationLog).toBe(true);
    });
  });

  describe('explicit serviceKeys protocol routing (independent of display name)', () => {
    const ROUTING_CASES = [
      ['rodent_trapping', 'Custom Label', 'rodent', 2, 'rodent_trapping_baiting'],
      ['rodent_general_one_time', 'Custom Label', 'rodent', 1, 'rodent_inspection'],
      ['bed_bug_treatment', 'Custom Label', 'bed_bug', 2, 'bed_bug_treatment'],
      ['german_roach', 'Custom Label', 'cockroach', 1, 'german_roach_cleanout'],
      ['tick_control', 'Custom Label', 'pest', 4, 'tick_service'],
      ['bora_care', 'Custom Label', 'termite', 5, 'wood_treatment'],
      ['foam_drill', 'Custom Label', 'termite', 4, 'foam_drill'],
      ['foam_recurring', 'Custom Label', 'termite', 4, 'foam_drill'],
      ['palm_injection', 'Custom Label', 'palm_injection', 2, 'palm_injection_application'],
      ['palm_injection_semiannual', 'Custom Label', 'palm_injection', 2, 'palm_injection_application'],
      ['fire_ant', 'Custom Label', 'pest', 5, 'fire_ant_service'],
      ['wildlife_trapping', 'Custom Label', 'field_nonchemical', 3, 'wildlife_trapping'],
    ];

    test.each(ROUTING_CASES)('%s routes by key even with generic name "%s" -> %s v%i (%s)', (
      serviceKey, serviceType, programKey, visit, reason,
    ) => {
      const m = matchServiceProtocol(protocols, serviceType, { serviceKey });
      expect(m.programKey).toBe(programKey);
      expect(m.matchedVisit?.visit).toBe(visit);
      expect(m.reason).toBe(reason);
      expect(m.matched).toBe(true);
    });

    test('explicit stage names still outrank serviceKeys on follow-ups and palm stages', () => {
      expect(matchServiceProtocol(protocols, 'Rodent Trapping Follow-Up', { serviceKey: 'rodent_trapping' }))
        .toMatchObject({ programKey: 'rodent', reason: 'rodent_followup', matchedVisit: expect.objectContaining({ visit: 4 }) });
      expect(matchServiceProtocol(protocols, 'Bed Bug Follow-Up', { serviceKey: 'bed_bug_treatment' }))
        .toMatchObject({ programKey: 'bed_bug', reason: 'bed_bug_followup', matchedVisit: expect.objectContaining({ visit: 3 }) });
      expect(matchServiceProtocol(protocols, 'Bed Bug Heavy Inspection', { serviceKey: 'bed_bug_treatment' }))
        .toMatchObject({ programKey: 'bed_bug', reason: 'bed_bug_inspection', matchedVisit: expect.objectContaining({ visit: 1 }) });
      expect(matchServiceProtocol(protocols, 'Bed Bug Inspection Follow-Up', { serviceKey: 'bed_bug_treatment' }))
        .toMatchObject({ programKey: 'bed_bug', reason: 'bed_bug_followup', matchedVisit: expect.objectContaining({ visit: 3 }) });
      expect(matchServiceProtocol(protocols, 'Palm Injection Assessment', { serviceKey: 'palm_injection' }))
        .toMatchObject({ programKey: 'palm_injection', reason: 'palm_diagnosis', matchedVisit: expect.objectContaining({ visit: 1 }) });
      expect(matchServiceProtocol(protocols, 'Lethal Bronzing Prevention', { serviceKey: 'palm_injection' }))
        .toMatchObject({ programKey: 'palm_injection', reason: 'palm_lethal_bronzing', matchedVisit: expect.objectContaining({ visit: 4 }) });
      expect(matchServiceProtocol(protocols, 'Palm Injection Follow-Up', { serviceKey: 'palm_injection' }))
        .toMatchObject({ programKey: 'palm_injection', reason: 'palm_followup', matchedVisit: expect.objectContaining({ visit: 3 }) });
      // Generic "Rodent Follow-Up" wording must NOT override explicit bait-station or exclusion-only keys
      expect(matchServiceProtocol(protocols, 'Rodent Follow-Up', { serviceKey: 'rodent_bait_quarterly' }))
        .toMatchObject({ programKey: 'rodent', reason: 'rodent_bait_station', matchedVisit: expect.objectContaining({ visit: 5 }) });
      expect(matchServiceProtocol(protocols, 'Rodent Follow-Up', { serviceKey: 'rodent_exclusion_only' }))
        .toMatchObject({ programKey: 'rodent', reason: 'rodent_exclusion', matchedVisit: expect.objectContaining({ visit: 3 }) });
      expect(matchServiceProtocol(protocols, 'Rodent Follow-Up'))
        .toMatchObject({ programKey: 'rodent', reason: 'rodent_followup', matchedVisit: expect.objectContaining({ visit: 4 }) });
    });
  });

  describe('rodent trap count-out accountability (trapping + exclusion)', () => {
    test('both rodent_trapping and rodent_exclusion carry traps_removed and final-check option', () => {
      for (const type of ['rodent_trapping', 'rodent_exclusion']) {
        const fields = PROJECT_TYPES[type].findingsFields;
        const removedField = fields.find((f) => f.key === 'traps_removed');
        expect(removedField).toMatchObject({ key: 'traps_removed', type: 'count' });
      }
      const trapActions = PROJECT_TYPES.rodent_trapping.findingsFields.find((f) => f.key === 'trap_actions');
      expect(trapActions.options).toContain('All traps removed (final check)');
      const exclWork = PROJECT_TYPES.rodent_exclusion.findingsFields.find((f) => f.key === 'exclusion_work_completed');
      expect(exclWork.options).toContain('All traps removed (final check)');
      expect(customerLabelForField('traps_removed')).toBe('Traps removed');
    });

    test('rodentTrapCountOutWarning warns non-blockingly on mismatch and returns null when clean', () => {
      expect(rodentTrapCountOutWarning({ traps_checked: 8, traps_removed: 6 })).toMatch(/Removed 6 of 8 traps/);
      expect(rodentTrapCountOutWarning({ traps_removed: 5 }, { priorTrapsSet: 8 })).toMatch(/Removed 5 of 8 traps/);
      expect(rodentTrapCountOutWarning({ traps_checked: 8, traps_removed: 8 })).toBeNull();
      expect(rodentTrapCountOutWarning({ traps_checked: 8, trap_actions: 'All traps removed (final check)' }))
        .toMatch(/without recording traps_removed/i);
      expect(rodentTrapCountOutWarning({ traps_checked: 8, traps_removed: 8, trap_actions: 'All traps removed (final check)' }))
        .toBeNull();
    });

    test('buildTodaysResult narrates numeric traps_removed on trapping final check', () => {
      const res = buildTodaysResult({
        projectType: 'rodent_trapping',
        reportTypeLabel: 'Rodent Trapping',
        values: {
          species: 'Roof rat',
          traps_checked: 8,
          captures: 0,
          traps_removed: 8,
          trap_actions: 'All traps removed (final check)',
        },
      });
      expect(res.body).toContain('removed 8 traps');
    });

    test('rodent_exclusion trap-removal-only visit does not falsely claim exclusion repairs and narrates traps_removed', () => {
      const res = buildTodaysResult({
        projectType: 'rodent_exclusion',
        reportTypeLabel: 'Rodent Exclusion',
        values: {
          exclusion_work_completed: 'All traps removed (final check)',
          traps_removed: 8,
        },
      });
      expect(res.headline).toContain('Final trap check and removal');
      expect(res.headline).not.toMatch(/repairs were completed/i);
      expect(res.body).toContain('Removed 8 traps on final check.');
    });

    test('rodent_exclusion trap-removal-only and combined inspection+removal skip repair fields and never claim repairs', () => {
      const trapOnlyCheck = validateTypedFindings({
        type: 'rodent_exclusion',
        enforceRequired: true,
        values: {
          exclusion_work_completed: 'All traps removed (final check)',
          traps_removed: 8,
          remaining_concerns: 'No remaining concerns observed',
        },
      });
      expect(trapOnlyCheck.ok).toBe(true);
      expect(trapOnlyCheck.missing).toEqual([]);

      const combined = buildTodaysResult({
        projectType: 'rodent_exclusion',
        reportTypeLabel: 'Rodent Exclusion',
        values: {
          exclusion_work_completed: 'Inspection only, All traps removed (final check)',
          entry_points_addressed: 'Roof return gap',
          traps_removed: 6,
        },
      });
      expect(combined.headline).not.toMatch(/repairs were completed/i);
      expect(combined.body).toContain('Possible entry points noted');
      expect(combined.body).toContain('Removed 6 traps on final check.');
    });

    test('traps_removed of 0 with All traps removed chip is rejected and never publishes removed all traps', () => {
      const trappingCheck = validateTypedFindings({
        type: 'rodent_trapping',
        values: {
          species: 'Roof rat',
          trap_visit_type: 'Follow-up check',
          trap_actions: 'All traps removed (final check)',
          traps_removed: 0,
        },
      });
      expect(trappingCheck.ok).toBe(false);
      expect(trappingCheck.errors.join(' ')).toMatch(/cannot be 0/i);

      const exclCheck = validateTypedFindings({
        type: 'rodent_exclusion',
        values: {
          exclusion_work_completed: 'All traps removed (final check)',
          traps_removed: 0,
        },
      });
      expect(exclCheck.ok).toBe(false);
      expect(exclCheck.errors.join(' ')).toMatch(/cannot be 0/i);

      const res = buildTodaysResult({
        projectType: 'rodent_trapping',
        reportTypeLabel: 'Rodent Trapping',
        values: {
          species: 'Roof rat',
          trap_visit_type: 'Follow-up check',
          traps_checked: 8,
          trap_actions: 'All traps removed (final check)',
          traps_removed: 0,
        },
      });
      expect(res.body).not.toMatch(/removed all traps/i);

      // Reviewed AI copy claiming 8 removed traps when traps_removed was updated to 6 must fall back to deterministic copy
      const staleRemoval = buildTodaysResult({
        projectType: 'rodent_exclusion',
        reportTypeLabel: 'Rodent Exclusion',
        values: {
          exclusion_work_completed: 'All traps removed (final check)',
          traps_removed: 6,
        },
        technicianReportBody: 'Removed 8 traps on final check.',
      });
      expect(staleRemoval.body).toContain('Removed 6 traps on final check.');
      expect(staleRemoval.body).not.toContain('Removed 8 traps');

      // Pre-submit reconciliation surfaces trap_removed_count_mismatch on both trapping and exclusion
      const trappingIssues = reportReconciliationIssues({
        technicianNotes: 'WHAT WE DID\nChecked 8 traps and removed 8 traps on final check.\nWHAT WE FOUND\nNo new captures.',
        primaryFindingsType: 'rodent_trapping',
        structuredFindings: { values: { traps_checked: 8, traps_removed: 6 } },
      });
      expect(trappingIssues).toEqual([
        expect.objectContaining({
          kind: 'trap_removed_count_mismatch',
          message: expect.stringMatching(/8 traps removed.*6/),
        }),
      ]);
      const exclIssues = reportReconciliationIssues({
        technicianNotes: 'WHAT WE DID\nRemoved 8 traps on final check.\nWHAT WE FOUND\nNo remaining concerns.',
        primaryFindingsType: 'rodent_exclusion',
        structuredFindings: { values: { traps_removed: 6 } },
      });
      expect(exclIssues).toEqual([
        expect.objectContaining({
          kind: 'trap_removed_count_mismatch',
          message: expect.stringMatching(/8 traps removed.*6/),
        }),
      ]);

      // Capture phrasing ("removed 2 rats from traps") must NOT trigger trap_removed_count_mismatch
      const captureOnlyIssues = reportReconciliationIssues({
        technicianNotes: 'WHAT WE DID\nWe checked 8 traps and removed 2 rats from traps.\nWHAT WE FOUND\nTwo captures removed.',
        primaryFindingsType: 'rodent_trapping',
        structuredFindings: { values: { traps_checked: 8, captures: 2, traps_removed: 0 } },
      });
      expect(captureOnlyIssues).toEqual([]);
    });

    test('validateTypedFindings rejects positive traps_removed on Initial setup', () => {
      const res = validateTypedFindings({
        type: 'rodent_trapping',
        values: {
          species: 'Roof rat',
          trap_visit_type: 'Initial setup',
          traps_checked: 8,
          traps_removed: 2,
        },
      });
      expect(res.ok).toBe(false);
      expect(res.errors.join(' ')).toMatch(/cannot record traps removed/i);
    });
  });

  describe('wildlife_trapping refer-out schema & public quote retirement', () => {
    test('wildlife_trapping schema removes live trapping fields and sets requiresFollowup false', () => {
      const schema = PROJECT_TYPES.wildlife_trapping;
      expect(schema.requiresFollowup).toBe(false);
      const keys = schema.findingsFields.map((f) => f.key);
      expect(keys).not.toContain('traps_checked');
      expect(keys).not.toContain('captures');
      expect(keys).not.toContain('trap_actions');
      expect(keys).toEqual(expect.arrayContaining(['target_animal', 'evidence_observed', 'entry_points', 'customer_recommendations']));
      const recs = schema.findingsFields.find((f) => f.key === 'customer_recommendations');
      expect(recs.options).toContain('FWC nuisance wildlife trapper referral provided');
      expect(FORMERLY_PUBLIC_KEYS.has('wildlife_trapping')).toBe(true);
    });
  });

  describe('migration 20261203230000_audit_closeout_truth_and_wildlife', () => {
    function makeFakeKnex(servicesRows) {
      const state = {
        services: servicesRows.map((r) => ({ ...r })),
        system_settings: [],
        audit_log: [],
      };
      const makeBuilder = (table) => {
        let filters = [];
        const builder = {
          where(arg) {
            if (typeof arg === 'object') filters.push((row) => Object.entries(arg).every(([k, v]) => row[k] === v));
            return builder;
          },
          whereIn(col, vals) {
            filters.push((row) => vals.includes(row[col]));
            return builder;
          },
          forUpdate() { return builder; },
          async select() { return state[table].filter((r) => filters.every((fn) => fn(r))).map((r) => ({ ...r })); },
          async first() { return (await builder.select())[0] || null; },
          async columnInfo() {
            const sample = state[table][0] || {};
            return Object.fromEntries(Object.keys(sample).map((k) => [k, {}]));
          },
          async update(patch) {
            let count = 0;
            for (const row of state[table]) {
              if (filters.every((fn) => fn(row))) {
                Object.assign(row, patch);
                count += 1;
              }
            }
            return count;
          },
          insert(row) {
            state[table].push({ ...row });
            const p = Promise.resolve([row]);
            p.returning = async () => [{ id: row.id || 'audit-1' }];
            return p;
          },
          async del() {
            const before = state[table].length;
            state[table] = state[table].filter((r) => !filters.every((fn) => fn(r)));
            return before - state[table].length;
          },
        };
        return builder;
      };
      const knex = (table) => makeBuilder(table);
      knex.schema = {
        hasTable: async (t) => ['services', 'system_settings', 'audit_log'].includes(t),
      };
      knex.fn = { now: () => '2026-12-03T23:00:00.000Z' };
      knex.transaction = async (fn) => fn(knex);
      knex.__state = state;
      return knex;
    }

    test('AUDIT_ACTION fits audit_log.action varchar(96)', () => {
      expect(migration._internals.AUDIT_ACTION.length).toBeLessThanOrEqual(96);
    });

    test('up() updates closeout flags + disables wildlife_trapping, is idempotent, and down() restores', async () => {
      const knex = makeFakeKnex([
        {
          id: '11111111-1111-4111-8111-111111111111',
          service_key: 'rodent_bait_quarterly',
          category: 'rodent',
          name: 'Quarterly Rodent Bait Station Service',
          requires_service_report: true,
          requires_application_log: false,
          required_photo_count: 0,
          requires_customer_signature: false,
          requires_customer_notice: false,
          closeout_requirements_source: 'inferred_v1',
          public_quote_selectable: true,
          booking_enabled: true,
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          service_key: 'dethatching',
          category: 'lawn_care',
          name: 'Lawn Dethatching Service',
          requires_service_report: true,
          requires_application_log: true,
          required_photo_count: 0,
          requires_customer_signature: false,
          requires_customer_notice: true,
          closeout_requirements_source: 'inferred_v1',
          public_quote_selectable: true,
          booking_enabled: false,
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          service_key: 'wildlife_trapping',
          category: 'specialty',
          name: 'Wildlife Trapping Service',
          requires_service_report: true,
          requires_application_log: false,
          required_photo_count: 0,
          requires_customer_signature: false,
          requires_customer_notice: false,
          closeout_requirements_source: 'inferred_v1',
          public_quote_selectable: true,
          booking_enabled: false,
        },
      ]);

      await migration.up(knex);
      const bait = knex.__state.services.find((r) => r.service_key === 'rodent_bait_quarterly');
      const dethatch = knex.__state.services.find((r) => r.service_key === 'dethatching');
      const wild = knex.__state.services.find((r) => r.service_key === 'wildlife_trapping');

      expect(bait.requires_application_log).toBe(true);
      expect(bait.requires_customer_notice).toBe(true);
      expect(bait.required_photo_count).toBe(2);
      expect(bait.closeout_requirements_source).toBe('audit_closeout_truth_v1');

      expect(dethatch.requires_application_log).toBe(false);
      expect(dethatch.requires_customer_notice).toBe(false);
      expect(dethatch.closeout_requirements_source).toBe('audit_closeout_truth_v1');

      expect(wild.public_quote_selectable).toBe(false);
      expect(wild.booking_enabled).toBe(false);

      // Idempotent rerun produces zero extra audit events
      const auditCountAfterFirst = knex.__state.audit_log.length;
      await migration.up(knex);
      expect(knex.__state.audit_log.length).toBe(auditCountAfterFirst);

      // down() cleanly restores original values
      await migration.down(knex);
      expect(bait.requires_application_log).toBe(false);
      expect(dethatch.requires_application_log).toBe(true);
      expect(wild.public_quote_selectable).toBe(true);
      expect(knex.__state.system_settings).toHaveLength(0);
    });
  });
});
