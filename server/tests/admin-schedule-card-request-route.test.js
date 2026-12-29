/**
 * Office-triggered secure-card / Auto Pay setup link (admin schedule).
 *
 * Two thin routes + one booking hook, all policy delegated to
 * services/appointment-card-request (payer exemption, saved-card
 * auto-secure, one-text-ever claim, gate + template levers):
 *   - GET  /admin/schedule/:id/card-request  — read-only rollup for the
 *     editor's Cards on file panel (request row + one-text stamp + live
 *     Auto Pay state).
 *   - POST /admin/schedule/:id/card-request  — trigger 'admin' send for an
 *     existing appointment; outcome reported verbatim so the UI can say
 *     WHY nothing was sent.
 *   - POST /admin/schedule (booking) — sendCardOnFileLink checkbox, OFF by
 *     default, parent visit only (a recurring series must never fan the
 *     link out per occurrence; a multi-group submit must not text twice).
 */
jest.mock('../models/db', () => {
  const dbFn = jest.fn();
  dbFn.transaction = jest.fn();
  dbFn.fn = { now: () => 'NOW' };
  return dbFn;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  // Role switchable per request so the tech-scoping path is testable.
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'tech-1';
    req.techRole = req.headers['x-test-role'] || 'admin';
    return next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
const mockRequestCard = jest.fn();
const mockLaneReady = jest.fn(async () => true);
const mockClosedReason = jest.fn(() => null);
jest.mock('../services/appointment-card-request', () => ({
  requestCardForAppointment: (...args) => mockRequestCard(...args),
  isSecureCardLaneReady: (...args) => mockLaneReady(...args),
  visitCardLinkClosedReason: (...args) => mockClosedReason(...args),
}));
const mockMarkTerms = jest.fn(async () => ({ marked: false }));
jest.mock('../services/in-person-handoff', () => ({ markTermsRequired: (...args) => mockMarkTerms(...args) }));
const mockOnAutopay = jest.fn(async () => false);
jest.mock('../services/autopay-eligibility', () => ({
  customerOnAutopay: (...args) => mockOnAutopay(...args),
}));

const mockAskRequired = jest.fn(async () => false);
const mockAccountPayer = jest.fn(async () => ({}));
jest.mock('../services/booking-payer', () => ({ ...jest.requireActual('../services/booking-payer'), accountPayer: (...args) => mockAccountPayer(...args) }));
jest.mock('../services/new-customer-card-ask', () => ({ newCustomerCardAskRequired: (...args) => mockAskRequired(...args) }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const db = require('../models/db');
const router = require('../routes/admin-schedule');

// Columns of the newest data read per table (the ownership probe excluded).
const lastFirstCols = {};

function stubTables(rows, { ownsVisit = true } = {}) {
  db.mockImplementation((table) => {
    const q = {};
    q.where = jest.fn(() => q);
    q.whereNotIn = jest.fn(() => q);
    // The tech-ownership probe selects exactly 'scheduled_services.id';
    // the data reads select plain column lists — distinguish so a test
    // can present a visit that EXISTS but is not the tech's.
    q.first = jest.fn(async (...cols) => {
      if (cols[0] === 'scheduled_services.id') return ownsVisit ? { id: 'svc-1' } : undefined;
      lastFirstCols[table] = cols;
      return rows[table];
    });
    return q;
  });
}

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/schedule', router);
   
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('GET /admin/schedule/:id/card-request', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLaneReady.mockResolvedValue(true);
    mockOnAutopay.mockResolvedValue(false);
    mockClosedReason.mockReturnValue(null);
  });

  test('returns the rollup: request row + one-text stamp + live Auto Pay state', async () => {
    stubTables({
      scheduled_services: { id: 'svc-1', customer_id: 'cust-1', card_link_sent_at: '2026-07-20T10:00:00Z' },
      appointment_card_requests: { status: 'completed', sent_at: '2026-07-20T10:00:05Z', completed_at: '2026-07-20T10:31:00Z' },
      customers: { id: 'cust-1' },
    });
    mockOnAutopay.mockResolvedValue(true);

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        enabled: true,
        autopayActive: true,
        cardLinkSentAt: '2026-07-20T10:00:00Z',
        closedReason: null,
        request: {
          status: 'completed',
          sentAt: '2026-07-20T10:00:05Z',
          completedAt: '2026-07-20T10:31:00Z',
          // Plan-choice lane (GATE_SECURE_PLAN_CHOICE): NULL until the
          // customer picks a plan on the /secure page.
          selectedPlan: null,
          prepayInvoiceId: null,
        },
      });
    });
  });

  test('no request row and no stamp → nulls, enabled reflects the lane (gate + template)', async () => {
    stubTables({
      scheduled_services: { id: 'svc-1', customer_id: 'cust-1', card_link_sent_at: null },
      appointment_card_requests: undefined,
      customers: { id: 'cust-1' },
    });
    mockLaneReady.mockResolvedValue(false);

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        enabled: false,
        autopayActive: false,
        cardLinkSentAt: null,
        closedReason: null,
        request: null,
      });
    });
  });

  // Owner 2026-11-19: the panel offered "Text card / Auto Pay link" on an
  // on-site visit and each tap was refused. The GET now says the visit's
  // link is closed, from the same rule the funnel skips with.
  test('closedReason comes from the funnel rule for this visit row', async () => {
    const visitRow = { id: 'svc-1', customer_id: 'cust-1', card_link_sent_at: null, status: 'on_site', scheduled_date: '2026-11-11' };
    stubTables({ scheduled_services: visitRow, appointment_card_requests: undefined, customers: { id: 'cust-1' } });
    mockClosedReason.mockReturnValue('visit_not_live:on_site');

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ closedReason: 'visit_not_live:on_site' });
    });
    expect(mockClosedReason).toHaveBeenCalledWith(visitRow);
    // Without these two columns the rule reads every visit as closed.
    expect(lastFirstCols.scheduled_services).toEqual(expect.arrayContaining(['status', 'scheduled_date']));
  });

  test('404 on an unknown visit', async () => {
    stubTables({ scheduled_services: undefined });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/nope/card-request`);
      expect(response.status).toBe(404);
    });
  });

  test("404 for a technician on a visit that exists but is not theirs (Codex #2921 P1)", async () => {
    stubTables({
      scheduled_services: { id: 'svc-1', customer_id: 'cust-1', card_link_sent_at: null },
      appointment_card_requests: undefined,
      customers: { id: 'cust-1' },
    }, { ownsVisit: false });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`, {
        headers: { 'x-test-role': 'technician' },
      });
      expect(response.status).toBe(404);
    });
  });

  test('a technician CAN read their own visit', async () => {
    stubTables({
      scheduled_services: { id: 'svc-1', customer_id: 'cust-1', card_link_sent_at: null },
      appointment_card_requests: undefined,
      customers: { id: 'cust-1' },
    }, { ownsVisit: true });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`, {
        headers: { 'x-test-role': 'technician' },
      });
      expect(response.status).toBe(200);
    });
  });

  test('an autopay-eligibility failure degrades to autopayActive false, never a 500', async () => {
    stubTables({
      scheduled_services: { id: 'svc-1', customer_id: 'cust-1', card_link_sent_at: null },
      appointment_card_requests: undefined,
      customers: { id: 'cust-1' },
    });
    mockOnAutopay.mockRejectedValue(new Error('autopay lookup down'));

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ autopayActive: false });
    });
  });
});

describe('GET /admin/schedule/card-request-availability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLaneReady.mockResolvedValue(true);
  });

  test('reflects both dark levers via isSecureCardLaneReady', async () => {
    stubTables({});
    await withServer(async (baseUrl) => {
      let response = await fetch(`${baseUrl}/admin/schedule/card-request-availability`);
      await expect(response.json()).resolves.toEqual({ enabled: true });
      mockLaneReady.mockResolvedValue(false);
      response = await fetch(`${baseUrl}/admin/schedule/card-request-availability`);
      await expect(response.json()).resolves.toEqual({ enabled: false });
    });
  });
});

describe('GET /admin/schedule/card-request-availability: the locked card ask', () => {
  test('answers for the customer in the window, and never while no card link can go out', async () => {
    jest.clearAllMocks();
    mockLaneReady.mockResolvedValue(true);
    mockAskRequired.mockImplementation(async (id) => id === 'new-customer');
    stubTables({});
    await withServer(async (baseUrl) => {
      const read = async (query) => (await fetch(`${baseUrl}/admin/schedule/card-request-availability${query}`)).json();
      expect(await read('?customerId=new-customer')).toEqual({ enabled: true, cardRequired: true });
      mockAccountPayer.mockResolvedValueOnce({ payer: { id: 7 } });
      expect(await read('?customerId=old-customer')).toEqual({ enabled: true, payer: { id: 7 } });
      mockLaneReady.mockResolvedValue(false);
      expect(await read('?customerId=new-customer')).toEqual({ enabled: false });
    });
    mockAskRequired.mockResolvedValue(false);
  });
});

describe('POST /admin/schedule/:id/card-request', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLaneReady.mockResolvedValue(true);
    mockOnAutopay.mockResolvedValue(false);
  });

  test("delegates to the funnel with trigger 'admin' and reports the outcome verbatim", async () => {
    stubTables({ scheduled_services: { id: 'svc-1' } });
    mockRequestCard.mockResolvedValue({ requested: true, action: 'sent', reason: 'sent' });

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`, { method: 'POST' });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ requested: true, action: 'sent', reason: 'sent' });
    });

    expect(mockRequestCard).toHaveBeenCalledTimes(1);
    expect(mockRequestCard).toHaveBeenCalledWith({ scheduledServiceId: 'svc-1', trigger: 'admin' });
  });

  // A skip writes no row, so the route logs the outcome — the code before
  // ':' only, since an error or provider suffix is free text (pre-push P1).
  test('logs the outcome code and never the free-text suffix', async () => {
    const logger = require('../services/logger');
    stubTables({ scheduled_services: { id: 'svc-1' } });
    mockRequestCard.mockResolvedValue({ requested: false, action: 'skipped', reason: 'error:lookup failed for Pat Q. at 555-0100' });

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`, { method: 'POST' });
      expect(response.status).toBe(200);
    });
    expect(logger.info).toHaveBeenCalledWith('[schedule] office card-link tap for svc-1: skipped (error)');
    expect(JSON.stringify(logger.info.mock.calls)).not.toMatch(/Pat Q|555-0100/);
  });

  test('skip outcomes pass through so the UI can say why nothing was sent', async () => {
    stubTables({ scheduled_services: { id: 'svc-1' } });
    mockRequestCard.mockResolvedValue({ requested: false, action: 'skipped', reason: 'payer_billed' });

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request`, { method: 'POST' });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ requested: false, action: 'skipped', reason: 'payer_billed' });
    });
  });

  test('404 on an unknown visit — the funnel is never invoked', async () => {
    stubTables({ scheduled_services: undefined });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/nope/card-request`, { method: 'POST' });
      expect(response.status).toBe(404);
    });
    expect(mockRequestCard).not.toHaveBeenCalled();
  });
});

describe('Book at the Table (GATE_IN_PERSON_CARD)', () => {
  const OLD = process.env.GATE_IN_PERSON_CARD;
  beforeEach(() => {
    jest.clearAllMocks();
    mockLaneReady.mockResolvedValue(true);
    delete process.env.GATE_IN_PERSON_CARD;
  });
  afterAll(() => {
    if (OLD === undefined) delete process.env.GATE_IN_PERSON_CARD; else process.env.GATE_IN_PERSON_CARD = OLD;
  });

  test('availability: gate on adds inPerson that follows lane readiness; enabled is unchanged', async () => {
    stubTables({});
    process.env.GATE_IN_PERSON_CARD = 'true';
    await withServer(async (baseUrl) => {
      let response = await fetch(`${baseUrl}/admin/schedule/card-request-availability`);
      await expect(response.json()).resolves.toEqual({ enabled: true, inPerson: true });
      mockLaneReady.mockResolvedValue(false);
      response = await fetch(`${baseUrl}/admin/schedule/card-request-availability`);
      await expect(response.json()).resolves.toEqual({ enabled: false, inPerson: false });
    });
  });

  test('availability: names each service New Appointment books as its own visit, only while its gate is on', async () => {
    stubTables({});
    await withServer(async (baseUrl) => {
      const read = async () => (await (await fetch(`${baseUrl}/admin/schedule/card-request-availability`)).json()).visitPerService;
      expect(await read()).toBeUndefined();
      try {
        process.env.GATE_BOOK_EACH_SERVICE = 'true';
        const kinds = (await read()).map((source) => new RegExp(source));
        const kindOf = (key) => kinds.findIndex((kind) => kind.test(key));
        const keys = ['pest_general_quarterly', 'lawn_care_recurring', 'tree_shrub_program', 'mosquito_monthly', 'termite_bait_quarterly', 'termite_liquid', 'rodent_bait_quarterly', 'rodent_trapping', 'rodent_exclusion'];
        expect(new Set(keys.map(kindOf)).size).toBe(keys.length);
        expect(keys.map(kindOf)).not.toContain(-1);
        expect(['wdo_inspection', 'pest_re_service', 'rodent_bait_setup'].map(kindOf)).toEqual([-1, -1, -1]);
      } finally {
        delete process.env.GATE_BOOK_EACH_SERVICE;
      }
    });
  });

  test('availability: names the station visits a pest sheet finishes, by their own gates', async () => {
    stubTables({});
    await withServer(async (baseUrl) => {
      const read = async () => (await (await fetch(`${baseUrl}/admin/schedule/card-request-availability`)).json()).stationsWithPest;
      try {
        process.env.GATE_FINISH_PEST_AND_TERMITE = 'true';
        expect(await read()).toEqual(['termite']);
        process.env.GATE_FINISH_PEST_AND_BAIT = 'true';
        expect(await read()).toEqual(['termite', 'rodent']);
      } finally {
        delete process.env.GATE_FINISH_PEST_AND_TERMITE;
        delete process.env.GATE_FINISH_PEST_AND_BAIT;
      }
    });
  });

  test('availability: gate off keeps the exact old body (no inPerson key)', async () => {
    stubTables({});
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/card-request-availability`);
      await expect(response.json()).resolves.toEqual({ enabled: true });
    });
  });

  test('gate off → 404 {enabled:false}, funnel never invoked', async () => {
    stubTables({ scheduled_services: { id: 'svc-1' } });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request/in-person`, { method: 'POST' });
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ enabled: false });
    });
    expect(mockRequestCard).not.toHaveBeenCalled();
  });

  test('link_created → inline delivery with inPerson, secureUrl returned', async () => {
    process.env.GATE_IN_PERSON_CARD = 'true';
    stubTables({ scheduled_services: { id: 'svc-1' } });
    mockRequestCard.mockResolvedValue({
      requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.example.test/secure/abc', cancelFeeLine: 'fee',
    });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request/in-person`, { method: 'POST' });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.example.test/secure/abc',
      });
    });
    expect(mockRequestCard).toHaveBeenCalledWith({
      scheduledServiceId: 'svc-1', trigger: 'admin', delivery: 'inline', inPerson: true,
    });
    // The visit's request is marked for the estimate terms (the service decides if it needs them).
    expect(mockMarkTerms).toHaveBeenCalledWith('svc-1');
  });

  test('a refused terms mark hands out no page: skipped / customer_already_chose', async () => {
    // The customer already saved a card or chose prepay on their own phone through an
    // earlier link, so the terms cannot be held for this request.
    process.env.GATE_IN_PERSON_CARD = 'true';
    stubTables({ scheduled_services: { id: 'svc-1' } });
    mockRequestCard.mockResolvedValue({ requested: true, action: 'link_created', reason: 'reused', secureUrl: 'https://portal.example.test/secure/abc' });
    mockMarkTerms.mockResolvedValueOnce({ marked: false, refused: true });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request/in-person`, { method: 'POST' });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ requested: false, action: 'skipped', reason: 'customer_already_chose' });
    });
  });

  test('a failed terms mark fails the call (the sheet offers Try again) instead of leaving the gate off', async () => {
    process.env.GATE_IN_PERSON_CARD = 'true';
    stubTables({ scheduled_services: { id: 'svc-1' } });
    mockRequestCard.mockResolvedValue({ requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.example.test/secure/abc' });
    mockMarkTerms.mockRejectedValueOnce(new Error('read failed'));
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request/in-person`, { method: 'POST' });
      expect(response.status).toBe(500);
    });
  });

  test('auto_secured and skipped pass through with no secureUrl', async () => {
    process.env.GATE_IN_PERSON_CARD = 'true';
    stubTables({ scheduled_services: { id: 'svc-1' } });
    mockRequestCard.mockResolvedValueOnce({ requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' });
    mockRequestCard.mockResolvedValueOnce({ requested: false, action: 'skipped', reason: 'payer_billed' });
    await withServer(async (baseUrl) => {
      let response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request/in-person`, { method: 'POST' });
      await expect(response.json()).resolves.toEqual({ requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' });
      response = await fetch(`${baseUrl}/admin/schedule/svc-1/card-request/in-person`, { method: 'POST' });
      await expect(response.json()).resolves.toEqual({ requested: false, action: 'skipped', reason: 'payer_billed' });
    });
    // No pending request was handed out, so there is nothing to mark.
    expect(mockMarkTerms).not.toHaveBeenCalled();
  });

  test('unknown visit → 404, funnel never invoked', async () => {
    process.env.GATE_IN_PERSON_CARD = 'true';
    stubTables({ scheduled_services: undefined });
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/schedule/nope/card-request/in-person`, { method: 'POST' });
      expect(response.status).toBe(404);
    });
    expect(mockRequestCard).not.toHaveBeenCalled();
  });

  test('the route is admin-only (requireAdmin on the registration)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../routes/admin-schedule.js'), 'utf8');
    expect(src).toContain("router.post('/:id/card-request/in-person', requireAdmin,");
  });
});

describe('source guards — booking hook and client defaults', () => {
  const scheduleSrc = fs.readFileSync(path.join(__dirname, '../routes/admin-schedule.js'), 'utf8');
  const createModalSrc = fs.readFileSync(
    path.join(__dirname, '../../client/src/components/schedule/CreateAppointmentModal.jsx'),
    'utf8',
  );

  test('POST /admin/schedule fires the funnel only on explicit opt-in, parent visit only', () => {
    expect(scheduleSrc).toContain('sendCardOnFileLink === true');
    expect(scheduleSrc).toContain("requestCardForAppointment({ scheduledServiceId: svc.id, trigger: 'admin' })");
  });

  test('the card-request GET is tech-scoped like its per-visit neighbors (Codex #2921 P1)', () => {
    const getRoute = scheduleSrc.slice(scheduleSrc.indexOf("router.get('/:id/card-request'"));
    expect(getRoute.slice(0, 800)).toContain('technicianOwnsScheduledService(req, req.params.id)');
  });

  test('the booking checkbox is OFF unless the server locks it on, and only the first created group carries the flag', () => {
    expect(createModalSrc).toContain('const [sendCardLink, setSendCardLink] = useState(false);');
    expect(createModalSrc).toContain('const cardRequired = cardAnswer.required;');
    // The first-group rule now lives in the firstGroupSendFlags helper: pin the
    // definition, the card flag that rides on it, and the call-site wiring, so the
    // guard still proves only the first created group carries the link.
    expect(createModalSrc).toContain(
      'const firstGroupOfBooking = resultsCount === 0 && saved.size === 0;',
    );
    expect(createModalSrc).toContain(
      'sendCardOnFileLink: (cardLinkAvailable && sendCardLink && firstGroupOfBooking) ? true : undefined,',
    );
    expect(createModalSrc).toContain('resultsCount: results.length,');
    expect(createModalSrc).toContain('saved: createdGroupKeysRef.current, last: group === groups.at(-1),');
    // The checkbox must not render while the lane is dark (Codex #2921 P2).
    expect(createModalSrc).toContain("adminFetch(`/admin/schedule/card-request-availability?customerId=${");
    expect(createModalSrc).toContain('{cardLinkAvailable && (');
  });
});
