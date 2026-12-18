// server/tests/staged-service-completion.test.js
//
// Phase 1B Part 2 unit & route tests:
// - Dark gate returns 404 { enabled: false } with zero DB queries for stage-complete routes,
//   while cancel / flush / status stay available for already-accepted holds if gate closes
// - stageId binding prevents stale device actions from cancelling or flushing replacement stages
// - isTechnicianInPreviewGuard: admin bypass, <30d hire_date/created_at fail-closed vs >=30d directAllowed
// - stage -> cancel -> flush -> sweep commit preserving capturedCompletedAt & full result_json
// - stale committing recovery checks completionStatusForService (resumable -> resume, succeeded -> commit, none -> fail+alert)
// - 42P01 missing table in sweep fails soft quietly
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockDbRef = { fn: null };
jest.mock('../models/db', () => {
  const chain = {};
  for (const m of ['where', 'whereIn', 'whereNot', 'whereNull', 'whereRaw', 'leftJoin', 'join', 'select', 'orderBy', 'limit']) chain[m] = () => chain;
  chain.first = async () => null;
  chain.then = (resolve) => Promise.resolve([]).then(resolve);
  chain.catch = () => chain;
  const proxy = (...args) => (mockDbRef.fn ? mockDbRef.fn(...args) : chain);
  proxy.transaction = (cb) => (mockDbRef.fn?.transaction ? mockDbRef.fn.transaction(cb) : cb(proxy));
  proxy.raw = (sql) => ({ toString: () => sql });
  proxy.fn = { now: () => new Date() };
  proxy.schema = { hasTable: async () => true, hasColumn: async () => true };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const router = require('../routes/admin-dispatch');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const stagedService = require('../services/staged-service-completion');

const VALID_SVC_ID = '11111111-1111-4111-8111-111111111111';
const VALID_STAGE_ID = '22222222-2222-4222-8222-222222222222';

function routeLayer(method, routePath) {
  return router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
}

async function runRouteChain(method, routePath, { params = {}, body = {}, actor = { techRole: 'admin', technicianId: 'tech-admin' } } = {}) {
  const layer = routeLayer(method, routePath);
  expect(layer).toBeTruthy();
  const req = {
    params: { ...params },
    body,
    query: {},
    headers: {},
    get: () => null,
    techRole: actor.techRole,
    technicianId: actor.technicianId,
    technician: actor.technician || null,
  };
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
  for (const entry of layer.route.stack) {
    let advanced = false;
    await new Promise((resolve, reject) => {
      try {
        const ret = entry.handle(req, res, (err) => {
          if (err) return reject(err);
          advanced = true;
          return resolve();
        });
        if (ret && typeof ret.then === 'function') {
          ret.then(() => { if (!advanced) resolve(); }, reject);
        } else if (!advanced) {
          resolve();
        }
      } catch (err) {
        reject(err);
      }
    });
    if (!advanced) break;
  }
  return res;
}

describe('stage-complete dark gate & route validation', () => {
  const prevGate = process.env.GATE_FAST_COMPLETE_UNDO_SEND;

  afterEach(() => {
    mockDbRef.fn = null;
    if (prevGate === undefined) delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    else process.env.GATE_FAST_COMPLETE_UNDO_SEND = prevGate;
  });

  test('returns 404 { enabled: false } on POST /stage-complete with zero DB queries when dark, and 404 on /status when no prior hold exists', async () => {
    delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    let stageDbTouched = false;
    mockDbRef.fn = () => { stageDbTouched = true; throw new Error('DB should not be touched on gated POST'); };

    const stageRes = await runRouteChain('post', '/:stageCompleteServiceId/stage-complete', {
      params: { stageCompleteServiceId: VALID_SVC_ID },
    });
    expect(stageRes.statusCode).toBe(404);
    expect(stageRes.payload).toEqual({ enabled: false });
    expect(stageDbTouched).toBe(false);

    mockDbRef.fn = (table) => ({
      where: () => ({
        first: async () => (table === 'scheduled_services' ? { id: VALID_SVC_ID, status: 'confirmed' } : null),
      }),
    });
    for (const [method, path] of [
      ['post', '/:stageCompleteServiceId/stage-complete/cancel'],
      ['post', '/:stageCompleteServiceId/stage-complete/flush'],
      ['get', '/:stageCompleteServiceId/stage-complete/status'],
    ]) {
      const res = await runRouteChain(method, path, { params: { stageCompleteServiceId: VALID_SVC_ID } });
      expect(res.statusCode).toBe(404);
      expect(res.payload).toEqual({ enabled: false });
    }
  });

  test('keeps cancel and status available for an accepted hold even after the gate turns off', async () => {
    delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    const row = {
      id: VALID_STAGE_ID,
      scheduled_service_id: VALID_SVC_ID,
      service_line: 'pest',
      status: 'pending',
      send_after: new Date('2026-12-02T15:01:00Z'),
    };
    mockDbRef.fn = (table) => ({
      where: () => ({
        first: async () => (table === 'scheduled_services' ? { id: VALID_SVC_ID, status: 'confirmed' } : row),
        whereIn: () => ({
          orderBy: () => ({ first: async () => row }),
          update: () => ({ returning: async () => [{ ...row, status: 'cancelled' }] }),
        }),
      }),
    });

    const statusRes = await runRouteChain('get', '/:stageCompleteServiceId/stage-complete/status', {
      params: { stageCompleteServiceId: VALID_SVC_ID },
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.payload.staged.id).toBe(VALID_STAGE_ID);

    const cancelRes = await runRouteChain('post', '/:stageCompleteServiceId/stage-complete/cancel', {
      params: { stageCompleteServiceId: VALID_SVC_ID },
      body: { stageId: VALID_STAGE_ID },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.payload.cancelled).toBe(true);
  });

  test('validates stageId UUID on cancel/flush and findActiveHoldForService fails closed on DB errors', async () => {
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    const badCancel = await runRouteChain('post', '/:stageCompleteServiceId/stage-complete/cancel', {
      params: { stageCompleteServiceId: VALID_SVC_ID },
      body: { stageId: 'not-a-uuid' },
    });
    expect(badCancel.statusCode).toBe(400);
    expect(badCancel.payload.code).toBe('invalid_stage_id');

    const badFlush = await runRouteChain('post', '/:stageCompleteServiceId/stage-complete/flush', {
      params: { stageCompleteServiceId: VALID_SVC_ID },
      body: { stageId: 'not-a-uuid' },
    });
    expect(badFlush.statusCode).toBe(400);
    expect(badFlush.payload.code).toBe('invalid_stage_id');

    const missingTableKnex = () => ({
      where: () => ({
        whereIn: () => ({
          orderBy: () => ({
            first: async () => { throw Object.assign(new Error('missing table'), { code: '42P01' }); },
          }),
        }),
      }),
    });
    await expect(stagedService.findActiveHoldForService({ knex: missingTableKnex, scheduledServiceId: VALID_SVC_ID })).resolves.toBeNull();

    const brokenKnex = () => ({
      where: () => ({
        whereIn: () => ({
          orderBy: () => ({
            first: async () => { throw new Error('statement timeout'); },
          }),
        }),
      }),
    });
    await expect(stagedService.findActiveHoldForService({ knex: brokenKnex, scheduledServiceId: VALID_SVC_ID })).rejects.toThrow('statement timeout');
  });

  test('returns 404 not_found on malformed UUID when live', async () => {
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    const res = await runRouteChain('get', '/:stageCompleteServiceId/stage-complete/status', {
      params: { stageCompleteServiceId: 'not-a-uuid' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.payload.code).toBe('not_found');
  });
});

describe('isTechnicianInPreviewGuard & undoSendContextField', () => {
  const NOW = new Date('2026-12-02T15:00:00Z');
  const prevGate = process.env.GATE_FAST_COMPLETE_UNDO_SEND;

  afterEach(() => {
    jest.useRealTimers();
    if (prevGate === undefined) delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    else process.env.GATE_FAST_COMPLETE_UNDO_SEND = prevGate;
  });

  test('bypasses preview guard for admins and enforces 30-day tenure for field techs', () => {
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'admin', hire_date: '2026-12-01' }, NOW)).toBe(false);
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'technician', hire_date: '2026-11-10' }, NOW)).toBe(true);
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'technician', hire_date: '2026-11-03' }, NOW)).toBe(true);
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'technician', hire_date: '2026-11-02' }, NOW)).toBe(false);
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'technician', created_at: '2026-11-20T12:00:00Z' }, NOW)).toBe(true);
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'technician', created_at: '2026-10-01T12:00:00Z' }, NOW)).toBe(false);
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'technician', created_at: 'not-a-date' }, NOW)).toBe(true);
    expect(stagedService.isTechnicianInPreviewGuard({ role: 'technician' }, NOW)).toBe(true);
  });

  test('undoSendContextField omits keys when gate is off or visit ineligible, and honors pinned clock when live', async () => {
    jest.useFakeTimers().setSystemTime(NOW);
    delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    expect(await stagedService.undoSendContextField(() => {}, { ok: true, eligible: true, service: { id: VALID_SVC_ID } }, {})).toEqual({});

    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    expect(await stagedService.undoSendContextField(() => {}, { ok: true, eligible: false, service: { id: VALID_SVC_ID } }, {})).toEqual({});

    const fakeKnex = (table) => ({
      where: () => ({
        first: async () => (table === 'technicians' ? { id: 'tech-2', role: 'technician', hire_date: '2026-11-20' } : null),
        whereIn: () => ({ orderBy: () => ({ first: async () => null }) }),
      }),
    });
    const out = await stagedService.undoSendContextField(
      fakeKnex,
      { ok: true, eligible: true, service: { id: VALID_SVC_ID, serviceType: 'Quarterly Pest Control' } },
      { technicianId: 'tech-2', techRole: 'technician' },
      'pest',
      NOW,
    );
    expect(out).toEqual({
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        directAllowed: false,
        serviceLine: 'pest',
        pending: null,
      },
    });
  });

  test('undoSendContextField still exposes existing pending/failed holds when gate is off', async () => {
    delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    const heldRow = {
      id: 'stg-dark',
      scheduled_service_id: VALID_SVC_ID,
      service_line: 'pest',
      status: 'pending',
      idempotency_key: 'idem-dark',
      send_after: '2026-12-02T15:01:00Z',
      payload_json: JSON.stringify({ body: { technicianNotes: 'Keep this note' } }),
    };
    const fakeKnex = (table) => ({
      where: () => ({
        first: async () => (table === 'technicians' ? { id: 'tech-2', role: 'technician', hire_date: '2026-01-01' } : null),
        whereIn: () => ({ orderBy: () => ({ first: async () => heldRow }) }),
      }),
    });
    const out = await stagedService.undoSendContextField(
      fakeKnex,
      { ok: true, eligible: true, service: { id: VALID_SVC_ID, serviceType: 'Quarterly Pest Control' } },
      { technicianId: 'tech-2', techRole: 'technician' },
      'pest',
      NOW,
    );
    expect(out).toEqual({
      undoSend: {
        enabled: true,
        acceptNew: false,
        holdSeconds: 60,
        directAllowed: true,
        serviceLine: 'pest',
        pending: expect.objectContaining({
          id: 'stg-dark',
          status: 'pending',
          submittedBody: { technicianNotes: 'Keep this note' },
        }),
      },
    });
  });
});

describe('stage -> cancel -> flush -> sweep unit lifecycle', () => {
  function buildMemoryKnex({ service, rows = [] } = {}) {
    const dbState = { rows };
    let seq = 1;
    function queryBuilder(tableRaw) {
      const table = String(tableRaw).split(/\s+/)[0];
      const filters = {};
      const nullCols = [];
      let inFilter = null;
      let ltFilter = null;
      let lteFilter = null;
      const chain = {
        where(cond, op, val) {
          if (typeof cond === 'object') Object.assign(filters, cond);
          else if (op === '<') ltFilter = [cond, val];
          else if (op === '<=') lteFilter = [cond, val];
          else filters[cond] = op;
          return chain;
        },
        whereNull(col) { nullCols.push(col); return chain; },
        whereIn(col, vals) { inFilter = [col, vals]; return chain; },
        orderBy() { return chain; },
        limit() { return chain; },
        forUpdate() { return chain; },
        skipLocked() { return chain; },
        _filter(arr) {
          return arr.filter((r) => {
            for (const [k, v] of Object.entries(filters)) {
              if (r[k] !== v) return false;
            }
            for (const col of nullCols) {
              if (r[col] != null) return false;
            }
            if (inFilter && !inFilter[1].includes(r[inFilter[0]])) return false;
            if (ltFilter && !(new Date(r[ltFilter[0]]) < new Date(ltFilter[1]))) return false;
            if (lteFilter && !(new Date(r[lteFilter[0]]) <= new Date(lteFilter[1]))) return false;
            return true;
          });
        },
        async first() {
          if (table === 'scheduled_services') return service?.id === filters.id ? service : null;
          if (table === 'technicians') return { id: filters.id, role: 'technician' };
          if (table === 'service_completion_attempts') return null;
          const hit = chain._filter(dbState.rows)[0];
          return hit ? { ...hit } : null;
        },
        async select() {
          return chain._filter(dbState.rows).map((r) => ({ ...r }));
        },
        async pluck(col) {
          return chain._filter(dbState.rows).map((r) => r[col]);
        },
        insert(doc) {
          const doInsert = async () => {
            const dup = dbState.rows.find((r) => r.scheduled_service_id === doc.scheduled_service_id && (r.status === 'pending' || r.status === 'committing'));
            if (dup) return [];
            const row = { id: `stg-${seq++}`, created_at: new Date(), updated_at: new Date(), ...doc };
            dbState.rows.push(row);
            return [{ ...row }];
          };
          return {
            onConflict: () => ({ ignore: () => ({ returning: doInsert }) }),
            returning: doInsert,
          };
        },
        update(patch) {
          return {
            returning: async () => {
              const matches = chain._filter(dbState.rows);
              matches.forEach((r) => Object.assign(r, patch));
              return matches.map((r) => ({ ...r }));
            },
          };
        },
      };
      return chain;
    }
    queryBuilder.transaction = async (cb) => cb(queryBuilder);
    return { knex: queryBuilder, dbState };
  }

  test('stages with +60s sendAfter, binds cancel/flush to stageId, and preserves full result_json', async () => {
    const startAt = new Date('2026-12-02T10:00:00.000Z');
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Quarterly Pest Control' },
    });

    const stageRes = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'All clear.' },
      idempotencyKey: 'idem-1',
      now: startAt,
    });
    expect(stageRes.status).toBe(201);
    const stageId = stageRes.body.staged.id;

    // Mismatched stageId is rejected without cancelling or flushing the active row
    const wrongCancel = await stagedService.cancelStagedCompletion({ knex, scheduledServiceId: VALID_SVC_ID, stageId: 'stg-wrong' });
    expect(wrongCancel.status).toBe(404);
    const wrongFlush = await stagedService.flushStagedCompletion({ knex, scheduledServiceId: VALID_SVC_ID, stageId: 'stg-wrong' });
    expect(wrongFlush.status).toBe(404);
    expect(dbState.rows[0].status).toBe('pending');

    // Too early sweep at +30s commits nothing
    const commitFn = jest.fn(async () => ({
      status: 200,
      body: { success: true, serviceRecordId: 'rec-1', invoiceId: 'inv-1', customerText: 'Report sent' },
    }));
    const earlySweep = await stagedService.sweepDueStagedCompletions({
      knex,
      commitFn,
      now: new Date('2026-12-02T10:00:30.000Z'),
    });
    expect(earlySweep).toEqual({ recovered: 0, claimed: 0, committed: 0, failed: 0 });

    // Due sweep commits with exact capturedCompletedAt and persists full result_json
    const dueSweep = await stagedService.sweepDueStagedCompletions({
      knex,
      commitFn,
      now: new Date('2026-12-02T10:01:01.000Z'),
    });
    expect(dueSweep).toEqual({ recovered: 0, claimed: 1, committed: 1, failed: 0 });
    expect(commitFn).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: VALID_SVC_ID,
      idempotencyKey: 'idem-1',
      capturedCompletedAt: startAt,
    }));
    const status = await stagedService.getStagedCompletionStatus({ knex, scheduledServiceId: VALID_SVC_ID });
    expect(status).toMatchObject({
      id: stageId,
      status: 'committed',
      serviceRecordId: 'rec-1',
      resultStatus: 200,
      result: { success: true, serviceRecordId: 'rec-1', invoiceId: 'inv-1', customerText: 'Report sent' },
    });
  });

  test('stale committing recovery checks completionStatusForService: resumes resumable attempts and fails abandoned ones', async () => {
    const raiseAlert = jest.fn(async (_cat, spec) => {
      composeAdminAlert(spec);
      return { id: 'alert-1' };
    });
    const staleStart = new Date('2026-12-02T10:00:00.000Z');
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Lawn Care' },
      rows: [{
        id: 'stg-resumable',
        scheduled_service_id: VALID_SVC_ID,
        status: 'committing',
        committing_started_at: staleStart,
        idempotency_key: 'idem-r',
        payload_json: JSON.stringify({ body: { technicianNotes: 'Lawn done' } }),
        created_at: staleStart,
      }],
    });

    // Resumable side effects re-run commitFn rather than marking committed prematurely
    const resumeCommit = jest.fn(async () => ({
      status: 200,
      body: { success: true, serviceRecordId: 'rec-resumed', invoiceId: 'inv-resumed' },
    }));
    const resOut = await stagedService.sweepDueStagedCompletions({
      knex,
      commitFn: resumeCommit,
      statusChecker: async () => ({ state: 'resumable' }),
      raiseAlert,
      now: new Date('2026-12-02T10:03:00.000Z'),
    });
    expect(resOut.recovered).toBe(1);
    expect(resumeCommit).toHaveBeenCalledTimes(1);
    expect(dbState.rows[0].status).toBe('committed');

    // Abandoned committing with no completion attempt -> marked failed + needs-you alert, and dismissible via cancelStagedCompletion
    dbState.rows[0].status = 'committing';
    dbState.rows[0].committing_started_at = staleStart;
    const failOut = await stagedService.sweepDueStagedCompletions({
      knex,
      statusChecker: async () => ({ state: 'none' }),
      raiseAlert,
      now: new Date('2026-12-02T10:03:00.000Z'),
    });
    expect(failOut.recovered).toBe(1);
    expect(dbState.rows[0].status).toBe('failed');
    expect(raiseAlert).toHaveBeenCalledTimes(1);

    const cancelRes = await stagedService.cancelStagedCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      stageId: 'stg-resumable',
    });
    expect(cancelRes.status).toBe(200);
    expect(dbState.rows[0].status).toBe('cancelled');
  });

  test('enforces canonical payload check on idempotent replay and reserves recovery commit for matching keys', async () => {
    const startAt = new Date('2026-12-02T10:00:00.000Z');
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Quarterly Pest Control' },
    });

    await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { a: 1, nested: { b: 2, c: 3 } },
      idempotencyKey: 'idem-canon',
      now: startAt,
    });

    const replaySame = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { nested: { c: 3, b: 2 }, a: 1 },
      idempotencyKey: 'idem-canon',
      now: startAt,
    });
    expect(replaySame.status).toBe(200);
    expect(replaySame.body.replayed).toBe(true);

    const mismatch = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { a: 1, nested: { b: 99, c: 3 } },
      idempotencyKey: 'idem-canon',
      now: startAt,
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('idempotency_payload_mismatch');

    // Stale committing recovery: succeeded_other_key becomes 409 failed; transient error keeps row committing
    dbState.rows[0].status = 'committing';
    dbState.rows[0].lease_token = 'lease-1';
    dbState.rows[0].committing_started_at = new Date('2026-12-02T10:00:00.000Z');
    const raiseAlert = jest.fn(async () => ({ id: 'alert-2' }));

    const errSweep = await stagedService.sweepDueStagedCompletions({
      knex,
      statusChecker: async () => { throw new Error('DB blip'); },
      raiseAlert,
      now: new Date('2026-12-02T10:03:00.000Z'),
    });
    expect(errSweep.recovered).toBe(0);
    expect(dbState.rows[0].status).toBe('committing');
    expect(raiseAlert).not.toHaveBeenCalled();

    const otherKeySweep = await stagedService.sweepDueStagedCompletions({
      knex,
      statusChecker: async () => ({ state: 'succeeded_other_key', serviceRecordId: 'rec-other' }),
      raiseAlert,
      now: new Date('2026-12-02T10:03:00.000Z'),
    });
    expect(otherKeySweep.recovered).toBe(1);
    expect(dbState.rows[0].status).toBe('failed');
    expect(dbState.rows[0].result_status).toBe(409);
    expect(dbState.rows[0].lease_token).toBeNull();
    expect(raiseAlert).toHaveBeenCalledTimes(1);
  });

  test('fences commit settlement by lease_token and scopes status lookup by stageId', async () => {
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Pest' },
      rows: [
        {
          id: 'stg-old',
          scheduled_service_id: VALID_SVC_ID,
          service_line: 'pest',
          status: 'pending',
          send_after: new Date('2026-12-02T10:00:00.000Z'),
          idempotency_key: 'k-old',
          payload_json: JSON.stringify({ body: { technicianNotes: 'Old' } }),
          created_at: new Date('2026-12-02T09:59:00.000Z'),
        },
        {
          id: 'stg-new',
          scheduled_service_id: VALID_SVC_ID,
          service_line: 'pest',
          status: 'cancelled',
          send_after: new Date('2026-12-02T10:05:00.000Z'),
          idempotency_key: 'k-new',
          payload_json: JSON.stringify({ body: { technicianNotes: 'New' } }),
          created_at: new Date('2026-12-02T10:04:00.000Z'),
        },
      ],
    });

    const specific = await stagedService.getStagedCompletionStatus({ knex, scheduledServiceId: VALID_SVC_ID, stageId: 'stg-new' });
    expect(specific?.id).toBe('stg-new');
    expect(specific?.status).toBe('cancelled');

    const flushRes = await stagedService.flushStagedCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      stageId: 'stg-old',
      commitFn: async () => {
        // Simulate stale recovery rotating lease_token mid-flight
        dbState.rows[0].lease_token = 'lease-taken-over';
        return { status: 200, body: { success: true, serviceRecordId: 'rec-late' } };
      },
    });
    expect(flushRes.status).toBe(409);
    expect(flushRes.body.code).toBe('lease_lost');
    expect(dbState.rows[0].status).toBe('committing');
  });

  test('reconciles thrown commits before marking failed and replays committed stage results on completed services', async () => {
    const startAt = new Date('2026-12-02T10:00:00.000Z');
    const svc = { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Pest' };
    const { knex, dbState } = buildMemoryKnex({
      service: svc,
      rows: [{
        id: 'stg-throw',
        scheduled_service_id: VALID_SVC_ID,
        service_line: 'pest',
        status: 'pending',
        send_after: startAt,
        idempotency_key: 'k-throw',
        payload_json: JSON.stringify({ body: { technicianNotes: 'Done' } }),
        created_at: startAt,
      }],
    });
    const raiseAlert = jest.fn(async () => ({ id: 'alert-throw' }));

    const sweepRes = await stagedService.sweepDueStagedCompletions({
      knex,
      commitFn: async () => { throw new Error('SMS provider timeout after commit'); },
      statusChecker: async () => ({ state: 'resumable' }),
      raiseAlert,
      now: new Date('2026-12-02T10:01:10.000Z'),
    });
    expect(sweepRes).toEqual({ recovered: 0, claimed: 1, committed: 0, failed: 0 });
    expect(dbState.rows[0].status).toBe('committing');
    expect(raiseAlert).not.toHaveBeenCalled();

    // Mark committed & service completed, then verify same-key POST replay returns full stored result
    dbState.rows[0].status = 'committed';
    dbState.rows[0].lease_token = null;
    dbState.rows[0].service_record_id = 'rec-replay';
    dbState.rows[0].result_status = 200;
    dbState.rows[0].result_json = JSON.stringify({ success: true, serviceRecordId: 'rec-replay', invoiceId: 'inv-replay' });
    svc.status = 'completed';

    const replayRes = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Done' },
      idempotencyKey: 'k-throw',
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.replayed).toBe(true);
    expect(replayRes.body.staged.result).toEqual({ success: true, serviceRecordId: 'rec-replay', invoiceId: 'inv-replay' });
  });

  test('keeps returned 503 resumable billing failures recoverable, normalizes keys to 120 chars, and strips photo bytes on settle', async () => {
    const t0 = new Date('2026-12-02T10:00:00.000Z');
    const longKey = `  ${'x'.repeat(140)}  `;
    const expectedKey = 'x'.repeat(120);
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Pest' },
    });

    const stageRes = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'With photo', photos: [{ key: 'p1.jpg', base64: 'AAAA'.repeat(20) }] },
      idempotencyKey: longKey,
      now: t0,
    });
    expect(stageRes.status).toBe(201);
    expect(dbState.rows[0].idempotency_key).toBe(expectedKey);

    // 503 returned while attempt is resumable keeps status='committing' so sweep finishes billing
    const raiseAlert = jest.fn(async () => ({ id: 'alert-503' }));
    const commitFn = jest.fn()
      .mockResolvedValueOnce({ status: 503, body: { code: 'completion_side_effects_running', error: 'Billing retry' } })
      .mockResolvedValueOnce({ status: 200, body: { success: true, serviceRecordId: 'rec-inv', invoiceId: 'inv-after-503' } });

    const firstSweep = await stagedService.sweepDueStagedCompletions({
      knex,
      commitFn,
      statusChecker: async () => ({ state: 'resumable' }),
      raiseAlert,
      now: new Date('2026-12-02T10:01:05.000Z'),
    });
    expect(firstSweep).toEqual({ recovered: 0, claimed: 1, committed: 0, failed: 0 });
    expect(dbState.rows[0].status).toBe('committing');
    expect(raiseAlert).not.toHaveBeenCalled();

    // After stale window, recovery resumes commitFn -> creates invoice & strips photo bytes while keeping digest replay
    const recoverySweep = await stagedService.sweepDueStagedCompletions({
      knex,
      commitFn,
      statusChecker: async () => ({ state: 'resumable' }),
      raiseAlert,
      now: new Date('2026-12-02T10:03:10.000Z'),
    });
    expect(recoverySweep.recovered).toBe(1);
    expect(dbState.rows[0].status).toBe('committed');
    const savedPayload = JSON.parse(dbState.rows[0].payload_json);
    expect(savedPayload.body).toBeUndefined();
    expect(savedPayload.settled).toBe(true);
    expect(typeof savedPayload.bodyDigest).toBe('string');

    const replaySame = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { photos: [{ base64: 'AAAA'.repeat(20), key: 'p1.jpg' }], technicianNotes: 'With photo' },
      idempotencyKey: expectedKey,
    });
    expect(replaySame.status).toBe(200);
    expect(replaySame.body.staged.result.invoiceId).toBe('inv-after-503');

    const replayDiff = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Tampered note' },
      idempotencyKey: expectedKey,
    });
    expect(replayDiff.status).toBe(409);
    expect(replayDiff.body.code).toBe('idempotency_payload_mismatch');
  });

  test('settles conflicting attempt when resumable completion_attempts belongs to another idempotency key', async () => {
    const staleStart = new Date('2026-12-02T10:00:00.000Z');
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Pest' },
      rows: [{
        id: 'stg-competing',
        scheduled_service_id: VALID_SVC_ID,
        status: 'committing',
        lease_token: 'lease-competing',
        committing_started_at: staleStart,
        idempotency_key: 'idem-staged',
        payload_json: JSON.stringify({ body: { technicianNotes: 'Staged copy' } }),
        created_at: staleStart,
      }],
    });
    const raiseAlert = jest.fn(async () => ({ id: 'alert-comp' }));
    const commitFn = jest.fn();

    const resOut = await stagedService.sweepDueStagedCompletions({
      knex,
      commitFn,
      statusChecker: async () => ({ state: 'resumable', idempotencyKey: 'idem-competing-device' }),
      raiseAlert,
      now: new Date('2026-12-02T10:03:00.000Z'),
    });
    expect(resOut.recovered).toBe(1);
    expect(commitFn).not.toHaveBeenCalled();
    expect(dbState.rows[0].status).toBe('failed');
    expect(dbState.rows[0].result_status).toBe(409);
    expect(raiseAlert).toHaveBeenCalledTimes(1);
  });

  test('stageServiceCompletion refuses 409 service_completion_pending when service_completion_attempts already holds the visit', async () => {
    const attemptKnex = (table) => ({
      where: () => ({
        whereIn: () => ({
          orderBy: () => ({ first: async () => null }),
          first: async () => (table === 'service_completion_attempts' ? { id: 'att-1', status: 'pending' } : null),
        }),
        first: async () => (table === 'scheduled_services'
          ? { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Pest' }
          : null),
      }),
    });
    const res = await stagedService.stageServiceCompletion({
      knex: attemptKnex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Concurrent stage' },
      idempotencyKey: 'idem-concurrent',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('service_completion_pending');
  });

  test('sweepDueStagedCompletions fails soft when staged_service_completions table does not exist (42P01)', async () => {
    const missingTableKnex = () => ({
      where: () => ({
        where: () => ({
          select: async () => { throw Object.assign(new Error('relation does not exist'), { code: '42P01' }); },
        }),
      }),
    });
    await expect(stagedService.sweepDueStagedCompletions({ knex: missingTableKnex })).resolves.toEqual({
      recovered: 0, claimed: 0, committed: 0, failed: 0,
    });
  });

  test('keeps cancelled idempotency keys terminal (409 stage_cancelled) and checks locked technician assignment (403)', async () => {
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Pest' },
      rows: [{
        id: 'stg-cancelled',
        scheduled_service_id: VALID_SVC_ID,
        service_line: 'pest',
        status: 'cancelled',
        send_after: new Date('2026-12-02T10:00:00.000Z'),
        idempotency_key: 'k-dead',
        payload_json: JSON.stringify({ body: { technicianNotes: 'Done' } }),
        created_at: new Date('2026-12-02T09:59:00.000Z'),
      }],
    });

    const cancelledReplay = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Done' },
      idempotencyKey: 'k-dead',
    });
    expect(cancelledReplay.status).toBe(409);
    expect(cancelledReplay.body.code).toBe('stage_cancelled');
    expect(dbState.rows).toHaveLength(1);
    const cancelledLookup = await stagedService.findCancelledStageByKey({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      idempotencyKey: 'k-dead',
    });
    expect(cancelledLookup?.id).toBe('stg-cancelled');

    const reassigned = await stagedService.stageServiceCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-other' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Done' },
      idempotencyKey: 'k-fresh',
    });
    expect(reassigned.status).toBe(403);
    expect(reassigned.body.code).toBe('service_not_assigned');
  });

  test('verifyCommittingStageLease and flushStagedCompletion enforce stagedCommit lease fencing', async () => {
    const { knex, dbState } = buildMemoryKnex({
      service: { id: VALID_SVC_ID, status: 'confirmed', technician_id: 'tech-1', service_type: 'Pest' },
      rows: [{
        id: 'stg-lease',
        scheduled_service_id: VALID_SVC_ID,
        service_line: 'pest',
        status: 'pending',
        send_after: new Date('2026-12-02T10:00:00.000Z'),
        idempotency_key: 'k-lease',
        payload_json: JSON.stringify({ body: { technicianNotes: 'Done' } }),
        created_at: new Date('2026-12-02T09:59:00.000Z'),
      }],
    });

    expect(await stagedService.verifyCommittingStageLease({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      stageId: 'stg-lease',
      leaseToken: 'anything',
    })).toBe(false);

    const raiseAlert = jest.fn(async () => ({ id: 'alert-lease' }));
    let seenStagedCommit = null;
    const flushRes = await stagedService.flushStagedCompletion({
      knex,
      scheduledServiceId: VALID_SVC_ID,
      stageId: 'stg-lease',
      raiseAlert,
      commitFn: async (input) => {
        seenStagedCommit = input.stagedCommit;
        expect(await stagedService.verifyCommittingStageLease({
          knex,
          scheduledServiceId: VALID_SVC_ID,
          stageId: input.stagedCommit.stageId,
          leaseToken: input.stagedCommit.leaseToken,
        })).toBe(true);
        expect(await stagedService.verifyCommittingStageLease({
          knex,
          scheduledServiceId: VALID_SVC_ID,
          stageId: input.stagedCommit.stageId,
          leaseToken: 'wrong-lease',
        })).toBe(false);
        return { status: 409, body: { code: 'lease_lost', error: 'This held closeout is no longer active.' } };
      },
    });

    expect(seenStagedCommit).toEqual({ stageId: 'stg-lease', leaseToken: expect.any(String) });
    expect(flushRes.status).toBe(409);
    expect(flushRes.body.code).toBe('lease_lost');
    expect(raiseAlert).not.toHaveBeenCalled();
    expect(dbState.rows[0].status).toBe('committing');
  });

  test('stageServiceCompletion delegates same-key retries of pre-staging direct attempts to commitFn while blocking other keys', async () => {
    const preStagingKnex = (table) => ({
      where: () => ({
        whereIn: () => ({
          orderBy: () => ({ first: async () => null }),
          first: async () => (table === 'service_completion_attempts'
            ? { id: 'att-direct', status: 'side_effects_pending', idempotency_key: 'k-direct-resume' }
            : null),
        }),
        first: async () => (table === 'scheduled_services'
          ? { id: VALID_SVC_ID, status: 'completed', technician_id: 'tech-1', service_type: 'Pest' }
          : null),
      }),
    });
    const commitFn = jest.fn(async ({ idempotencyKey }) => ({
      status: 200,
      body: { success: true, serviceRecordId: 'rec-direct', resumedKey: idempotencyKey },
    }));

    const resumed = await stagedService.stageServiceCompletion({
      knex: preStagingKnex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Retry pre-staging visit' },
      idempotencyKey: 'k-direct-resume',
      commitFn,
    });
    expect(commitFn).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: VALID_SVC_ID,
      idempotencyKey: 'k-direct-resume',
    }));
    expect(resumed.status).toBe(200);
    expect(resumed.body.replayed).toBe(true);
    expect(resumed.body.staged).toMatchObject({
      status: 'committed',
      idempotencyKey: 'k-direct-resume',
      serviceRecordId: 'rec-direct',
      resultStatus: 200,
      result: { success: true, serviceRecordId: 'rec-direct', resumedKey: 'k-direct-resume' },
    });

    const competing = await stagedService.stageServiceCompletion({
      knex: preStagingKnex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Different key on completed service' },
      idempotencyKey: 'k-other-device',
      commitFn,
    });
    expect(competing.status).toBe(409);
    expect(competing.body.code).toBe('service_already_completed');
  });

  test('stageServiceCompletion locks the scheduled_services row FOR UPDATE inside its transaction', async () => {
    const forUpdateMock = jest.fn();
    const lockCheckKnex = (table) => {
      if (table === 'scheduled_services') {
        const q = {
          where: () => q,
          forUpdate: () => { forUpdateMock(); return q; },
          first: async () => ({ id: VALID_SVC_ID, status: 'on_site', technician_id: 'tech-1', service_type: 'Pest' }),
        };
        return q;
      }
      const q = {
        where: () => q,
        whereIn: () => q,
        orderBy: () => q,
        first: async () => null,
        insert: () => ({ returning: async () => [{ id: VALID_STAGE_ID, scheduled_service_id: VALID_SVC_ID, service_line: 'pest', status: 'pending', idempotency_key: 'k-lock', captured_completed_at: new Date(), send_after: new Date(), payload_json: '{}' }] }),
      };
      return q;
    };
    const res = await stagedService.stageServiceCompletion({
      knex: lockCheckKnex,
      scheduledServiceId: VALID_SVC_ID,
      actor: { techRole: 'technician', technicianId: 'tech-1' },
      serviceLine: 'pest',
      body: { technicianNotes: 'Done' },
      idempotencyKey: 'k-lock',
    });
    expect(res.status).toBe(201);
    expect(forUpdateMock).toHaveBeenCalledTimes(1);
  });

  test('findActiveCompletionVisits skips querying staged_service_completions when the table does not exist (no aborted-tx 42P01)', async () => {
    const queriedTables = [];
    const conn = (table) => {
      queriedTables.push(table);
      const q = {
        whereIn: () => q,
        whereNotNull: () => q,
        select: async () => (table === 'service_completion_attempts' ? [{ service_id: VALID_SVC_ID }] : []),
      };
      return q;
    };
    conn.schema = {
      hasTable: async (name) => name === 'service_completion_attempts',
    };
    const active = await stagedService.findActiveCompletionVisits(conn, [VALID_SVC_ID]);
    expect(active.has(VALID_SVC_ID)).toBe(true);
    expect(queriedTables).not.toContain('staged_service_completions');
    expect(queriedTables).toContain('service_completion_attempts');
  });

  test('findActiveCompletionVisits treats a linked service_records row without an attempt as active/completed', async () => {
    const conn = (table) => {
      const q = {
        whereIn: () => q,
        whereNotNull: () => q,
        select: async () => (table === 'service_records' ? [{ scheduled_service_id: VALID_SVC_ID }] : []),
      };
      return q;
    };
    conn.schema = { hasTable: async () => true };
    const active = await stagedService.findActiveCompletionVisits(conn, [VALID_SVC_ID]);
    expect(active.has(VALID_SVC_ID)).toBe(true);
  });
});
