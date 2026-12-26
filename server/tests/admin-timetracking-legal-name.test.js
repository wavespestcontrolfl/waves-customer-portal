// Team tab API: the legal name printed on state forms (technicians.applicator_printed_name).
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
  PutObjectCommand: jest.fn(), GetObjectCommand: jest.fn(), DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));

const db = require('../models/db');
const router = require('../routes/admin-timetracking');
const { updateTechnician } = router._handlers;

const TECH = {
  id: 'tech-1', name: 'Jordan Reyes', email: 'jordan@wavespestcontrol.com', role: 'technician',
  active: true, employment_status: 'active', field_dispatchable: true, auth_token_version: 3, twilio_number: null,
};

function makeChain({ first } = {}) {
  const chain = {};
  for (const m of ['where', 'whereNot', 'forUpdate', 'update']) chain[m] = jest.fn(() => chain);
  chain.first = jest.fn(async () => first);
  chain.then = (res, rej) => Promise.resolve([]).then(res, rej);
  return chain;
}
function response() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
async function invoke(body) {
  const res = response();
  const next = jest.fn();
  await updateTechnician({ params: { id: 'tech-1' }, body, technicianId: 'adam' }, res, next);
  if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
  return res;
}
function installTransaction(chains) {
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

beforeEach(() => jest.clearAllMocks());

describe('updateTechnician legalName', () => {
  test('is saved to the printed name the state forms read, and blank clears it', async () => {
    for (const [legalName, stored] of [['Jordan Alexis Reyes', 'Jordan Alexis Reyes'], ['', null]]) {
      const write = makeChain();
      installTransaction([makeChain({ first: TECH }), write, makeChain({ first: TECH })]);
      const res = await invoke({ legalName });
      expect(res.statusCode).toBe(200);
      expect(write.update).toHaveBeenCalledWith(expect.objectContaining({ applicator_printed_name: stored }));
    }
  });

  test('a save that does not send it leaves it alone', async () => {
    const write = makeChain();
    installTransaction([makeChain({ first: TECH }), write, makeChain({ first: TECH })]);
    await invoke({ jobTitle: 'Technician' });
    expect(write.update.mock.calls[0][0]).not.toHaveProperty('applicator_printed_name');
  });

  test('a value that is not text, or is too long, is refused', async () => {
    for (const legalName of [42, 'x'.repeat(121)]) {
      const res = await invoke({ legalName });
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/Legal name/);
    }
  });
});
