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

function makeStagedKnex({ service, technician, existingRows = [] } = {}) {
  const rows = existingRows.map((r) => ({ ...r }));
  let seq = 1;
  const knex = (table) => {
    const state = { whereObj: {}, whereInMap: {}, orderByArgs: null };
    const q = {
      where(arg1, arg2) {
        if (typeof arg1 === 'object') Object.assign(state.whereObj, arg1);
        else state.whereObj[arg1] = arg2;
        return q;
      },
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

  afterEach(() => {
    if (prevUndo === undefined) delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    else process.env.GATE_FAST_COMPLETE_UNDO_SEND = prevUndo;
    if (prevOneTap === undefined) delete process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND;
    else process.env.GATE_FAST_COMPLETE_ONE_TAP_SEND = prevOneTap;
    if (prevOwnNote === undefined) delete process.env.GATE_REPORT_OWN_NOTE;
    else process.env.GATE_REPORT_OWN_NOTE = prevOwnNote;
    if (prevWriterRules === undefined) delete process.env.GATE_REPORT_WRITER_RULES;
    else process.env.GATE_REPORT_WRITER_RULES = prevWriterRules;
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
    const commitFn = jest.fn(async () => ({ status: 200, body: { success: true, serviceRecordId: 'rec-4' } }));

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
  });

  test('prepareStagedAutoReport skips AI writer on empty or under-8-word notes and uses clean factual summary', async () => {
    process.env.GATE_REPORT_OWN_NOTE = 'false';
    process.env.GATE_REPORT_WRITER_RULES = 'true';
    const svc = {
      id: 'svc-5',
      customer_id: 'cust-5',
      service_type: 'Quarterly Pest Control Service',
      scheduled_date: '2026-12-08',
      technician_id: 'tech-admin',
      customer_name: 'Pat Homeowner',
      technician_name: 'Adam',
    };
    const knex = makeStagedKnex({ service: svc });
    const generateReportFn = jest.fn();
    const readVoiceFactsFn = jest.fn(async () => ({
      status: 'read',
      areas: ['Exterior'],
      pests: ['Ants'],
      spray: 'perimeter',
      noSpray: false,
      sweptEaves: false,
    }));
    const buildDeterministicFn = jest.fn(() => 'WHAT WE DID\n\nRecorded completed work: Perimeter barrier completed.\n\nWHAT WE FOUND\n\nNo separate technician finding was supplied with the structured details used for this fallback.');

    expect(countNoteWords('Sprayed outside perimeter')).toBe(3);
    const res = await prepareStagedAutoReport({
      knex,
      scheduledServiceId: 'svc-5',
      actor: { techRole: 'admin', technicianId: 'tech-admin' },
      body: {
        visitOutcome: 'completed',
        products: [{ productId: 'p1', totalAmount: 1.6, amountUnit: 'fl_oz', applicationMethod: 'spot_treatment' }],
        autoGenerateReport: true,
        autoReportContext: {
          rawNote: 'Sprayed outside perimeter',
          mode: null,
          houseMix: true,
          perimeterFeet: 180,
          productMeta: [{ productId: 'p1', name: 'Taurus SC', followsVisitMethod: true, catalogMethod: 'spot_treatment', methodInput: null }],
        },
      },
      readVoiceFactsFn,
      generateReportFn,
      buildDeterministicFn,
    });

    expect(res.ok).toBe(true);
    expect(generateReportFn).not.toHaveBeenCalled();
    expect(buildDeterministicFn).toHaveBeenCalledTimes(1);
    expect(res.body.autoGenerateReport).toBeUndefined();
    expect(res.body.areasServiced).toEqual(['Exterior']);
    expect(res.body.products[0].applicationMethod).toBe('perimeter_spray');
    expect(res.body.products[0].areaValue).toBe(180);
    expect(res.body.technicianNotes).toContain('WHAT WE DID');
    expect(res.body.reportDraftBase).toBe(res.body.technicianNotes);
  });

  test('prepareStagedAutoReport runs full AI writer for >=8-word notes and falls back cleanly on 503', async () => {
    process.env.GATE_REPORT_OWN_NOTE = 'false';
    const svc = {
      id: 'svc-6',
      customer_id: 'cust-6',
      service_type: 'Monthly Mosquito Control Service',
      scheduled_date: '2026-12-08',
      technician_id: 'tech-admin',
      customer_name: 'Pat Homeowner',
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
    expect(okHandler).toHaveBeenCalledTimes(1);
    expect(okRes.body.technicianNotes).toBe(aiReport);
    expect(okRes.body.structuredObservations).toEqual(['Light mosquito activity']);

    // When AI handler returns 503, falls back cleanly to deterministic factual copy instead of stalling.
    const errHandler = jest.fn((_req, res) => res.status(503).json({ error: 'Unavailable' }));
    const buildDeterministicFn = jest.fn(() => 'WHAT WE DID\n\nRecorded completed work: Mosquito barrier service completed.\n\nWHAT WE FOUND\n\nLight mosquito activity.');
    const fallbackRes = await prepareStagedAutoReport({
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
      generateReportFn: errHandler,
      buildDeterministicFn,
    });
    expect(fallbackRes.ok).toBe(true);
    expect(buildDeterministicFn).toHaveBeenCalledTimes(1);
    expect(fallbackRes.body.technicianNotes).toContain('Mosquito barrier service');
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
});
