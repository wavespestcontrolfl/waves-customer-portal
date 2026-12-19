process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

let mockDbCurrent = null;
jest.mock('../models/db', () => {
  const chain = {};
  for (const m of ['where', 'whereIn', 'whereNot', 'whereNull', 'whereRaw', 'leftJoin', 'join', 'select', 'orderBy', 'limit']) chain[m] = () => chain;
  chain.first = async () => null;
  chain.then = (resolve) => Promise.resolve([]).then(resolve);
  chain.catch = () => chain;
  const proxy = (...args) => (mockDbCurrent ? mockDbCurrent(...args) : chain);
  proxy.transaction = () => Promise.resolve();
  proxy.raw = (sql) => ({ toString: () => sql });
  proxy.fn = { now: () => new Date() };
  proxy.schema = { hasTable: async () => true, hasColumn: async () => true };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/field-finding-photo', () => ({
  ...jest.requireActual('../services/field-finding-photo'),
  uploadFieldFindingPhotoBuffer: jest.fn(),
}));

const { uploadFieldFindingPhotoBuffer } = require('../services/field-finding-photo');
const router = require('../routes/admin-dispatch');

const PATH = '/:serviceId/field-finding-photo';
const routeLayer = () => router.stack.find((l) => l.route && l.route.path === PATH && l.route.methods.post);

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.headersSent = true; return this; },
  };
  return res;
}

const dbWithVisit = (row) => (table) => {
  const chain = {};
  for (const m of ['where', 'whereIn', 'select', 'leftJoin']) chain[m] = () => chain;
  chain.first = async () => (table === 'scheduled_services' ? row : null);
  return chain;
};

describe('POST /api/admin/dispatch/:serviceId/field-finding-photo', () => {
  let prevGate;
  beforeEach(() => {
    prevGate = process.env.GATE_FAST_COMPLETE_PHASE1;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
    uploadFieldFindingPhotoBuffer.mockReset();
  });
  afterEach(() => {
    mockDbCurrent = null;
    if (prevGate === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
    else process.env.GATE_FAST_COMPLETE_PHASE1 = prevGate;
  });

  test('checks visit ownership BEFORE reading multipart upload body and blocks unassigned technician with 403', async () => {
    const stack = routeLayer().route.stack.map((s) => s.handle);
    // Middleware order: [limiter, voiceFillClipOwner, fieldFindingPhotoParse, finalHandler]
    expect(stack).toHaveLength(4);
    const ownerMiddleware = stack[1];

    mockDbCurrent = dbWithVisit({
      id: 'visit-1',
      technician_id: 'tech-owner',
      status: 'scheduled',
      scheduled_date: new Date().toISOString().slice(0, 10),
    });
    const res = makeRes();
    const next = jest.fn();
    await ownerMiddleware({ params: { serviceId: 'visit-1' }, techRole: 'technician', technicianId: 'tech-other' }, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('returns 404 when GATE_FAST_COMPLETE_PHASE1 is off, 409 on closed visits, and 200 { photoId, photoUrl } on open visits', async () => {
    const handler = routeLayer().route.stack[3].handle;
    const reqBase = { params: { serviceId: 'visit-1' }, techRole: 'admin', technicianId: 'admin-1', file: { buffer: Buffer.from('jpg') } };

    // Gate off -> 404
    delete process.env.GATE_FAST_COMPLETE_PHASE1;
    const resOff = makeRes();
    await handler(reqBase, resOff);
    expect(resOff.statusCode).toBe(404);
    expect(uploadFieldFindingPhotoBuffer).not.toHaveBeenCalled();

    // Closed visit -> 409
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
    mockDbCurrent = dbWithVisit({ id: 'visit-1', status: 'completed' });
    const resClosed = makeRes();
    await handler(reqBase, resClosed);
    expect(resClosed.statusCode).toBe(409);
    expect(uploadFieldFindingPhotoBuffer).not.toHaveBeenCalled();

    // Open visit -> 200 without leaking raw photoKey
    mockDbCurrent = dbWithVisit({ id: 'visit-1', status: 'in_progress' });
    uploadFieldFindingPhotoBuffer.mockResolvedValue({
      photoId: '11111111-2222-4333-8444-555555555555',
      photoKey: 'service-photos/field-findings/visit-1/11111111-2222-4333-8444-555555555555.jpg',
      photoUrl: 'https://signed.example/yard.jpg',
    });
    const resOk = makeRes();
    await handler(reqBase, resOk);
    expect(resOk.statusCode).toBe(200);
    expect(resOk.body).toEqual({
      photoId: '11111111-2222-4333-8444-555555555555',
      photoUrl: 'https://signed.example/yard.jpg',
    });
    expect(resOk.body.photoKey).toBeUndefined();
  });

  test('pilot/off mode restricts yard-finding photo upload to admins (403 for technician), true mode opens to technicians', async () => {
    const prevPhotoGate = process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS;
    try {
      const handler = routeLayer().route.stack[3].handle;
      const techReq = { params: { serviceId: 'visit-1' }, techRole: 'technician', technicianId: 'tech-1', file: { buffer: Buffer.from('jpg') } };
      mockDbCurrent = dbWithVisit({ id: 'visit-1', status: 'in_progress' });
      uploadFieldFindingPhotoBuffer.mockResolvedValue({ photoId: '11111111-2222-4333-8444-555555555555', photoKey: 'k', photoUrl: 'https://signed.example/yard.jpg' });

      process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
      const resPilot = makeRes();
      await handler(techReq, resPilot);
      expect(resPilot.statusCode).toBe(403);
      expect(uploadFieldFindingPhotoBuffer).not.toHaveBeenCalled();

      process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'true';
      const resTrue = makeRes();
      await handler(techReq, resTrue);
      expect(resTrue.statusCode).toBe(200);
      expect(uploadFieldFindingPhotoBuffer).toHaveBeenCalledTimes(1);
    } finally {
      if (prevPhotoGate === undefined) delete process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS;
      else process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = prevPhotoGate;
    }
  });
});
