// GET /api/admin/feature-flags always sends `tech_alerts` false, so neither the technician alerts' switch (GATE_TECH_ALERTS) nor one
// person's row can show product warnings on the visit screens (client ProductWarnings.jsx; owner 2026-12-28). Same harness as day-only-promise-e-flag.test.js.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

jest.mock('../models/db', () => {
  const db = jest.fn();
  db.fn = { now: jest.fn(() => 'NOW()') };
  db.raw = jest.fn((sql) => ({ __raw: sql }));
  return db;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => next(),
  requireTechOrAdmin: (req, res, next) => next(),
  requireAdmin: (req, res, next) => next(),
}));
jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/visual-service-notes', () => ({
  VISUAL_SERVICE_NOTES_FLAG: 'visual_service_notes',
  getVisualServiceNotesSettings: jest.fn(),
  isVisualServiceNotesEnabled: jest.fn(async () => false),
  setVisualServiceNotesSettings: jest.fn(),
}));

const db = require('../models/db');

function routeHandler(router, path, method) {
  const layer = router.stack.find((entry) => entry.route?.path === path && entry.route?.methods?.[method]);
  if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

const handler = routeHandler(require('../routes/admin-feature-flags'), '/', 'get');

afterEach(() => { delete process.env.GATE_TECH_ALERTS; });

test.each([[undefined, true, false], ['false', true, false], ['true', false, false], ['true', true, false]])('switch %s with the person\'s row %s sends %s', async (gate, row, sent) => {
  if (gate) process.env.GATE_TECH_ALERTS = gate;
  db.mockImplementation(() => ({ where: () => ({ select: async () => [{ flag_key: 'tech_alerts', enabled: row }] }) }));
  const res = { json: jest.fn() };
  await handler({ technicianId: 't1' }, res, jest.fn());
  expect(res.json.mock.calls[0][0].flags.tech_alerts).toBe(sent);
});
