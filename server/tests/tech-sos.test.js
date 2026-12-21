const http = require('http');
const express = require('express');

const mockStagedPhotos = [];
jest.mock('../models/db', () => jest.fn((table) => {
  let rows = table === 'scheduled_service_photo_staging' ? mockStagedPhotos.slice() : [];
  const q = {
    where(arg, val) {
      if (typeof arg === 'string') rows = rows.filter((r) => String(r[arg]) === String(val));
      else if (arg && typeof arg === 'object') rows = rows.filter((r) => Object.entries(arg).every(([k, v]) => String(r[k]) === String(v)));
      return q;
    },
    first: async () => rows[0] || null,
  };
  return q;
}));

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'tech-uuid-1';
    req.technician = { id: 'tech-uuid-1', name: 'Matt' };
    req.adminUser = { id: 'tech-uuid-1', role: 'technician', name: 'Matt' };
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

jest.mock('../services/owner-alerts', () => ({
  recordOwnerAlert: jest.fn().mockResolvedValue({ ok: true }),
}));

jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(undefined),
}));

const { recordOwnerAlert } = require('../services/owner-alerts');
const { recordAuditEvent } = require('../services/audit-log');
const techSosRouter = require('../routes/tech-sos');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/tech/sos', techSosRouter);
  return app;
}

async function postJson(app, urlPath, body) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('/api/tech/sos routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStagedPhotos.length = 0;
  });

  test('POST /api/tech/sos/alert records urgent ringing owner alert and audit log', async () => {
    const res = await postJson(buildApp(), '/api/tech/sos/alert', {
      category: 'chemical_exposure',
      note: 'Flushing eyes at 65-gal fresh-water tank',
      serviceId: 'row:svc-123',
    });
    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.category).toBe('chemical_exposure');
    expect(recordOwnerAlert).toHaveBeenCalledWith('tech-sos', expect.objectContaining({
      action: expect.stringContaining('Matt'),
      link: '/admin/schedule?appointment=svc-123',
      metadata: expect.objectContaining({ category: 'chemical_exposure', serviceId: 'svc-123' }),
    }));
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tech_sos_alert',
      actor_type: 'technician',
      actor_id: 'tech-uuid-1',
      resource_type: 'tech_sos',
    }));
  });

  test('POST /api/tech/sos/alert takes an alert without a picked playbook as a general emergency', async () => {
    const res = await postJson(buildApp(), '/api/tech/sos/alert', { category: 'general' });
    expect(res.status).toBe(201);
    expect(recordOwnerAlert).toHaveBeenCalledWith('tech-sos', expect.objectContaining({
      action: 'Schedule: Matt triggered SOS (General emergency)',
      metadata: expect.objectContaining({ category: 'general' }),
    }));
  });

  test('POST /api/tech/sos/alert returns 503 if office alert delivery fails', async () => {
    recordOwnerAlert.mockResolvedValueOnce({ ok: false });
    const res = await postJson(buildApp(), '/api/tech/sos/alert', {
      category: 'chemical_spill',
      note: 'Valve leak',
    });
    expect(res.status).toBe(503);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('POST /api/tech/sos/alert rejects unknown category or prototype keys', async () => {
    const bad = await postJson(buildApp(), '/api/tech/sos/alert', { category: 'toString' });
    expect(bad.status).toBe(400);
    expect(recordOwnerAlert).not.toHaveBeenCalled();
  });

  test('POST /api/tech/sos/field-flag records quiet FYI tip and requires a note', async () => {
    const empty = await postJson(buildApp(), '/api/tech/sos/field-flag', { kind: 'missing_rate', note: '   ' });
    expect(empty.status).toBe(400);

    const ok = await postJson(buildApp(), '/api/tech/sos/field-flag', {
      kind: 'gate_tip',
      note: 'Side gate sticks, lift handle up first',
    });
    expect(ok.status).toBe(201);
    expect(ok.body.ok).toBe(true);
    expect(recordOwnerAlert).toHaveBeenCalledWith('tech-field-tip', expect.objectContaining({
      why: 'Side gate sticks, lift handle up first',
    }));
  });

  test('POST /api/tech/sos/field-flag supports routine ask_adam and verifies staged visit photo ownership', async () => {
    const svcId = '00000000-0000-4000-8000-000000000099';
    const photoId = '00000000-0000-4000-8000-000000000123';

    const badPhoto = await postJson(buildApp(), '/api/tech/sos/field-flag', {
      kind: 'ask_adam',
      note: 'Is this take-all root rot or chinch damage?',
      serviceId: svcId,
      photoMediaId: 'not-a-uuid',
    });
    expect(badPhoto.status).toBe(400);

    const missingRow = await postJson(buildApp(), '/api/tech/sos/field-flag', {
      kind: 'ask_adam',
      note: 'Unverified photo UUID must be rejected',
      serviceId: svcId,
      photoMediaId: photoId,
    });
    expect(missingRow.status).toBe(404);
    expect(recordOwnerAlert).not.toHaveBeenCalled();

    mockStagedPhotos.push({ id: photoId, scheduled_service_id: svcId, technician_id: 'tech-uuid-1' });
    const res = await postJson(buildApp(), '/api/tech/sos/field-flag', {
      kind: 'ask_adam',
      note: 'Weird yellowing along west fence line',
      serviceId: `visit:${svcId}`,
      photoMediaId: photoId,
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual(expect.objectContaining({
      ok: true,
      kind: 'ask_adam',
      photoMediaId: photoId,
    }));
    expect(recordOwnerAlert).toHaveBeenCalledWith('tech-field-tip', expect.objectContaining({
      action: 'Schedule: Matt asked Adam a field question',
      text: expect.stringContaining('[staged stop photo attached]'),
      metadata: expect.objectContaining({ kind: 'ask_adam', serviceId: svcId, photoMediaId: photoId }),
    }));
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tech_field_tip_flagged',
      metadata: expect.objectContaining({ kind: 'ask_adam', photoMediaId: photoId }),
    }));
  });
});
