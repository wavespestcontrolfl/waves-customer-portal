jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/time-tracking', () => ({}));
jest.mock('../services/push-notifications', () => ({ deactivateStaffUser: jest.fn(async () => 1) }));
jest.mock('../sockets', () => ({ disconnectStaffSockets: jest.fn() }));
jest.mock('../services/tech-photo', () => ({ resolveTechPhotoUrl: jest.fn(async (_k, fallback) => fallback) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: jest.fn() })),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));

const db = require('../models/db');
const router = require('../routes/admin-timetracking');

const { createTechnician, updateTechnician } = router._handlers;

const TECH = {
  id: 'tech-1',
  name: 'Alex NewTech',
  email: 'alex@wavespestcontrol.com',
  role: 'technician',
  active: true,
  employment_status: 'active',
  field_dispatchable: true,
  auth_token_version: 1,
  twilio_number: null,
  ramp_extra_minutes: 0,
};

function makeChain({ first, returning } = {}) {
  const chain = {};
  for (const m of ['where', 'whereNot', 'whereNull', 'whereNotNull', 'whereRaw', 'orderBy', 'forUpdate', 'update', 'onConflict']) chain[m] = jest.fn(() => chain);
  chain.ignore = jest.fn(async () => undefined);
  chain.insert = jest.fn(() => chain);
  chain.returning = jest.fn(async () => returning);
  chain.first = jest.fn(async () => first);
  chain.then = (res, rej) => Promise.resolve([]).then(res, rej);
  return chain;
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

function installUpdateTransaction(chains) {
  const queue = [...chains];
  const trx = jest.fn((table) => {
    if (table !== 'technicians') throw new Error(`Unexpected transaction table: ${table}`);
    const chain = queue.shift();
    if (!chain) throw new Error('Unexpected technicians query');
    return chain;
  });
  trx.raw = jest.fn(async () => undefined);
  db.transaction = jest.fn(async (cb) => cb(trx));
}

async function invokeUpdate(body) {
  const res = response();
  const next = jest.fn();
  await updateTechnician({ params: { id: 'tech-1' }, body, technicianId: 'adam' }, res, next);
  if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
  return res;
}

async function invokeCreate(body) {
  const res = response();
  const next = jest.fn();
  await createTechnician({ body, technicianId: 'adam' }, res, next);
  if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
  return res;
}

beforeEach(() => jest.clearAllMocks());

describe('admin-timetracking technicians rampExtraMinutes', () => {
  test('updateTechnician persists valid 0..60 integer and returns normalized ramp_extra_minutes', async () => {
    const write = makeChain();
    installUpdateTransaction([
      makeChain({ first: TECH }),
      write,
      makeChain({ first: { ...TECH, ramp_extra_minutes: 20 } }),
    ]);
    const res = await invokeUpdate({ rampExtraMinutes: 20 });
    expect(res.statusCode).toBe(200);
    expect(write.update).toHaveBeenCalledWith(expect.objectContaining({ ramp_extra_minutes: 20 }));
    expect(res.body.technician.ramp_extra_minutes).toBe(20);
  });

  test('updateTechnician preserves existing ramp_extra_minutes when omitted and clears to 0 on null/blank', async () => {
    const writeOmit = makeChain();
    installUpdateTransaction([makeChain({ first: { ...TECH, ramp_extra_minutes: 15 } }), writeOmit, makeChain({ first: { ...TECH, ramp_extra_minutes: 15 } })]);
    await invokeUpdate({ name: 'Alex NewTech' });
    expect(writeOmit.update.mock.calls[0][0]).not.toHaveProperty('ramp_extra_minutes');

    for (const val of [null, '']) {
      const writeClear = makeChain();
      installUpdateTransaction([makeChain({ first: { ...TECH, ramp_extra_minutes: 15 } }), writeClear, makeChain({ first: TECH })]);
      const res = await invokeUpdate({ rampExtraMinutes: val });
      expect(res.statusCode).toBe(200);
      expect(writeClear.update).toHaveBeenCalledWith(expect.objectContaining({ ramp_extra_minutes: 0 }));
    }
  });

  test.each([-5, 65, 12.5, '20'])('updateTechnician rejects %p with 400 before opening a transaction', async (bad) => {
    const res = await invokeUpdate({ rampExtraMinutes: bad });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/0 to 60/);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('createTechnician writes validated rampExtraMinutes and rejects invalid values', async () => {
    const badRes = await invokeCreate({ name: 'Alex', email: 'alex@wavespestcontrol.com', rampExtraMinutes: 90 });
    expect(badRes.statusCode).toBe(400);

    const createdRow = { ...TECH, id: 'tech-new', ramp_extra_minutes: 30 };
    const insertChain = makeChain({ returning: [createdRow] });
    const trx = jest.fn((table) => {
      if (table === 'technicians') return insertChain;
      return makeChain();
    });
    trx.raw = jest.fn(async () => undefined);
    trx.fn = { now: () => new Date() };
    db.transaction = jest.fn(async (cb) => cb(trx));
    db.fn = {};

    const res = await invokeCreate({ name: 'Alex NewTech', email: 'alex@wavespestcontrol.com', rampExtraMinutes: 30 });
    expect(res.statusCode).toBe(200);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ ramp_extra_minutes: 30 }));
    expect(res.body.technician.ramp_extra_minutes).toBe(30);
  });
});
