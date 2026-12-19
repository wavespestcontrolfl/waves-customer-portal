// server/tests/staged-auto-report.test.js
// PR 2A (GATE_FAST_COMPLETE_ONE_TAP_SEND): deferred commit-time report generation,
// Matt 30-day preview guard enforcement, Undo zero-token/zero-commit invariant,
// <8-word factual fallback, and schedule activeStagedHold hydration.

const {
  prepareStagedAutoReport,
  countNoteWords,
  isAutoReportModeAllowed,
} = require('../services/staged-auto-report');
const {
  stageServiceCompletion,
  cancelStagedCompletion,
  flushStagedCompletion,
  undoSendContextField,
  loadActiveStagedHoldsByServiceId,
} = require('../services/staged-service-completion');
const { resolveCommitBody } = require('../services/staged-hold-helpers');

function makeStagedKnex({ service, technician, existingRows = [], profileRow = null, serviceCatalogRow = null } = {}) {
  const rows = existingRows.map((r) => ({ ...r }));
  let seq = 1;
  const knex = (table) => {
    const state = { whereObj: {}, whereInMap: {}, orderByArgs: null };
    const q = {
      where(arg1, arg2) {
        if (typeof arg1 === 'function') arg1(q);
        else if (typeof arg1 === 'object') Object.assign(state.whereObj, arg1);
        else state.whereObj[arg1] = arg2;
        return q;
      },
      orWhere() { return q; },
      whereRaw() { return q; },
      whereIn(col, vals) {
        state.whereInMap[col] = vals;
        return q;
      },
      whereNull() { return q; },
      orderBy(...args) { state.orderByArgs = args; return q; },
      leftJoin() { return q; },
      select() {
        if (table === 'staged_service_completions') {
          return Promise.resolve(rows.filter((r) => matchRow(r, state)));
        }
        return Promise.resolve([]);
      },
      first() {
        if (table === 'scheduled_services' || table === 'scheduled_services as ss') {
          return Promise.resolve(service ? { ...service } : null);
        }
        if (table === 'technicians') {
          return Promise.resolve(technician ? { ...technician } : null);
        }
        if (table === 'services') {
          return Promise.resolve(serviceCatalogRow ? { ...serviceCatalogRow } : null);
        }
        if (table === 'service_completion_profiles') {
          return Promise.resolve(profileRow ? { ...profileRow } : null);
        }
        if (table === 'service_completion_attempts') return Promise.resolve(null);
        if (table === 'staged_service_completions') {
          return Promise.resolve(rows.find((r) => matchRow(r, state)) || null);
        }
        return Promise.resolve(null);
      },
      insert(rec) {
        const created = { id: `stg-${seq++}`, created_at: new Date(), ...rec };
        return {
          onConflict() {
            return {
              ignore() {
                return {
                  returning() {
                    const conflict = rows.some(
                      (r) => r.scheduled_service_id === created.scheduled_service_id
                        && (r.status === 'pending' || r.status === 'committing'),
                    );
                    if (conflict) return Promise.resolve([]);
                    rows.push(created);
                    return Promise.resolve([created]);
                  },
                };
              },
            };
          },
          returning() {
            rows.push(created);
            return Promise.resolve([created]);
          },
        };
      },
      update(patch) {
        return {
          returning() {
            const matched = rows.filter((r) => matchRow(r, state));
            matched.forEach((r) => Object.assign(r, patch));
            return Promise.resolve(matched.map((r) => ({ ...r })));
          },
        };
      },
    };
    return q;
  };
  knex.transaction = async (fn) => fn(knex);
  knex.schema = { hasTable: async () => true };
  knex._rows = rows;
  return knex;
}

function matchRow(row, state) {
  for (const [k, v] of Object.entries(state.whereObj)) {
    const col = k.includes('.') ? k.split('.')[1] : k;
    if (row[col] !== v) return false;
  }
  for (const [k, vals] of Object.entries(state.whereInMap)) {
    const col = k.includes('.') ? k.split('.')[1] : k;
    if (!vals.includes(row[col])) return false;
  }
  return true;
}

describe('PR 2A: GATE_FAST_COMPLETE_ONE_TAP_SEND server guards & deferred auto-report', () => {
  const prevUndo = process.env.GATE_FAST_COMPLETE_UNDO_SEND;
  const prevOneTap = process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND;
  const prevOwnNote = process.env.GATE_REPORT_OWN_NOTE;
  const prevWriterRules = process.env.GATE_REPORT_WRITER_RULES;
  const prevLaneVoice = process.env.GATE_LANE_VOICE_FILL;

  afterEach(() => {
    if (prevUndo === undefined) delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    else process.env.GATE_FAST_COMPLETE_UNDO_SEND = prevUndo;
    if (prevOneTap === undefined) delete process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND;
    else process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = prevOneTap;
    if (prevOwnNote === undefined) delete process.env.GATE_REPORT_OWN_NOTE;
    else process.env.GATE_REPORT_OWN_NOTE = prevOwnNote;
    if (prevWriterRules === undefined) delete process.env.GATE_REPORT_WRITER_RULES;
    else process.env.GATE_REPORT_WRITER_RULES = prevWriterRules;
    if (prevLaneVoice === undefined) delete process.env.GATE_LANE_VOICE_FILL;
    else process.env.GATE_LANE_VOICE_FILL = prevLaneVoice;
  });

  test('enforces Matt 30-day preview guard in both undoSendContextField and stageServiceCompletion', async () => {
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = 'true';
    const matt = { id: 'tech-matt', role: 'technician', hire_date: '2027-01-04', created_at: '2027-01-04T12:00:00Z' };
    const svc = { id: 'svc-1', status: 'on_site', technician_id: 'tech-matt', service_type: 'Quarterly Pest Control Service' };
    const knex = makeStagedKnex({ service: svc, technician: matt });

    // Day 11 (Jan 15, 2027): preview guard active -> no oneTapSend in context, 403 on autoGenerateReport stage.
    const day11 = new Date('2027-01-15T15:00:00Z');
    const ctxDay11 = await undoSendContextField(knex, { eligible: true, service: { id: 'svc-1', serviceType: svc.service_type } }, { technicianId: 'tech-matt', techRole: 'technician' }, 'pest', day11);
    expect(ctxDay11.undoSend.directAllowed).toBe(false);
    expect(ctxDay11.undoSend.oneTapSend).toBeUndefined();

    const blocked = await stageServiceCompletion({
      knex,
      scheduledServiceId: 'svc-1',
      actor: { techRole: 'technician', technicianId: 'tech-matt' },
      body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { rawNote: 'Sprayed exterior perimeter around home and swept webs.' } },
      now: day11,
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('preview_guard_required');
    expect(knex._rows).toHaveLength(0);

    // Day 30 (Feb 3, 2027): Matt auto-graduates -> oneTapSend true and staging succeeds.
    const day30 = new Date('2027-02-03T15:00:00Z');
    const ctxDay30 = await undoSendContextField(knex, { eligible: true, service: { id: 'svc-1', serviceType: svc.service_type } }, { technicianId: 'tech-matt', techRole: 'technician' }, 'pest', day30);
    expect(ctxDay30.undoSend.directAllowed).toBe(true);
    expect(ctxDay30.undoSend.oneTapSend).toBe(true);

    const allowed = await stageServiceCompletion({
      knex,
      scheduledServiceId: 'svc-1',
      actor: { techRole: 'technician', technicianId: 'tech-matt' },
      body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { rawNote: 'Sprayed exterior perimeter around home and swept webs.' } },
      now: day30,
    });
    expect(allowed.status).toBe(201);
    expect(knex._rows).toHaveLength(1);
  });

  test('refuses autoGenerateReport when GATE_FAST_COMPLETE_ONE_TAP_SEND is off or mode requires Screen 2', async () => {
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    delete process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND;
    const svc = { id: 'svc-2', status: 'on_site', technician_id: 'tech-admin', service_type: 'Quarterly Pest Control Service' };
    const knex = makeStagedKnex({ service: svc });

    const darkRes = await stageServiceCompletion({
      knex,
      scheduledServiceId: 'svc-2',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: { visitOutcome: 'completed', autoGenerateReport: true },
    });
    expect(darkRes.status).toBe(404);
    expect(darkRes.body.code).toBe('one_tap_send_disabled');

    process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = 'true';
    const typedRes = await stageServiceCompletion({
      knex,
      scheduledServiceId: 'svc-2',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { mode: 'typed', lane: null } },
    });
    expect(typedRes.status).toBe(400);
    expect(typedRes.body.code).toBe('one_tap_unsupported_mode');
    expect(isAutoReportModeAllowed('lane', 'mosquito')).toBe(true);
    expect(isAutoReportModeAllowed('lane', 'fire_ant')).toBe(true);
    expect(isAutoReportModeAllowed('lane', 'bed_bug_treatment')).toBe(false);
  });

  test('Undo within 60s cancels cleanly with ZERO AI calls and ZERO completion commits', async () => {
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = 'true';
    const svc = { id: 'svc-3', status: 'on_site', technician_id: 'tech-admin', service_type: 'Quarterly Pest Control Service' };
    const knex = makeStagedKnex({ service: svc });
    const commitFn = jest.fn();
    const prepareAutoReportFn = jest.fn();

    const staged = await stageServiceCompletion({
      knex,
      scheduledServiceId: 'svc-3',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { rawNote: 'Treated kitchen and exterior perimeter for ants around patio.' } },
      commitFn,
    });
    expect(staged.status).toBe(201);
    expect(prepareAutoReportFn).not.toHaveBeenCalled();
    expect(commitFn).not.toHaveBeenCalled();

    const cancelled = await cancelStagedCompletion({
      knex,
      scheduledServiceId: 'svc-3',
      stageId: staged.body.staged.id,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.cancelled).toBe(true);
    expect(prepareAutoReportFn).not.toHaveBeenCalled();
    expect(commitFn).not.toHaveBeenCalled();
  });

  test('flushStagedCompletion invokes prepareAutoReportFn right before commitFn and strips internal flags', async () => {
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = 'true';
    const svc = { id: 'svc-4', status: 'on_site', technician_id: 'tech-admin', service_type: 'Quarterly Pest Control Service' };
    const knex = makeStagedKnex({ service: svc });

    const staged = await stageServiceCompletion({
      knex,
      scheduledServiceId: 'svc-4',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p1', totalAmount: 1.6, amountUnit: 'fl_oz', applicationMethod: 'spot_treatment' }],
        autoGenerateReport: true,
        autoReportContext: { rawNote: 'Sprayed exterior perimeter around the foundation and swept webs off eaves.' },
      },
    });

    const prepareAutoReportFn = jest.fn(async ({ body }) => {
      const { autoGenerateReport: _a, autoReportContext: _c, ...rest } = body;
      return {
        ok: true,
        body: {
          ...rest,
          areasServiced: ['Exterior'],
          technicianNotes: 'WHAT WE FOUND\n\nWe inspected the exterior.\n\nWHAT WE DID AND WHY\n\nWe treated around the outside.',
          reportDraftBase: 'WHAT WE FOUND\n\nWe inspected the exterior.\n\nWHAT WE DID AND WHY\n\nWe treated around the outside.',
        },
      };
    });
    let payloadDuringCommit = null;
    const commitFn = jest.fn(async () => {
      payloadDuringCommit = JSON.parse(knex._rows[0].payload_json);
      return { status: 200, body: { success: true, serviceRecordId: 'rec-4' } };
    });

    const flushed = await flushStagedCompletion({
      knex,
      scheduledServiceId: 'svc-4',
      stageId: staged.body.staged.id,
      prepareAutoReportFn,
      commitFn,
    });

    expect(flushed.status).toBe(200);
    expect(prepareAutoReportFn).toHaveBeenCalledTimes(1);
    expect(commitFn).toHaveBeenCalledTimes(1);
    const passedBody = commitFn.mock.calls[0][0].body;
    expect(passedBody.autoGenerateReport).toBeUndefined();
    expect(passedBody.autoReportContext).toBeUndefined();
    expect(passedBody.areasServiced).toEqual(['Exterior']);
    expect(passedBody.technicianNotes).toContain('WHAT WE FOUND');
    // P0 #1: Prepared body is frozen in payload.preparedBody under the committing lease BEFORE commitFn runs,
    // while payload.body retains the technician's original raw note/products until settlement.
    expect(payloadDuringCommit.preparedBody.autoGenerateReport).toBeUndefined();
    expect(payloadDuringCommit.preparedBody.technicianNotes).toBe(passedBody.technicianNotes);
    expect(payloadDuringCommit.body.autoGenerateReport).toBe(true);
    expect(payloadDuringCommit.body.autoReportContext.rawNote).toContain('perimeter');
  });

  test('server derives one-tap eligibility from locked service row (blocks spoofed omitted mode on interior/lawn visits)', async () => {
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = 'true';

    // Bed bug service with client omitting mode/lane MUST still be rejected by server profile check.
    const bedBugSvc = { id: 'svc-bb', status: 'on_site', technician_id: 'tech-admin', service_type: 'Bed Bug Treatment' };
    const bbRes = await stageServiceCompletion({
      knex: makeStagedKnex({ service: bedBugSvc }),
      scheduledServiceId: 'svc-bb',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { rawNote: 'Treated bedroom.' } },
    });
    expect(bbRes.status).toBe(400);
    expect(bbRes.body.code).toBe('one_tap_unsupported_mode');

    // Typed Termite Bait Station profile with client omitting mode/lane MUST be rejected by server profile check.
    const termiteSvc = { id: 'svc-term', status: 'on_site', technician_id: 'tech-admin', service_type: 'Termite Monitoring', service_key_snapshot: 'termite_bait_monitoring' };
    const termRes = await stageServiceCompletion({
      knex: makeStagedKnex({
        service: termiteSvc,
        serviceCatalogRow: { id: 'cat-term', service_key: 'termite_bait_monitoring', name: 'Termite Monitoring' },
        profileRow: { service_key: 'termite_bait_monitoring', completion_mode: 'service_report', project_type: 'termite_bait_station', active: true },
      }),
      scheduledServiceId: 'svc-term',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { rawNote: 'Checked stations.' } },
    });
    expect(termRes.status).toBe(400);
    expect(termRes.body.code).toBe('one_tap_unsupported_mode');

    // Lawn visit with autoGenerateReport MUST also be rejected.
    const lawnSvc = { id: 'svc-lawn', status: 'on_site', technician_id: 'tech-admin', service_type: 'Lawn Fertilization Service' };
    const lawnRes = await stageServiceCompletion({
      knex: makeStagedKnex({ service: lawnSvc }),
      scheduledServiceId: 'svc-lawn',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { rawNote: 'Applied lawn fertilizer.' } },
    });
    expect(lawnRes.status).toBe(400);
    expect(lawnRes.body.code).toBe('one_tap_unsupported_mode');
  });

  test('prepareStagedAutoReport skips AI writer on empty or under-8-word notes, resolves method rate, keeps multi-area at visit level, and screens fallback', async () => {
    process.env.GATE_REPORT_OWN_NOTE = 'false';
    process.env.GATE_REPORT_WRITER_RULES = 'true';
    const svc = {
      id: 'svc-5',
      customer_id: 'cust-5',
      service_type: 'Quarterly Pest Control Service',
      scheduled_date: new Date('2026-12-08T00:00:00.000Z'),
      technician_id: 'tech-admin',
      first_name: 'Pat',
      last_name: 'Homeowner',
      technician_name: 'Adam',
    };
    const knex = makeStagedKnex({ service: svc });
    const generateReportFn = jest.fn();
    const readVoiceFactsFn = jest.fn(async () => ({
      status: 'read',
      areas: ['Exterior', 'Garage'],
      pests: ['Ants'],
      spray: 'perimeter',
      noSpray: false,
      sweptEaves: false,
    }));
    const buildDeterministicFn = jest.fn(() => 'WHAT WE DID\n\nRecorded completed work: Perimeter barrier completed.\n\nWHAT WE FOUND\n\nNo separate technician finding was supplied with the structured details used for this fallback.');
    const screenFallbackFn = jest.fn(async () => true);

    expect(countNoteWords('Sprayed outside perimeter')).toBe(3);
    const res = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-5',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p1', totalAmount: 1.6, amountUnit: 'fl_oz', applicationMethod: 'spot_treatment', rate: 0.2, rateUnit: 'fl_oz/gal' }],
        autoGenerateReport: true,
        autoReportContext: {
          rawNote: 'Sprayed outside perimeter',
          mode: null,
          houseMix: true,
          perimeterFeet: 180,
          productMeta: [{
            productId: 'p1',
            name: 'Taurus SC',
            followsVisitMethod: true,
            catalogMethod: 'spot_treatment',
            methodInput: null,
            spotRate: { rate: 0.2, rateUnit: 'fl_oz/gal' },
            perimeterRate: { rate: 0.4, rateUnit: 'fl_oz/gal' },
          }],
        },
      },
      readVoiceFactsFn,
      generateReportFn,
      buildDeterministicFn,
      screenFallbackFn,
    });

    expect(res.ok).toBe(true);
    expect(generateReportFn).not.toHaveBeenCalled();
    expect(buildDeterministicFn).toHaveBeenCalledTimes(1);
    expect(screenFallbackFn).toHaveBeenCalledTimes(1);
    expect(res.body.autoGenerateReport).toBeUndefined();
    expect(res.body.areasServiced).toEqual(['Exterior', 'Garage']);
    // Multi-area evidence stays at visit level, never copied onto individual products.
    expect(res.body.products[0].applicationArea).toBeUndefined();
    expect(res.body.products[0].applicationMethod).toBe('perimeter_spray');
    // Method-matched rate resolved from perimeterRate instead of keeping spotRate.
    expect(res.body.products[0].rate).toBe(0.4);
    expect(res.body.products[0].rateUnit).toBe('fl_oz/gal');
    expect(res.body.products[0].areaValue).toBe(180);
    expect(res.body.technicianNotes).toContain('WHAT WE DID');
    expect(res.body.reportDraftBase).toBe(res.body.technicianNotes);
  });

  test('prepareStagedAutoReport honors GATE_LANE_VOICE_FILL, preserves calendar day & customer full name, and preserves 503 safety refusals', async () => {
    process.env.GATE_REPORT_OWN_NOTE = 'false';
    process.env.GATE_LANE_VOICE_FILL = 'true';
    const svc = {
      id: 'svc-6',
      customer_id: 'cust-6',
      service_type: 'Monthly Mosquito Control Service',
      scheduled_date: new Date('2026-12-08T00:00:00.000Z'),
      technician_id: 'tech-admin',
      first_name: 'Pat',
      last_name: 'Homeowner',
      technician_name: 'Adam',
    };
    const knex = makeStagedKnex({ service: svc });
    const readLaneFactsFn = jest.fn(async () => ({
      status: 'read',
      areas: [{ area: 'Shrubs and shady foliage' }],
      findings: [{ value: 'Light mosquito activity' }],
    }));

    const aiReport = 'WHAT WE FOUND\n\nLight mosquito activity around shady shrubs.\n\nWHAT WE DID AND WHY\n\nWe misted the shady foliage around the yard.\n\nWHAT TO EXPECT\n\nActivity eases within a few days.\n\nWHAT\'S NEXT\n\nIf bites pick up, text or call us.';
    const okHandler = jest.fn((req, res) => {
      expect(req.body.customerName).toBe('Pat Homeowner');
      // UTC midnight date-only MUST stay 2026-12-08 (never shifted to 2026-12-07 in ET).
      expect(req.body.serviceDate).toBe('2026-12-08');
      expect(req.body.serviceNotes).toContain('shady shrubs');
      expect(req.body.includeCustomerComms).toBe(true);
      res.status(200).json({ report: aiReport });
    });

    const okRes = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-6',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p2', totalAmount: 2, amountUnit: 'fl_oz', applicationMethod: 'fog_ulv' }],
        autoGenerateReport: true,
        autoReportContext: {
          rawNote: 'Misted shady shrubs along the back fence and under the patio deck for mosquitoes.',
          mode: 'lane',
          lane: 'mosquito',
          productMeta: [{ productId: 'p2', name: 'Demand CS', followsVisitMethod: false }],
        },
      },
      readLaneFactsFn,
      generateReportFn: okHandler,
    });
    expect(okRes.ok).toBe(true);
    expect(readLaneFactsFn).toHaveBeenCalledTimes(1);
    expect(okHandler).toHaveBeenCalledTimes(1);
    expect(okRes.body.technicianNotes).toBe(aiReport);
    expect(okRes.body.structuredObservations).toEqual(['Light mosquito activity']);

    // When GATE_LANE_VOICE_FILL is off, paid lane-facts extractor MUST NOT be called.
    process.env.GATE_LANE_VOICE_FILL = 'false';
    const skippedLaneFn = jest.fn();
    const offRes = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-6',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p2', totalAmount: 2, amountUnit: 'fl_oz', applicationMethod: 'fog_ulv' }],
        autoGenerateReport: true,
        autoReportContext: {
          rawNote: 'Misted shady shrubs along the back fence and under the patio deck for mosquitoes.',
          mode: 'lane',
          lane: 'mosquito',
          productMeta: [{ productId: 'p2', name: 'Demand CS', followsVisitMethod: false }],
        },
      },
      readLaneFactsFn: skippedLaneFn,
      generateReportFn: okHandler,
    });
    expect(offRes.ok).toBe(true);
    expect(skippedLaneFn).not.toHaveBeenCalled();

    // When /generate-report returns 503 (wording screen failure / outage), fail closed instead of bypassing screens.
    const errHandler = jest.fn((_req, res) => res.status(503).json({ error: 'The AI drafts did not pass wording checks.' }));
    const buildDeterministicFn = jest.fn();
    const refusedRes = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-6',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p2', totalAmount: 2, amountUnit: 'fl_oz', applicationMethod: 'fog_ulv' }],
        autoGenerateReport: true,
        autoReportContext: {
          rawNote: 'Misted shady shrubs along the back fence and under the patio deck for mosquitoes.',
          mode: 'lane',
          lane: 'mosquito',
          productMeta: [{ productId: 'p2', name: 'Demand CS', followsVisitMethod: false }],
        },
      },
      readLaneFactsFn: skippedLaneFn,
      generateReportFn: errHandler,
      buildDeterministicFn,
    });
    expect(refusedRes.ok).toBe(false);
    expect(refusedRes.status).toBe(503);
    expect(refusedRes.code).toBe('auto_report_unavailable');
    expect(buildDeterministicFn).not.toHaveBeenCalled();

    // P0 #1: Rejected writer handler OR empty 200 report MUST return non-2xx so settleCommitOutcome
    // never marks the stage committed without calling commitFn.
    const throwingHandler = jest.fn(async () => { throw new Error('writer crash'); });
    const throwRes = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-6',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p2', totalAmount: 2, amountUnit: 'fl_oz', applicationMethod: 'fog_ulv' }],
        autoGenerateReport: true,
        autoReportContext: {
          rawNote: 'Misted shady shrubs along the back fence and under the patio deck for mosquitoes.',
          mode: 'lane',
          lane: 'mosquito',
          productMeta: [{ productId: 'p2', name: 'Demand CS', followsVisitMethod: false }],
        },
      },
      readLaneFactsFn: skippedLaneFn,
      generateReportFn: throwingHandler,
    });
    expect(throwRes.ok).toBe(false);
    expect(throwRes.status).toBe(500);

    const empty200Handler = jest.fn((_req, res) => res.status(200).json({ report: '   ' }));
    const emptyRes = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-6',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p2', totalAmount: 2, amountUnit: 'fl_oz', applicationMethod: 'fog_ulv' }],
        autoGenerateReport: true,
        autoReportContext: {
          rawNote: 'Misted shady shrubs along the back fence and under the patio deck for mosquitoes.',
          mode: 'lane',
          lane: 'mosquito',
          productMeta: [{ productId: 'p2', name: 'Demand CS', followsVisitMethod: false }],
        },
      },
      readLaneFactsFn: skippedLaneFn,
      generateReportFn: empty200Handler,
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.status).toBe(503);

    // End-to-end flushStagedCompletion with a throwing/empty prep failure MUST mark failed (never committed) & preserve draft.
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = 'true';
    const failKnex = makeStagedKnex({
      service: { id: 'svc-fail', status: 'on_site', technician_id: 'tech-admin', service_type: 'Quarterly Pest Control Service' },
    });
    const stagedFail = await stageServiceCompletion({
      knex: failKnex,
      scheduledServiceId: 'svc-fail',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        autoGenerateReport: true,
        autoReportContext: { rawNote: 'Sprayed exterior perimeter around the foundation and swept webs off eaves.' },
      },
    });
    const commitNever = jest.fn();
    const flushedFail = await flushStagedCompletion({
      knex: failKnex,
      scheduledServiceId: 'svc-fail',
      stageId: stagedFail.body.staged.id,
      prepareAutoReportFn: async () => ({ ok: false, status: 200, error: 'Bad 200 empty' }),
      commitFn: commitNever,
      raiseAlert: jest.fn(async () => ({ id: 'alert-1' })),
    });
    expect(commitNever).not.toHaveBeenCalled();
    expect(flushedFail.status).toBe(503);
    expect(failKnex._rows[0].status).toBe('failed');
    expect(JSON.parse(failKnex._rows[0].payload_json).body.autoReportContext.rawNote).toContain('perimeter');
  });

  test('loadActiveStagedHoldsByServiceId returns only active pending/committing/failed summaries', async () => {
    const knex = makeStagedKnex({
      existingRows: [
        { id: 'stg-a', scheduled_service_id: 'svc-a', service_line: 'pest', status: 'pending', send_after: '2026-12-09T01:30:00.000Z', idempotency_key: 'k1' },
        { id: 'stg-b', scheduled_service_id: 'svc-b', service_line: 'lawn', status: 'committed', send_after: '2026-12-09T01:20:00.000Z', idempotency_key: 'k2' },
        { id: 'stg-c', scheduled_service_id: 'svc-c', service_line: 'pest', status: 'failed', send_after: '2026-12-09T01:10:00.000Z', last_error: 'Timeout', idempotency_key: 'k3' },
      ],
    });
    const map = await loadActiveStagedHoldsByServiceId(knex, ['svc-a', 'svc-b', 'svc-c']);
    expect(map.has('svc-a')).toBe(true);
    expect(map.get('svc-a').status).toBe('pending');
    expect(map.has('svc-b')).toBe(false);
    expect(map.get('svc-c')).toMatchObject({ id: 'stg-c', status: 'failed', lastError: 'Timeout' });
  });

  test('resolveCommitBody renews committing_started_at heartbeat during slow deferred report prep', async () => {
    const initialStamp = new Date('2026-12-09T00:00:00.000Z');
    const row = {
      id: 'stg-hb',
      scheduled_service_id: 'svc-hb',
      status: 'committing',
      lease_token: 'lease-hb-1',
      committing_started_at: initialStamp,
      payload_json: JSON.stringify({
        body: { visitOutcome: 'completed', autoGenerateReport: true, autoReportContext: { rawNote: 'Slow provider run on exterior perimeter.' } },
      }),
    };
    let heartbeatUpdates = 0;
    const knex = () => {
      const q = {
        where() { return q; },
        update(patch) {
          if (patch.committing_started_at && !patch.payload_json) heartbeatUpdates += 1;
          Object.assign(row, patch);
          return {
            returning: async () => [row.id],
            then: (resolve) => resolve(1),
          };
        },
      };
      return q;
    };
    const res = await resolveCommitBody({
      knex,
      row,
      payload: JSON.parse(row.payload_json),
      actor: { technicianId: 'tech-1' },
      nowDate: initialStamp,
      leaseHeartbeatMs: 15,
      prepareAutoReportFn: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return { ok: true, body: { visitOutcome: 'completed', technicianNotes: 'WHAT WE FOUND\n\nAll set.' } };
      },
    });
    expect(res.ok).toBe(true);
    expect(heartbeatUpdates).toBeGreaterThanOrEqual(1);
    expect(row.committing_started_at.getTime()).toBeGreaterThan(initialStamp.getTime());
    expect(JSON.parse(row.payload_json).preparedBody.technicianNotes).toContain('WHAT WE FOUND');
  });

  test('runs AI writer on <8-word note when photo captions exist and GATE_REPORT_PHOTO_CONTENT is live, but stays deterministic when gate is off', async () => {
    const prevPhotoGate = process.env.GATE_REPORT_PHOTO_CONTENT;
    const prevOwnNote = process.env.GATE_REPORT_OWN_NOTE;
    const readVoiceFactsFn = jest.fn(async () => ({ available: false }));
    const knex = makeStagedKnex({
      service: {
        id: 'svc-photo-ai',
        customer_id: 'cust-1',
        service_type: 'General Pest Control',
        scheduled_date: '2026-12-18',
        technician_id: 'tech-1',
        first_name: 'Pat',
        last_name: 'Jones',
        technician_name: 'Adam',
      },
    });
    const makeBody = () => ({
      visitOutcome: 'completed',
      autoGenerateReport: true,
      products: [{ productId: 'p1', name: 'Demand CS' }],
      photoCaptionsSeen: ['Ghost ants trailing along the screened lanai threshold.'],
      autoReportContext: {
        rawNote: 'Ants on lanai.',
        areas: ['Exterior Perimeter', 'Lanai'],
        actions: ['Perimeter barrier spray'],
        photoCount: 1,
        photoCaptions: ['Ghost ants trailing along the screened lanai threshold.'],
      },
    });

    try {
      process.env.GATE_REPORT_PHOTO_CONTENT = 'true';
      process.env.GATE_REPORT_OWN_NOTE = 'false';
      const generateReportFn = jest.fn(async (req, res) => {
        expect(req.body.photoCaptions).toEqual(['Ghost ants trailing along the screened lanai threshold.']);
        res.status(200).json({ report: 'WHAT WE FOUND\n\nGhost ants trailing along the screened lanai threshold.\n\nWHAT WE DID\n\nTreated the perimeter and lanai.' });
      });
      const loadStagedCaptionsFn = jest.fn(async () => ['Ghost ants trailing along the screened lanai threshold.']);
      const withGateOn = await prepareStagedAutoReport({
        knex,
        scheduledServiceId: 'svc-photo-ai',
        body: makeBody(),
        actor: { technicianId: 'tech-1' },
        readVoiceFactsFn,
        loadStagedCaptionsFn,
        generateReportFn,
        buildDeterministicFn: () => 'Deterministic fallback',
        screenFallbackFn: async () => true,
      });
      expect(withGateOn.ok).toBe(true);
      expect(generateReportFn).toHaveBeenCalledTimes(1);
      expect(withGateOn.body.technicianNotes).toContain('Ghost ants trailing');

      process.env.GATE_REPORT_PHOTO_CONTENT = 'false';
      const skippedAi = jest.fn();
      const withGateOff = await prepareStagedAutoReport({
        knex,
        scheduledServiceId: 'svc-photo-ai',
        body: makeBody(),
        actor: { technicianId: 'tech-1' },
        readVoiceFactsFn,
        generateReportFn: skippedAi,
        buildDeterministicFn: () => 'Deterministic fallback summary for exterior perimeter.',
        screenFallbackFn: async () => true,
      });
      expect(withGateOff.ok).toBe(true);
      expect(skippedAi).not.toHaveBeenCalled();
      expect(withGateOff.body.technicianNotes).toContain('Deterministic fallback summary');

      // Non-string / malformed or unconfirmed (missing photoCaptionsSeen) captions must never trigger paid AI generation
      process.env.GATE_REPORT_PHOTO_CONTENT = 'true';
      const malformedSkippedAi = jest.fn();
      const malformedRes = await prepareStagedAutoReport({
        knex,
        scheduledServiceId: 'svc-photo-ai',
        body: { ...makeBody(), photoCaptionsSeen: [{ bad: 1 }, 42, '   '], autoReportContext: { ...makeBody().autoReportContext, photoCaptions: [{ bad: 1 }, 42, '   '] } },
        actor: { technicianId: 'tech-1' },
        readVoiceFactsFn,
        generateReportFn: malformedSkippedAi,
        buildDeterministicFn: () => 'Deterministic fallback for malformed captions.',
        screenFallbackFn: async () => true,
      });
      expect(malformedRes.ok).toBe(true);
      expect(malformedSkippedAi).not.toHaveBeenCalled();

      const { photoCaptionsSeen: _omitted, ...unconfirmedBody } = makeBody();
      const unconfirmedSkippedAi = jest.fn();
      const unconfirmedRes = await prepareStagedAutoReport({
        knex,
        scheduledServiceId: 'svc-photo-ai',
        body: unconfirmedBody,
        actor: { technicianId: 'tech-1' },
        readVoiceFactsFn,
        generateReportFn: unconfirmedSkippedAi,
        buildDeterministicFn: () => 'Deterministic fallback for unconfirmed captions.',
        screenFallbackFn: async () => true,
      });
      expect(unconfirmedRes.ok).toBe(true);
      expect(unconfirmedSkippedAi).not.toHaveBeenCalled();

      // Edited/deleted staged caption during Undo hold fails freshness check before calling paid writer
      const staleSkippedAi = jest.fn();
      const staleRes = await prepareStagedAutoReport({
        knex,
        scheduledServiceId: 'svc-photo-ai',
        body: makeBody(),
        actor: { technicianId: 'tech-1' },
        readVoiceFactsFn,
        loadStagedCaptionsFn: async () => ['Different edited caption'],
        generateReportFn: staleSkippedAi,
        buildDeterministicFn: () => 'Deterministic fallback for stale captions.',
        screenFallbackFn: async () => true,
      });
      expect(staleRes.ok).toBe(true);
      expect(staleSkippedAi).not.toHaveBeenCalled();
    } finally {
      if (prevPhotoGate === undefined) delete process.env.GATE_REPORT_PHOTO_CONTENT;
      else process.env.GATE_REPORT_PHOTO_CONTENT = prevPhotoGate;
      if (prevOwnNote === undefined) delete process.env.GATE_REPORT_OWN_NOTE;
      else process.env.GATE_REPORT_OWN_NOTE = prevOwnNote;
    }
  });

  test('carries extractedOfficeNote through both AI and deterministic staged auto-reports', async () => {
    delete process.env.GATE_REPORT_OWN_NOTE;
    const svc = { id: 'svc-office-carry', customer_id: 'cust-1', service_type: 'Pest Control', scheduled_date: '2026-12-19', technician_id: 'tech-1' };
    const knex = makeStagedKnex({ service: svc });
    const readVoiceFactsFn = jest.fn().mockResolvedValue({ status: 'read', areas: ['Exterior'], pests: [], spray: 'perimeter' });

    const aiRes = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-office-carry',
      body: {
        visitOutcome: 'completed',
        autoGenerateReport: true,
        autoReportContext: { rawNote: 'Treated exterior perimeter around home and swept webs. Office note: two large dogs loose.' },
      },
      actor: { technicianId: 'tech-1' },
      readVoiceFactsFn,
      generateReportFn: (_req, res) => res.json({
        report: 'WHAT WE DID\nTreated exterior perimeter.\n\nWHAT WE FOUND\nSwept eaves.',
        extractedOfficeNote: 'two large dogs loose.',
      }),
    });
    expect(aiRes.ok).toBe(true);
    expect(aiRes.body.extractedOfficeNote).toBe('two large dogs loose.');

    const detRes = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-office-carry',
      body: {
        visitOutcome: 'completed',
        autoGenerateReport: true,
        autoReportContext: { rawNote: 'Treated patio. Office note: two aggressive dogs loose in side yard and call before next visit.' },
      },
      actor: { technicianId: 'tech-1' },
      readVoiceFactsFn,
      generateReportFn: jest.fn(() => { throw new Error('must not invoke AI writer when only office words inflate count'); }),
      buildDeterministicFn: () => 'Completed the scheduled pest control visit.',
      screenFallbackFn: async () => true,
    });
    expect(detRes.ok).toBe(true);
    expect(readVoiceFactsFn).toHaveBeenLastCalledWith('Treated patio.');
    expect(detRes.body.extractedOfficeNote).toBe('two aggressive dogs loose in side yard and call before next visit.');
  });
});
