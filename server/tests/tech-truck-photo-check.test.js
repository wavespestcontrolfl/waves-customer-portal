const http = require('http');
const express = require('express');
const sharp = require('sharp');

function sendReq(app, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = body != null ? JSON.stringify(body) : null;
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          server.close(() => {
            let parsed = null;
            try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
            resolve({ status: res.statusCode, body: parsed });
          });
        });
      });
      req.on('error', (err) => server.close(() => reject(err)));
      if (payload) req.write(payload);
      req.end();
    });
  });
}

const mockDispatchWithFallback = jest.fn();
const mockUploadFunnelPhotoToS3 = jest.fn();
const mockGetPhotoBase64 = jest.fn();
const mockGetViewUrl = jest.fn();
const mockTruckForTechnician = jest.fn();
const mockNotifyAdmin = jest.fn();
const mockCloseAdminAlertKeys = jest.fn();

jest.mock('../services/llm/call', () => ({
  dispatchWithFallback: (...args) => mockDispatchWithFallback(...args),
}));
jest.mock('../utils/funnel-photos', () => ({
  uploadFunnelPhotoToS3: (...args) => mockUploadFunnelPhotoToS3(...args),
}));
jest.mock('../services/photos', () => ({
  getPhotoBase64: (...args) => mockGetPhotoBase64(...args),
  getViewUrl: (...args) => mockGetViewUrl(...args),
}));
jest.mock('../services/truck-kit', () => ({
  truckForTechnician: (...args) => mockTruckForTechnician(...args),
}));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: (...args) => mockNotifyAdmin(...args),
}));
jest.mock('../services/admin-alert-episodes', () => ({
  closeAdminAlertKeys: (...args) => mockCloseAdminAlertKeys(...args),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = req.headers['x-test-tech-id'] || '11111111-1111-4111-8111-111111111111';
    req.user = { id: req.technicianId, role: req.headers['x-test-role'] || 'technician' };
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })),
}));

const MODELS = require('../config/models');
const svc = require('../services/tech-truck-photo-check');
const techRouter = require('../routes/tech-truck-photo-check');
const adminRouter = require('../routes/admin-tech-truck-photo-check');

const TECH_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const VEHICLE_ID = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2027-02-12T22:00:00Z'); // Friday Feb 12, 2027 5:00 PM ET

async function makeDistinctJpeg(seed) {
  const r = (seed * 37) % 255;
  const g = (seed * 73) % 255;
  const b = (seed * 131) % 255;
  const buf = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r, g, b } },
  }).jpeg({ quality: 90 }).toBuffer();
  return buf.toString('base64');
}

async function buildSevenPhotos(seedOffset = 1, now = NOW, overrides = {}) {
  const out = [];
  for (let i = 0; i < svc.PHOTO_SLOTS.length; i += 1) {
    const label = svc.PHOTO_SLOTS[i];
    const data = await makeDistinctJpeg(seedOffset * 10 + i + 1);
    out.push({
      label,
      data,
      mimeType: 'image/jpeg',
      captureSource: 'in_app_camera',
      capturedAt: new Date(now.getTime() - 60 * 1000).toISOString(),
      location: { latitude: 27.3364, longitude: -82.5307, accuracyMeters: 12 },
      ...(overrides[label] || {}),
    });
  }
  return out;
}

function makeModelPass(slots = svc.PHOTO_SLOTS, overrides = {}) {
  const photos = slots.map((label) => ({
    label,
    result: 'pass',
    severity: null,
    reason: '',
    reused_from_previous: false,
    reported_defect_seen: null,
    ...(overrides[label] || {}),
  }));
  const hasFail = photos.some((p) => p.result === 'fail' || p.reused_from_previous);
  const hasRetake = photos.some((p) => p.result === 'retake');
  return {
    ok: true,
    model: 'gemini-4-carbon',
    servedModel: 'gemini-4-carbon',
    json: {
      photos,
      truck_result: hasFail ? 'fail' : (hasRetake ? 'retake_needed' : 'pass'),
      other_observations: [],
    },
  };
}

/** Lightweight in-memory Knex mock supporting the queries used by tech-truck-photo-check. */
function makeFakeDb({ checks = [], defects = [] } = {}) {
  const state = {
    checks: checks.map((c) => ({ ...c })),
    defects: defects.map((d) => ({ ...d })),
    technicians: [{ id: TECH_ID, name: 'Jordan Vega', active: true }],
    vehicles: [{ id: VEHICLE_ID, name: 'Ford Transit', asset_tag: 'T-02' }],
    claims: [],
  };
  const tableRows = (baseTable) => (baseTable === 'tech_truck_photo_claims' ? state.claims : state.checks);

  function makeQuery(tableName) {
    const baseTable = String(tableName).split(/\s+as\s+/i)[0];
    const filters = [];
    const customPreds = [];
    let orderCol = null;
    let orderDir = 'asc';
    let limitN = null;

    const applyFilters = (rows) => rows.filter((row) => {
      for (const f of filters) {
        const val = row[f.col];
        if (f.op === '=' && val !== f.val) return false;
        if (f.op === '<' && f.val instanceof Date && !(new Date(val).getTime() < f.val.getTime())) return false;
        if (f.op === '<' && !(f.val instanceof Date) && !(String(val) < String(f.val))) return false;
        if (f.op === '>=' && !(String(val) >= String(f.val))) return false;
        if (f.op === '<=' && !(String(val) <= String(f.val))) return false;
        if (f.op === 'isNull' && val != null) return false;
        if (f.op === 'notNull' && val == null) return false;
        if (f.op === 'in' && !f.val.includes(val)) return false;
        if (f.op === 'notIn' && f.val.includes(val)) return false;
      }
      for (const pred of customPreds) if (!pred(row)) return false;
      return true;
    });

    const getSource = () => {
      if (baseTable === 'technicians') return state.technicians;
      if (baseTable === 'maintenance_alerts') return state.defects;
      if (baseTable === 'tech_truck_photo_claims') return state.claims;
      if (baseTable === 'tech_truck_photo_checks') {
        return state.checks.map((c) => {
          const tech = state.technicians.find((t) => t.id === c.technician_id) || {};
          const veh = state.vehicles.find((v) => v.id === c.vehicle_id) || {};
          return {
            ...c,
            tech_name: tech.name,
            vehicle_name: veh.name,
            vehicle_asset_tag: veh.asset_tag,
          };
        });
      }
      return [];
    };

    const runSelect = () => {
      let rows = applyFilters(getSource());
      if (orderCol) {
        const col = orderCol.replace(/^[a-z]+\./, '');
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return orderDir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      if (limitN != null) rows = rows.slice(0, limitN);
      return rows;
    };

    const q = {
      join() { return q; },
      where(colOrObj, opOrVal, maybeVal) {
        if (typeof colOrObj === 'object') {
          for (const [k, v] of Object.entries(colOrObj)) filters.push({ col: k.replace(/^[a-z]+\./, ''), op: '=', val: v });
        } else if (maybeVal !== undefined) {
          filters.push({ col: colOrObj.replace(/^[a-z]+\./, ''), op: opOrVal, val: maybeVal });
        } else {
          filters.push({ col: colOrObj.replace(/^[a-z]+\./, ''), op: '=', val: opOrVal });
        }
        return q;
      },
      andWhere(colOrFn, op, val) {
        if (typeof colOrFn === 'function') {
          // Flagged queue filter or vehicle defect filter
          if (baseTable === 'tech_truck_photo_checks') {
            customPreds.push((r) => Boolean(r.reused_detected) || r.disagreed_at != null);
          }
          return q;
        }
        return q.where(colOrFn, op, val);
      },
      whereNull(col) { filters.push({ col: col.replace(/^[a-z]+\./, ''), op: 'isNull' }); return q; },
      whereNotNull(col) { filters.push({ col: col.replace(/^[a-z]+\./, ''), op: 'notNull' }); return q; },
      whereNotIn(col, vals) { filters.push({ col: col.replace(/^[a-z]+\./, ''), op: 'notIn', val: vals }); return q; },
      whereIn(col, vals) { filters.push({ col: col.replace(/^[a-z]+\./, ''), op: 'in', val: vals }); return q; },
      orderBy(col, dir = 'asc') { orderCol = col; orderDir = dir; return q; },
      limit(n) { limitN = n; return q; },
      select() { return Promise.resolve(runSelect()); },
      first() { return Promise.resolve(runSelect()[0]); },
      insert(row) {
        const stored = { ...row };
        if (baseTable === 'tech_truck_photo_checks') {
          const dup = state.checks.find((c) => c.technician_id === stored.technician_id && c.payday_date === stored.payday_date);
          if (dup) {
            const err = new Error('duplicate key');
            err.code = '23505';
            return { returning: () => Promise.reject(err) };
          }
          state.checks.push(stored);
        }
        if (baseTable === 'tech_truck_photo_claims') {
          const taken = state.claims.some((c) => c.claim_key === stored.claim_key);
          if (!taken) state.claims.push(stored);
          const out = taken ? [] : [{ claim_key: stored.claim_key }];
          return { onConflict: () => ({ ignore: () => ({ returning: () => Promise.resolve(out) }) }) };
        }
        return { returning: () => Promise.resolve([stored]) };
      },
      del() {
        const rows = tableRows(baseTable);
        const matched = new Set(applyFilters(rows));
        const keep = rows.filter((r) => !matched.has(r));
        rows.length = 0;
        rows.push(...keep);
        return Promise.resolve(matched.size);
      },
      update(patch) {
        const matched = applyFilters(tableRows(baseTable));
        const updated = [];
        for (const row of matched) {
          Object.assign(row, patch);
          updated.push({ ...row });
        }
        return {
          returning: () => Promise.resolve(updated),
          then: (res, rej) => Promise.resolve(updated.length).then(res, rej),
        };
      },
      then(res, rej) { return Promise.resolve(runSelect()).then(res, rej); },
    };
    return q;
  }

  const conn = (table) => makeQuery(table);
  conn.state = state;
  return conn;
}

describe('Automated Payday Truck Photo Check (Scorecard v2 PR 4)', () => {
  const prevGate = process.env.GATE_TECH_TRUCK_PHOTO_CHECK;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TECH_TRUCK_PHOTO_CHECK = 'true';
    mockTruckForTechnician.mockResolvedValue({ id: VEHICLE_ID, name: 'Ford Transit', asset_tag: 'T-02' });
    mockUploadFunnelPhotoToS3.mockImplementation(async ({ keyPrefix }) => `photos/${keyPrefix}.jpg`);
    mockGetPhotoBase64.mockResolvedValue({ data: 'cHJldg==', mimeType: 'image/jpeg' });
    mockGetViewUrl.mockImplementation(async (key) => `https://s3.example/${key}`);
    mockNotifyAdmin.mockResolvedValue({ id: 'alert-1' });
    mockCloseAdminAlertKeys.mockResolvedValue(1);
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_TECH_TRUCK_PHOTO_CHECK;
    else process.env.GATE_TECH_TRUCK_PHOTO_CHECK = prevGate;
  });

  test('routes stay dark (404 { enabled: false }) when GATE_TECH_TRUCK_PHOTO_CHECK is off, with zero vision calls', async () => {
    delete process.env.GATE_TECH_TRUCK_PHOTO_CHECK;
    const app = express();
    app.use(express.json());
    app.use('/api/tech/truck-photo-check', techRouter);

    const statusRes = await sendReq(app, 'GET', '/api/tech/truck-photo-check/status');
    expect(statusRes.status).toBe(404);
    expect(statusRes.body).toMatchObject({ enabled: false });

    const submitRes = await sendReq(app, 'POST', '/api/tech/truck-photo-check', { body: { photos: [] } });
    expect(submitRes.status).toBe(404);
    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
  });

  test('admin review route enforces requireAdmin (403 for technician)', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/tech-truck-photo-checks', adminRouter);

    const res = await sendReq(app, 'GET', '/api/admin/tech-truck-photo-checks/queue', {
      headers: { 'x-test-role': 'technician' },
    });
    expect(res.status).toBe(403);
  });

  test('rejects gallery uploads, stale timestamps, wrong count, and duplicate bytes across angles', async () => {
    const conn = makeFakeDb();
    const gallery = await buildSevenPhotos(1, NOW, { front: { captureSource: 'photo_library' } });
    await expect(svc.submitPaydayTruckPhotos(TECH_ID, { paydayDate: '2027-02-12', photos: gallery }, { now: NOW }, conn))
      .rejects.toMatchObject({ statusCode: 400, code: 'CAMERA_ONLY' });

    const stale = await buildSevenPhotos(1, NOW, { cab: { capturedAt: new Date(NOW.getTime() - 45 * 60 * 1000).toISOString() } });
    await expect(svc.submitPaydayTruckPhotos(TECH_ID, { paydayDate: '2027-02-12', photos: stale }, { now: NOW }, conn))
      .rejects.toMatchObject({ statusCode: 400, code: 'STALE_PHOTO' });

    const dup = await buildSevenPhotos(1, NOW);
    dup[1].data = dup[0].data;
    await expect(svc.submitPaydayTruckPhotos(TECH_ID, { paydayDate: '2027-02-12', photos: dup }, { now: NOW }, conn))
      .rejects.toMatchObject({ statusCode: 400, code: 'DUPLICATE_SLOT_PHOTO' });

    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
  });

  test('server owns the payday: most recent Friday (ET), rejects any other paydayDate with zero vision calls', async () => {
    expect(svc.resolveEligiblePayday(new Date('2027-02-12T22:00:00Z'))).toBe('2027-02-12'); // Fri
    expect(svc.resolveEligiblePayday(new Date('2027-02-13T15:00:00Z'))).toBe('2027-02-12'); // Sat
    expect(svc.resolveEligiblePayday(new Date('2027-02-15T15:00:00Z'))).toBe('2027-02-12'); // Mon
    expect(svc.resolveEligiblePayday(new Date('2027-02-18T15:00:00Z'))).toBe('2027-02-12'); // Thu
    expect(svc.resolveEligiblePayday(new Date('2027-02-19T15:00:00Z'))).toBe('2027-02-19'); // next Fri

    const conn = makeFakeDb();
    const photos = await buildSevenPhotos(1, NOW);
    for (const paydayDate of ['2027-02-05', '2027-02-10', '2027-01-15']) {
      await expect(svc.submitPaydayTruckPhotos(TECH_ID, { paydayDate, photos }, { now: NOW }, conn))
        .rejects.toMatchObject({ statusCode: 409, code: 'PAYDAY_NOT_OPEN' });
    }
    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
    expect(conn.state.checks).toHaveLength(0);
  });

  test('photo storage failure is retryable (503), writes no check row, and spends no vision call', async () => {
    const conn = makeFakeDb();
    mockUploadFunnelPhotoToS3.mockResolvedValueOnce(null);
    const photos = await buildSevenPhotos(1, NOW);
    await expect(svc.submitPaydayTruckPhotos(TECH_ID, { photos }, { now: NOW }, conn))
      .rejects.toMatchObject({ statusCode: 503, code: 'PHOTO_STORAGE_FAILED' });
    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
    expect(conn.state.checks).toHaveLength(0);
  });

  test('truck_photo_check bell category rings by default and stays owner-silenceable', () => {
    const policy = jest.requireActual('../services/notification-bell-policy');
    expect(policy.DEFAULT_ON_CATEGORIES.has('truck_photo_check')).toBe(true);
    expect(policy.OVERRIDABLE_CATEGORY_SET.has('truck_photo_check')).toBe(true);
  });

  test('passing payday check uses Gemini 4 Carbon policy with previous photos + open_defects and never rings owner', async () => {
    const conn = makeFakeDb({
      defects: [{ title: 'Cracked passenger mirror', description: 'Waiting on part. Est. cost: $45.00.', equipment_name: 'Ford Transit', status: 'new', alert_type: 'condition_low' },
        { title: 'OVERDUE: Tire Rotation', description: 'Due at 30,000 miles.', equipment_name: 'Ford Transit', status: 'new', alert_type: 'maintenance_overdue' }],
    });
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass());

    const photos1 = await buildSevenPhotos(1, new Date('2027-02-05T22:00:00Z'));
    const first = await svc.submitPaydayTruckPhotos(
      TECH_ID,
      { paydayDate: '2027-02-05', photos: photos1 },
      { now: new Date('2027-02-05T22:00:00Z') },
      conn,
    );
    expect(first.effectiveResult).toBe('pass');
    expect(first.modelName).toBe('gemini-4-carbon');
    expect(first.promptVersion).toBe('truck-photo-v1');
    expect(mockNotifyAdmin).not.toHaveBeenCalled();

    // Second payday sends 7 new + 7 previous_* images and open_defects
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass());
    const photos2 = await buildSevenPhotos(2, NOW);
    const second = await svc.submitPaydayTruckPhotos(
      TECH_ID,
      { paydayDate: '2027-02-12', photos: photos2 },
      { now: NOW },
      conn,
    );
    expect(second.effectiveResult).toBe('pass');
    expect(second.previousCheckId).toBe(first.id);
    expect(mockDispatchWithFallback).toHaveBeenCalledTimes(2);
    const [policyArg, payloadArg] = mockDispatchWithFallback.mock.calls[1];
    expect(policyArg).toBe(MODELS.TEXT_POLICIES.truckPhotoCheck);
    expect(policyArg.primary.model).toBe('gemini-4-carbon');
    expect(policyArg.fallback.model).toBe(MODELS.VISION);
    expect(payloadArg.images).toHaveLength(14);
    expect(payloadArg.images.map((i) => i.label)).toEqual([
      ...svc.PHOTO_SLOTS,
      ...svc.PHOTO_SLOTS.map((s) => `previous_${s}`),
    ]);
    expect(payloadArg.text).toContain('Cracked passenger mirror (Waiting on part.)');
    // A service reminder is not a defect on the truck.
    expect(payloadArg.text).not.toContain('Tire Rotation');
    // The technician reads the model's answer: no alert cost goes into the prompt.
    expect(payloadArg.text).not.toContain('$');
    expect(payloadArg.laneId).toBe('truck_photo_check');
    expect(payloadArg.promptVersion).toBe('truck-photo-v1');
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  test('deterministic SHA-256 reuse fails BEFORE calling AI and rings the owner bell (passes composeAdminAlert)', async () => {
    const conn = makeFakeDb();
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass());
    const week1Photos = await buildSevenPhotos(1, new Date('2027-02-05T22:00:00Z'));
    await svc.submitPaydayTruckPhotos(
      TECH_ID,
      { paydayDate: '2027-02-05', photos: week1Photos },
      { now: new Date('2027-02-05T22:00:00Z') },
      conn,
    );

    mockDispatchWithFallback.mockClear();
    const week2Photos = await buildSevenPhotos(2, NOW);
    // Reuse week 1's front photo verbatim
    week2Photos[0].data = week1Photos[0].data;

    const result = await svc.submitPaydayTruckPhotos(
      TECH_ID,
      { paydayDate: '2027-02-12', photos: week2Photos },
      { now: NOW },
      conn,
    );
    expect(result.effectiveResult).toBe('fail');
    expect(result.reusedDetected).toBe(true);
    expect(result.modelName).toBe('deterministic-hash');
    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    const [category, headline, why, opts] = mockNotifyAdmin.mock.calls[0];
    expect(category).toBe('truck_photo_check');
    expect(headline).toBe('Inventory — review a reused truck check photo');
    expect(why).toContain('Jordan Vega');
    expect(opts.dedupeKey).toBe(`truck-photo-check:${result.id}`);
    expect(opts.metadata.subject).toEqual({ type: 'equipment', id: VEHICLE_ID });
    expect(opts.metadata.doneWhen).toBe('truck_photo_reviewed');
    // The alert opens the tab that holds the flagged check and its two decision buttons.
    expect(opts.link).toBe('/admin/timetracking?tab=scoreboard-preview');
  });

  test('single-photo retake sends ONLY retaken slot + previous slot, converts second retake to fail, and enforces 24h deadline', async () => {
    const conn = makeFakeDb();
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass());
    await svc.submitPaydayTruckPhotos(
      TECH_ID,
      { paydayDate: '2027-02-05', photos: await buildSevenPhotos(1, new Date('2027-02-05T22:00:00Z')) },
      { now: new Date('2027-02-05T22:00:00Z') },
      conn,
    );

    // Payday 2: cargo photo too dark -> retake_needed
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass(svc.PHOTO_SLOTS, {
      cargo: { result: 'retake', severity: null, reason: 'Cargo bay is too dark to inspect.' },
    }));
    const check = await svc.submitPaydayTruckPhotos(
      TECH_ID,
      { paydayDate: '2027-02-12', photos: await buildSevenPhotos(2, NOW) },
      { now: NOW },
      conn,
    );
    expect(check.effectiveResult).toBe('retake_needed');
    expect(check.retakeSlots).toEqual(['cargo']);
    expect(mockNotifyAdmin).not.toHaveBeenCalled();

    // Retake within 24h sends ONLY cargo + previous_cargo (2 images total, cost guard)
    const retakeTime = new Date(NOW.getTime() + 2 * 60 * 60 * 1000);
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass(['cargo'], {
      cargo: { result: 'retake', severity: null, reason: 'Still blurry.' },
    }));
    const retaken = await svc.submitTruckPhotoRetake(
      TECH_ID,
      check.id,
      {
        photos: [{
          label: 'cargo',
          data: await makeDistinctJpeg(99),
          mimeType: 'image/jpeg',
          captureSource: 'in_app_camera',
          capturedAt: new Date(retakeTime.getTime() - 30 * 1000).toISOString(),
        }],
      },
      { now: retakeTime },
      conn,
    );

    const lastCall = mockDispatchWithFallback.mock.calls[mockDispatchWithFallback.mock.calls.length - 1];
    expect(lastCall[1].images.map((i) => i.label)).toEqual(['cargo', 'previous_cargo']);
    // Second retake automatically counts as fail
    expect(retaken.effectiveResult).toBe('fail');
    expect(retaken.retakeUsed).toBe(true);
    expect(retaken.photos.find((p) => p.label === 'cargo').result).toBe('fail');

    // A second retake attempt is refused
    await expect(svc.submitTruckPhotoRetake(TECH_ID, check.id, { photos: [] }, { now: retakeTime }, conn))
      .rejects.toMatchObject({ statusCode: 409, code: 'RETAKE_NOT_ALLOWED' });
  });

  test('normal fail does not ring owner until tech taps "I disagree", then owner review overrides to pass and closes bell', async () => {
    const conn = makeFakeDb();
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass(svc.PHOTO_SLOTS, {
      cab: { result: 'fail', severity: 'cleanliness', reason: 'Two fast-food bags on the passenger floor.' },
    }));
    const failed = await svc.submitPaydayTruckPhotos(
      TECH_ID,
      { paydayDate: '2027-02-12', photos: await buildSevenPhotos(3, NOW) },
      { now: NOW },
      conn,
    );
    expect(failed.effectiveResult).toBe('fail');
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
    expect(await svc.listTruckPhotoReviewQueue(conn)).toHaveLength(0);

    // Technician taps "I disagree" on cab -> rings owner bell & enters queue with ONLY cab photo
    const disagreed = await svc.disagreeWithTruckPhotoCheck(
      TECH_ID,
      failed.id,
      { slots: ['cab'], note: 'That was my rain jacket folded on the seat.' },
      { now: NOW },
      conn,
    );
    expect(disagreed.disagreedSlots).toEqual(['cab']);
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    expect(mockNotifyAdmin.mock.calls[0][1]).toBe('Inventory — review a truck photo check appeal');

    const queue = await svc.listTruckPhotoReviewQueue(conn);
    expect(queue).toHaveLength(1);
    expect(queue[0].flaggedPhotos).toHaveLength(1);
    expect(queue[0].flaggedPhotos[0].label).toBe('cab');
    expect(queue[0].flaggedPhotos[0].viewUrl).toContain('truck_photo_cab');

    // Owner overrides to pass -> effectiveResult flips to pass, queue clears, bell closes
    const resolved = await svc.resolveTruckPhotoReview(
      failed.id,
      { decision: 'overridden_pass', note: 'Confirmed rain jacket, cab is clean.' },
      { actorId: ADMIN_ID, now: NOW },
      conn,
    );
    expect(resolved.effectiveResult).toBe('pass');
    expect(resolved.ownerDecision).toBe('overridden_pass');
    expect(await svc.listTruckPhotoReviewQueue(conn)).toHaveLength(0);
    expect(mockCloseAdminAlertKeys).toHaveBeenCalledWith(
      conn,
      [`truck-photo-check:${failed.id}`],
      'truck_photo_reviewed',
      expect.any(Object),
    );
  });

  test('overlapping submissions and retakes claim first: one vision call, the other gets CHECK_IN_PROGRESS, claim released after', async () => {
    const conn = makeFakeDb();
    let releaseVision;
    mockDispatchWithFallback.mockImplementationOnce(() => new Promise((resolve) => { releaseVision = () => resolve(makeModelPass(svc.PHOTO_SLOTS, {
      cargo: { result: 'retake', severity: null, reason: 'Cargo bay is too dark to inspect.' },
    })); }));
    const photos = await buildSevenPhotos(4, NOW);
    const first = svc.submitPaydayTruckPhotos(TECH_ID, { photos }, { now: NOW }, conn);
    await new Promise((r) => setImmediate(r));
    await expect(svc.submitPaydayTruckPhotos(TECH_ID, { photos }, { now: NOW }, conn))
      .rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_PROGRESS' });
    for (let i = 0; i < 500 && !releaseVision; i += 1) await new Promise((r) => setTimeout(r, 10));
    releaseVision();
    const check = await first;
    expect(mockDispatchWithFallback).toHaveBeenCalledTimes(1);
    expect(conn.state.claims).toHaveLength(0);

    const retakeTime = new Date(NOW.getTime() + 60 * 60 * 1000);
    const retakeBody = async (seed) => ({ photos: [{
      label: 'cargo', data: await makeDistinctJpeg(seed), mimeType: 'image/jpeg',
      captureSource: 'in_app_camera', capturedAt: new Date(retakeTime.getTime() - 30 * 1000).toISOString(),
    }] });
    let releaseRetake;
    mockDispatchWithFallback.mockImplementationOnce(() => new Promise((resolve) => { releaseRetake = () => resolve(makeModelPass(['cargo'])); }));
    const r1 = svc.submitTruckPhotoRetake(TECH_ID, check.id, await retakeBody(70), { now: retakeTime }, conn);
    await new Promise((r) => setImmediate(r));
    await expect(svc.submitTruckPhotoRetake(TECH_ID, check.id, await retakeBody(71), { now: retakeTime }, conn))
      .rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_PROGRESS' });
    for (let i = 0; i < 500 && !releaseRetake; i += 1) await new Promise((r) => setTimeout(r, 10));
    releaseRetake();
    expect((await r1).effectiveResult).toBe('pass');
    expect(mockDispatchWithFallback).toHaveBeenCalledTimes(2);
    expect(conn.state.claims).toHaveLength(0);
  });

  test('a failed attempt releases its claim so the tech can retry; a stale claim is taken over', async () => {
    const conn = makeFakeDb();
    mockUploadFunnelPhotoToS3.mockResolvedValueOnce(null);
    const photos = await buildSevenPhotos(5, NOW);
    await expect(svc.submitPaydayTruckPhotos(TECH_ID, { photos }, { now: NOW }, conn))
      .rejects.toMatchObject({ code: 'PHOTO_STORAGE_FAILED' });
    expect(conn.state.claims).toHaveLength(0);

    conn.state.claims.push({ claim_key: `submit:${TECH_ID}:2027-02-12`, claimed_at: new Date(NOW.getTime() - 11 * 60 * 1000) });
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass());
    const ok = await svc.submitPaydayTruckPhotos(TECH_ID, { photos }, { now: NOW }, conn);
    expect(ok.effectiveResult).toBe('pass');
    expect(conn.state.claims).toHaveLength(0);
  });

  test('retake is refused (no vision call) when the tech was moved to another truck', async () => {
    const conn = makeFakeDb();
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass(svc.PHOTO_SLOTS, {
      cargo: { result: 'retake', severity: null, reason: 'Cargo bay is too dark to inspect.' },
    }));
    const check = await svc.submitPaydayTruckPhotos(TECH_ID, { photos: await buildSevenPhotos(6, NOW) }, { now: NOW }, conn);
    const OTHER_VEHICLE = '99999999-9999-4999-8999-999999999999';
    mockTruckForTechnician.mockResolvedValue({ id: OTHER_VEHICLE, name: 'Ford F-150', asset_tag: 'T-03' });
    const retakeTime = new Date(NOW.getTime() + 60 * 60 * 1000);
    await expect(svc.submitTruckPhotoRetake(TECH_ID, check.id, { photos: [{
      label: 'cargo', data: await makeDistinctJpeg(72), mimeType: 'image/jpeg',
      captureSource: 'in_app_camera', capturedAt: new Date(retakeTime.getTime() - 30 * 1000).toISOString(),
    }] }, { now: retakeTime }, conn)).rejects.toMatchObject({ statusCode: 409, code: 'VEHICLE_CHANGED' });
    expect(mockDispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('a missed 24h retake (scored as fail) can be appealed on its retake angles and resolved by the owner', async () => {
    const conn = makeFakeDb();
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass(svc.PHOTO_SLOTS, {
      cargo: { result: 'retake', severity: null, reason: 'Cargo bay is too dark to inspect.' },
    }));
    const check = await svc.submitPaydayTruckPhotos(TECH_ID, { photos: await buildSevenPhotos(7, NOW) }, { now: NOW }, conn);
    const late = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
    const disagreed = await svc.disagreeWithTruckPhotoCheck(TECH_ID, check.id, { note: 'Was on a callback all day.' }, { now: late }, conn);
    expect(disagreed.effectiveResult).toBe('fail');
    expect(disagreed.disagreedSlots).toEqual(['cargo']);
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    expect(await svc.listTruckPhotoReviewQueue(conn)).toHaveLength(1);
    const resolved = await svc.resolveTruckPhotoReview(check.id, { decision: 'overridden_pass' }, { actorId: ADMIN_ID, now: late }, conn);
    expect(resolved.effectiveResult).toBe('pass');

    // Inside the window it still asks for the retake instead of an appeal
    const conn2 = makeFakeDb();
    mockDispatchWithFallback.mockResolvedValueOnce(makeModelPass(svc.PHOTO_SLOTS, {
      cargo: { result: 'retake', severity: null, reason: 'Too dark.' },
    }));
    const open = await svc.submitPaydayTruckPhotos(TECH_ID, { photos: await buildSevenPhotos(8, NOW) }, { now: NOW }, conn2);
    await expect(svc.disagreeWithTruckPhotoCheck(TECH_ID, open.id, {}, { now: NOW }, conn2))
      .rejects.toMatchObject({ statusCode: 409, code: 'NOT_FAILED' });
  });

  test('readTruckPhotoMonthlyScore returns owner_missing when gate is dark, and scores passed/finalized when live', async () => {
    const conn = makeFakeDb({
      checks: [
        { id: 'c1', technician_id: TECH_ID, vehicle_id: VEHICLE_ID, payday_date: '2027-02-05', effective_result: 'pass', reused_detected: false },
        { id: 'c2', technician_id: TECH_ID, vehicle_id: VEHICLE_ID, payday_date: '2027-02-12', effective_result: 'fail', reused_detected: false },
        {
          id: 'c3',
          technician_id: TECH_ID,
          vehicle_id: VEHICLE_ID,
          payday_date: '2027-02-19',
          effective_result: 'retake_needed',
          retake_deadline: new Date('2027-02-20T22:00:00Z'),
          reused_detected: false,
        },
      ],
    });

    delete process.env.GATE_TECH_TRUCK_PHOTO_CHECK;
    const dark = await svc.readTruckPhotoMonthlyScore(TECH_ID, { from: '2027-02-01', to: '2027-02-28' }, { now: new Date('2027-02-20T12:00:00Z') }, conn);
    expect(dark).toMatchObject({ status: 'owner_missing', score: null });

    process.env.GATE_TECH_TRUCK_PHOTO_CHECK = 'true';
    // While c3 retake is still open: 1 pass / 2 finalized = 50
    const openRetake = await svc.readTruckPhotoMonthlyScore(TECH_ID, { from: '2027-02-01', to: '2027-02-28' }, { now: new Date('2027-02-20T12:00:00Z') }, conn);
    expect(openRetake).toMatchObject({
      status: 'scored', score: 50, passedChecks: 1, failedChecks: 1, pendingRetakeChecks: 1,
    });

    // After c3 retake deadline expires: 1 pass / 3 finalized = 33.33
    const expiredRetake = await svc.readTruckPhotoMonthlyScore(TECH_ID, { from: '2027-02-01', to: '2027-02-28' }, { now: new Date('2027-02-21T12:00:00Z') }, conn);
    expect(expiredRetake).toMatchObject({
      status: 'scored', score: 33.33, passedChecks: 1, failedChecks: 2, pendingRetakeChecks: 0,
    });
  });

  test('chemical_box prompt allows properly labeled Florida FAC 5E-14.106(4) service containers while still barring unlabeled bottles', () => {
    expect(svc.TRUCK_PHOTO_SYSTEM_PROMPT).toMatch(/FAC 5E-14\.106\(4\)/);
    expect(svc.TRUCK_PHOTO_SYSTEM_PROMPT).toMatch(/B&G sprayers/);
    expect(svc.TRUCK_PHOTO_SYSTEM_PROMPT).toMatch(/no unlabeled bottle/);
  });
});
