/**
 * admin-careers.js — stage-preview shape, PATCH .../status notify/resend
 * behavior: mint-once token, same-status no-send, resend sends without a
 * status_history entry, and gate-off reports sent:{sms:'disabled',
 * email:'disabled'}. interview_token itself never rides in a response.
 */

const mockMarkInboundSmsRead = jest.fn(async () => ({ updated: 1, notificationsCleared: 1 }));
jest.mock('../services/inbound-sms-read', () => ({ markInboundSmsRead: (...a) => mockMarkInboundSmsRead(...a) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The signed-in staff member: a technicians.id, as admin-auth sets it.
const mockStaffId = 'bbbbbbbb-0000-4000-8000-000000000001';
// null = an ordinary admin; the owner tests set the owner account's email (ib-access ibFullAccess).
let mockStaffEmail = null;
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = mockStaffId;
    req.techRole = 'admin';
    if (mockStaffEmail) req.technician = { id: mockStaffId, email: mockStaffEmail };
    next();
  },
}));

const mockIsEnabled = jest.fn(() => true);
jest.mock('../config/feature-gates', () => ({ isEnabled: (...args) => mockIsEnabled(...args) }));

const mockChannelEligibility = jest.fn(async () => ({
  sms: { available: true, to: '(941) ***-0142', reason: null },
  email: { available: true, to: 'j***@example.com', reason: null },
}));
const mockBuildVars = jest.fn((app) => ({ first_name: 'Jane', interview_url: app.interview_token ? `https://x/${app.interview_token}` : '' }));
const mockRenderStageSmsBody = jest.fn(async () => ({ body: 'Hi Jane, pick a time: [interview link]', templateKey: 'job_interview_invite' }));
const mockBuildEmailContent = jest.fn(() => ({ subject: "Let's set up your interview with Waves", text: 'Pick a time: [interview link]' }));
const mockInterviewUrlFor = jest.fn((token) => (token ? `https://portal.wavespestcontrol.com/careers/interview/${token}` : null));
const mockBodyKeepsInterviewLink = jest.fn((body, url) => body.includes('[interview link]') || (!!url && body.includes(url)));
const mockSubstituteInterviewLinkPlaceholder = jest.fn((body, url) => body.split('[interview link]').join(url));
const mockSendStageComms = jest.fn(async () => ({ sms: 'sent', email: 'sent' }));
const mockErrorSummary = jest.fn((err) => (err && err.message) || 'error');

jest.mock('../services/recruiting-comms', () => ({
  channelEligibility: (...args) => mockChannelEligibility(...args),
  buildVars: (...args) => mockBuildVars(...args),
  renderStageSmsBody: (...args) => mockRenderStageSmsBody(...args),
  buildEmailContent: (...args) => mockBuildEmailContent(...args),
  interviewUrlFor: (...args) => mockInterviewUrlFor(...args),
  bodyKeepsInterviewLink: (...args) => mockBodyKeepsInterviewLink(...args),
  substituteInterviewLinkPlaceholder: (...args) => mockSubstituteInterviewLinkPlaceholder(...args),
  sendStageComms: (...args) => mockSendStageComms(...args),
  errorSummary: (...args) => mockErrorSummary(...args),
  INTERVIEW_LINK_PLACEHOLDER: '[interview link]',
}));

function makeDb() {
  let rows = [];
  // Staff names for History (null = the read fails).
  let staff = [];
  // The detail's same-phone read: the raw SQL + binding it sent, and a switch that fails it.
  let samePhoneQueries = [];
  let samePhoneFails = false;
  const closedOffers = [];
  // The same close first stores the expiry of a sent offer already past its date (a second write, before the withdrawal).
  const expiryStores = [];
  // Offers the applicant holds (job-offers.js heldOffersOf reads sent / date_requested rows, locked).
  let heldOffers = [];
  const lastTen = (value) => String(value || '').replace(/\D/g, '').slice(-10);
  function tableApi(table) {
    if (table === 'technicians') {
      if (staff === null) throw new Error('technicians read failed');
      let ids = [];
      const query = {
        whereIn(_column, list) { ids = list; return query; },
        select: () => Promise.resolve(staff.filter((s) => ids.includes(s.id)).map((s) => ({ ...s }))),
      };
      return query;
    }
    if (table === 'job_offers') {
      // Closing an application withdraws its live offers (services/job-offers.js closeOffersWithApplication).
      const filter = { where: null, statuses: null };
      const offers = {
        where(cond, operator, value) {
          if (typeof cond === 'string') filter.column = [cond, operator, value];
          else filter.where = cond;
          return offers;
        },
        whereIn(_column, list) { filter.statuses = list; return offers; },
        forUpdate() { return offers; },
        select: async () => heldOffers.filter((o) => !filter.statuses || filter.statuses.includes(o.status)).map((o) => ({ ...o })),
        update: async (payload) => { (payload.status === 'expired' ? expiryStores : closedOffers).push({ ...filter, payload }); return 1; },
        // The close then clears the "closed unsigned" bell of each expired offer: none here.
        pluck: async () => [],
      };
      return offers;
    }
    if (table !== 'job_applications') throw new Error(`unexpected table ${table}`);
    let whereCond = {};
    const samePhone = { excludeId: null, phoneKey: null, order: null, limit: null };
    const builder = {
      where(cond) { whereCond = { ...whereCond, ...cond }; return builder; },
      forUpdate() { return builder; },
      // Same-phone list (GET /:id): whereNot -> whereRaw -> orderBy -> limit -> select.
      whereNot(cond) { samePhone.excludeId = cond.id; return builder; },
      whereRaw(sql, bindings) { samePhone.phoneKey = bindings[0]; samePhoneQueries.push({ sql, bindings }); return builder; },
      orderBy(column, direction) { samePhone.order = [column, direction]; return builder; },
      limit(n) { samePhone.limit = n; return builder; },
      select: () => {
        if (samePhoneFails) return Promise.reject(Object.assign(new Error('same-phone read failed'), { code: 'XX000' }));
        const matches = rows
          .filter((r) => r.id !== samePhone.excludeId && lastTen(r.contact_snapshot && r.contact_snapshot.phone) === samePhone.phoneKey)
          .sort((a, b) => (samePhone.order && samePhone.order[1] === 'desc' ? new Date(b.created_at) - new Date(a.created_at) : 0));
        return Promise.resolve(matches.slice(0, samePhone.limit == null ? matches.length : samePhone.limit).map((r) => ({ ...r })));
      },
      first: () => Promise.resolve((() => {
        const row = rows.find((r) => Object.entries(whereCond).every(([k, v]) => r[k] === v));
        return row ? { ...row } : undefined;
      })()),
      update(payload) {
        return {
          returning: () => {
            const resolved = { ...payload };
            if (typeof resolved.status_history === 'string') {
              try { resolved.status_history = JSON.parse(resolved.status_history); } catch { /* noop */ }
            }
            if (typeof resolved.prehire_checks === 'string') {
              try { resolved.prehire_checks = JSON.parse(resolved.prehire_checks); } catch { /* noop */ }
            }
            const matches = rows.filter((r) => Object.entries(whereCond).every(([k, v]) => r[k] === v));
            for (const r of matches) Object.assign(r, resolved);
            return Promise.resolve(matches.map((r) => ({ ...r })));
          },
        };
      },
    };
    return builder;
  }
  const db = jest.fn((table) => tableApi(table));
  db.transaction = async (fn) => fn(tableApi);
  db.__closedOffers = () => closedOffers;
  db.__expiryStores = () => expiryStores;
  db.__rows = () => rows;
  db.__setRows = (r) => { rows = r; };
  db.__setStaff = (list) => { staff = list; };
  db.__samePhoneQueries = () => samePhoneQueries;
  db.__setSamePhoneFails = (fails) => { samePhoneFails = fails; };
  db.__resetSamePhone = () => { samePhoneQueries = []; samePhoneFails = false; closedOffers.length = 0; expiryStores.length = 0; heldOffers = []; };
  db.__setHeldOffers = (list) => { heldOffers = list; };
  db.schema = { hasTable: jest.fn(async () => true) };
  return db;
}
const mockDb = makeDb();
jest.mock('../models/db', () => mockDb);

const express = require('express');
const adminCareersRouter = require('../routes/admin-careers');

function appRow(overrides = {}) {
  return {
    id: 'aaaaaaaa-0000-4000-8000-000000000001',
    role: 'technician',
    status: 'reviewed',
    language: 'en',
    contact_snapshot: { name: 'Jane Doe', phone: '9415550142', email: 'jane@example.com' },
    interview_token: null,
    interview_token_created_at: null,
    interview_mode: null,
    interview_at: null,
    interview_end_at: null,
    interview_booked_at: null,
    sms_consent: false,
    comms_history: [],
    status_history: [],
    ai_score: null,
    ai_recommendation: null,
    ai_screen: null,
    created_at: new Date('2027-01-01T00:00:00.000Z'),
    updated_at: new Date('2027-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

let server;
let base;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/careers', adminCareersRouter);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { server.close(done); });

beforeEach(() => {
  jest.clearAllMocks();
  mockIsEnabled.mockReturnValue(true);
  mockChannelEligibility.mockResolvedValue({
    sms: { available: true, to: '(941) ***-0142', reason: null },
    email: { available: true, to: 'j***@example.com', reason: null },
  });
  mockBuildVars.mockImplementation((app) => ({ first_name: 'Jane', interview_url: app.interview_token ? `https://x/${app.interview_token}` : '' }));
  mockRenderStageSmsBody.mockResolvedValue({ body: 'Hi Jane, pick a time: [interview link]', templateKey: 'job_interview_invite' });
  mockBuildEmailContent.mockReturnValue({ subject: "Let's set up your interview with Waves", text: 'Pick a time: [interview link]' });
  mockInterviewUrlFor.mockImplementation((token) => (token ? `https://portal.wavespestcontrol.com/careers/interview/${token}` : null));
  mockBodyKeepsInterviewLink.mockImplementation((body, url) => body.includes('[interview link]') || (!!url && body.includes(url)));
  mockSubstituteInterviewLinkPlaceholder.mockImplementation((body, url) => body.split('[interview link]').join(url));
  mockSendStageComms.mockResolvedValue({ sms: 'sent', email: 'sent' });
  mockDb.__setRows([]);
  mockDb.__setStaff([]);
  mockDb.__resetSamePhone();
});

async function patch(id, payload) {
  const res = await fetch(`${base}/api/admin/careers/${id}/status`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

// What the stage preview says a move does to the job offers: its `offers`, with the stamp the move sends back.
async function previewOffers(id, status) {
  const res = await fetch(`${base}/api/admin/careers/${id}/stage-preview?status=${status}`);
  expect(res.status).toBe(200);
  return (await res.json()).offers;
}

describe('GET /:id/stage-preview', () => {
  test('non-interview status -> templated:false, bodies null', async () => {
    mockDb.__setRows([appRow()]);
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001/stage-preview?status=offer`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: 'offer', templated: false, sms_body: null, email_subject: null, email_body: null, interview_url: null });
  });

  test('interview status with no token yet -> placeholder body, interview_url null, never mints', async () => {
    mockDb.__setRows([appRow()]);
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001/stage-preview?status=interview`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.templated).toBe(true);
    expect(body.interview_url).toBeNull();
    expect(body.sms_body).toContain('[interview link]');
    expect(mockDb.__rows()[0].interview_token).toBeNull(); // never minted by preview
  });

  test('interview status with an existing token -> real interview_url for owner, redacted for non-owner admin', async () => {
    mockDb.__setRows([appRow({ interview_token: 'a'.repeat(64) })]);
    mockStaffEmail = null;
    const nonOwnerRes = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001/stage-preview?status=interview`);
    const nonOwnerBody = await nonOwnerRes.json();
    expect(nonOwnerBody.interview_url).toBeNull();
    expect(nonOwnerBody.has_interview_link).toBe(true);

    mockStaffEmail = 'contact@wavespestcontrol.com';
    try {
      const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001/stage-preview?status=interview`);
      const body = await res.json();
      expect(body.interview_url).toBe(`https://portal.wavespestcontrol.com/careers/interview/${'a'.repeat(64)}`);
      expect(body.has_interview_link).toBe(true);
    } finally {
      mockStaffEmail = null;
    }
  });

  test('sending_enabled reflects the gate', async () => {
    mockIsEnabled.mockReturnValue(false);
    mockDb.__setRows([appRow()]);
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001/stage-preview?status=interview`);
    const body = await res.json();
    expect(body.sending_enabled).toBe(false);
  });
});

describe('PATCH /:id/status', () => {
  test('same status + no note + no resend -> no-op, sent not_requested', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'reviewed' });
    expect(status).toBe(200);
    expect(body.sent).toEqual({ sms: 'not_requested', email: 'not_requested' });
    expect(mockDb.__rows()[0].status_history).toHaveLength(0);
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });

  test('status change to interview with notify mints a token once; response never carries the raw token', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    mockStaffEmail = 'contact@wavespestcontrol.com';
    try {
      const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
        status: 'interview',
        notify: { sms: true, email: true },
      });
      expect(status).toBe(200);
      expect(body.application.interview_token).toBeUndefined();
      expect(body.application.has_interview_link).toBe(true);
      expect(body.application.interview_url).toMatch(/^https:\/\/portal\.wavespestcontrol\.com\/careers\/interview\/[0-9a-f]{64}$/);
      expect(body.sent).toEqual({ sms: 'sent', email: 'sent' });

      const row = mockDb.__rows()[0];
      expect(row.status).toBe('interview');
      expect(row.status_history).toHaveLength(1);
      expect(row.interview_token).toMatch(/^[0-9a-f]{64}$/);
      const firstToken = row.interview_token;

      // A SECOND patch (e.g. a note-only edit) must reuse the same token, not mint again.
      const second = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', note: 'still interviewing' });
      expect(second.status).toBe(200);
      expect(mockDb.__rows()[0].interview_token).toBe(firstToken);
    } finally {
      mockStaffEmail = null;
    }
  });

  test('resend:true on an already-interview application sends without a new status_history entry', async () => {
    mockDb.__setRows([appRow({ status: 'interview', interview_token: 'b'.repeat(64) })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview', resend: true, notify: { sms: true, email: false },
    });
    expect(status).toBe(200);
    expect(body.sent.sms).toBe('sent');
    expect(mockDb.__rows()[0].status_history).toHaveLength(0); // no history entry for resend
    expect(mockSendStageComms).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
      'interview_invite',
      expect.objectContaining({ sms: true, email: false, by: mockStaffId }),
    );
  });

  test('re-entering interview from a non-blocking stage clears the stale booking (slot was released)', async () => {
    mockDb.__setRows([appRow({
      status: 'rejected', interview_token: 'e'.repeat(64), interview_mode: 'phone',
      interview_at: '2027-03-16T20:00:00.000Z', interview_end_at: '2027-03-16T20:30:00.000Z',
      interview_booked_at: '2027-03-01T15:00:00.000Z',
    })]);
    const { status } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview' });
    expect(status).toBe(200);
    const row = mockDb.__rows()[0];
    expect(row.status).toBe('interview');
    expect(row.interview_booked_at).toBeNull();
    expect(row.interview_at).toBeNull();
    expect(row.interview_mode).toBeNull();
    expect(row.interview_token).toBe('e'.repeat(64)); // the link itself is kept
  });

  test('rejected -> offer also clears the stale booking (offer blocks a slot too)', async () => {
    mockDb.__setRows([appRow({
      status: 'rejected', interview_token: 'g'.repeat(64), interview_mode: 'in_person',
      interview_at: '2027-03-16T20:00:00.000Z', interview_booked_at: '2027-03-01T15:00:00.000Z',
    })]);
    const { status } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'offer' });
    expect(status).toBe(200);
    expect(mockDb.__rows()[0].interview_booked_at).toBeNull();
    expect(mockDb.__rows()[0].interview_at).toBeNull();
  });

  test('offer -> interview keeps the booking (offer still blocks the slot)', async () => {
    mockDb.__setRows([appRow({
      status: 'offer', interview_token: 'f'.repeat(64), interview_mode: 'phone',
      interview_at: '2027-03-16T20:00:00.000Z', interview_booked_at: '2027-03-01T15:00:00.000Z',
    })]);
    const { status } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview' });
    expect(status).toBe(200);
    expect(mockDb.__rows()[0].interview_booked_at).toBe('2027-03-01T15:00:00.000Z');
  });

  test('stage moved out of Interview between commit and send -> nothing sent, sent:{stale}', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    // Simulate another admin rejecting the candidate right after our commit:
    // the post-commit authority re-read sees 'rejected'.
    const rows = mockDb.__rows();
    const originalTableApi = mockDb.getMockImplementation();
    let firstReadDone = false;
    mockDb.mockImplementation((table) => {
      const api = originalTableApi(table);
      if (table === 'job_applications') {
        const origFirst = api.first;
        api.first = async (...cols) => {
          const r = await origFirst.call(api, ...cols);
          if (r && cols.includes('interview_token') && !firstReadDone) { firstReadDone = true; return { ...r, status: 'rejected' }; }
          return r;
        };
      }
      return api;
    });
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', notify: { sms: true, email: true } });
    mockDb.mockImplementation(originalTableApi);
    expect(status).toBe(200);
    expect(body.sent).toEqual({ sms: 'stale', email: 'stale' });
    expect(mockSendStageComms).not.toHaveBeenCalled();
    expect(rows[0].status).toBe('interview'); // the committed transition stands
  });

  test('resend after the application left Interview (applicant withdrew while the dialog was open) -> 409, row untouched, nothing sent (Codex r29 P1)', async () => {
    mockDb.__setRows([appRow({ status: 'withdrawn', interview_token: 'c'.repeat(64) })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', resend: true, notify: { sms: true, email: true } });
    expect(status).toBe(409);
    expect(body.error).toMatch(/Cannot resend/);
    expect(body.application.interview_token).toBeUndefined();
    const row = mockDb.__rows()[0];
    expect(row.status).toBe('withdrawn');
    expect(row.status_history).toHaveLength(0);
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });

  test('a stage decision made on a stale status (another admin rejected while the Interview preview was open) -> 409, rejection kept, no token, nothing sent (audit R1)', async () => {
    const rejection = { from: 'reviewed', to: 'rejected', note: 'Not licensed', by: 'tech-2', at: '2027-01-02T00:00:00.000Z' };
    mockDb.__setRows([appRow({ status: 'rejected', status_history: [rejection] })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview', expected_status: 'reviewed', notify: { sms: true, email: true },
    });
    expect(status).toBe(409);
    expect(body.error).toMatch(/now 'rejected', not 'reviewed'/);
    expect(body.application.status).toBe('rejected');
    expect(body.application.interview_token).toBeUndefined();
    const row = mockDb.__rows()[0];
    expect(row.status).toBe('rejected');
    expect(row.status_history).toEqual([rejection]);
    expect(row.interview_token).toBeNull();
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });

  test('a stale "move without notifying" is refused the same way (audit R1)', async () => {
    mockDb.__setRows([appRow({ status: 'rejected' })]);
    const { status } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', expected_status: 'reviewed', note: 'move anyway' });
    expect(status).toBe(409);
    expect(mockDb.__rows()[0].status).toBe('rejected');
    expect(mockDb.__rows()[0].status_history).toHaveLength(0);
  });

  test('expected_status matching the locked row transitions and sends as before (audit R1)', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview', expected_status: 'reviewed', notify: { sms: true, email: true },
    });
    expect(status).toBe(200);
    expect(body.application.status).toBe('interview');
    expect(body.sent).toEqual({ sms: 'sent', email: 'sent' });
  });

  test('an unknown expected_status is refused with 400 before any write (audit R1)', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { status } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', expected_status: 'bogus' });
    expect(status).toBe(400);
    expect(mockDb.__rows()[0].status).toBe('reviewed');
  });

  test('applicant BOOKED between commit and send -> the "pick a time" invite is stale (Codex r28 P2): bound to the booking snapshot, not just status+token', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const originalTableApi = mockDb.getMockImplementation();
    let firstReadDone = false;
    mockDb.mockImplementation((table) => {
      const api = originalTableApi(table);
      if (table === 'job_applications') {
        const origFirst = api.first;
        api.first = async (...cols) => {
          const r = await origFirst.call(api, ...cols);
          // the applicant booked from the SMS leg: status/token unchanged, booking fields set
          if (r && cols.includes('interview_token') && !firstReadDone) {
            firstReadDone = true;
            return { ...r, interview_booked_at: '2027-03-15T12:00:00.000Z', interview_at: '2027-03-16T21:00:00.000Z' };
          }
          return r;
        };
      }
      return api;
    });
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', notify: { sms: true, email: true } });
    mockDb.mockImplementation(originalTableApi);
    expect(status).toBe(200);
    expect(body.sent).toEqual({ sms: 'stale', email: 'stale' });
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });

  test('the per-leg stillEligible handed to sendStageComms turns false once a booking lands mid-send (email leg after the SMS leg)', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    let eligibility = null;
    mockSendStageComms.mockImplementationOnce(async (app, stage, opts) => {
      eligibility = opts.stillEligible;
      return { sms: 'sent', email: 'sent' };
    });
    const { status } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', notify: { sms: true, email: true } });
    expect(status).toBe(200);
    expect(typeof eligibility).toBe('function');
    await expect(eligibility()).resolves.toBe(true);
    Object.assign(mockDb.__rows()[0], { interview_booked_at: new Date('2027-03-15T12:00:00.000Z'), interview_at: new Date('2027-03-16T21:00:00.000Z') });
    await expect(eligibility()).resolves.toBe(false);
  });

  test('resend WITH a note keeps the note as a same-status history entry', async () => {
    mockDb.__setRows([appRow({ status: 'interview', interview_token: 'h'.repeat(64) })]);
    const { status } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', resend: true, note: 'resent after voicemail', notify: { sms: true } });
    expect(status).toBe(200);
    const row = mockDb.__rows()[0];
    expect(row.status_history).toHaveLength(1);
    expect(row.status_history[0]).toMatchObject({ from: 'interview', to: 'interview', note: 'resent after voicemail' });
  });

  test('same status + note (no resend) -> history entry appended, nothing sent', async () => {
    mockDb.__setRows([appRow({ status: 'interview', interview_token: 'c'.repeat(64) })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', note: 'left a voicemail' });
    expect(status).toBe(200);
    expect(body.sent).toEqual({ sms: 'not_requested', email: 'not_requested' });
    expect(mockDb.__rows()[0].status_history).toHaveLength(1);
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });

  test('gate OFF with notify -> transition happens, nothing sent, sent:{sms:disabled,email:disabled}', async () => {
    mockIsEnabled.mockReturnValue(false);
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', notify: { sms: true, email: true } });
    expect(status).toBe(200);
    expect(body.sent).toEqual({ sms: 'disabled', email: 'disabled' });
    // only the requested channel reads 'disabled'
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const only = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', notify: { sms: true } });
    expect(only.body.sent).toEqual({ sms: 'disabled', email: 'not_requested' });
    expect(mockSendStageComms).not.toHaveBeenCalled();
    // Transition still happened.
    expect(mockDb.__rows()[0].status).toBe('interview');
    // No token minted while dark.
    expect(mockDb.__rows()[0].interview_token).toBeNull();
  });

  test('a SELECTED channel with an explicitly blank body is refused with 400 — never silently the default template (Codex r16 P2)', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const blankSms = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', notify: { sms: true, sms_body: '   ' } });
    expect(blankSms.status).toBe(400);
    expect(blankSms.body.error).toMatch(/text message is empty/i);
    const blankEmail = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'interview', notify: { email: true, email_body: '' } });
    expect(blankEmail.status).toBe(400);
    expect(blankEmail.body.error).toMatch(/email body is empty/i);
    expect(mockDb.__rows()[0].status).toBe('reviewed'); // nothing committed
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });

  test('an edited body missing the interview link is refused with 400, before any write', async () => {
    mockBodyKeepsInterviewLink.mockReturnValue(false);
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview',
      notify: { sms: true, sms_body: 'Come interview with us, no link here.' },
    });
    expect(status).toBe(400);
    expect(body.error).toMatch(/interview link/i);
    expect(mockDb.__rows()[0].status).toBe('reviewed'); // nothing committed
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });

  test('a sendStageComms throw after the transition committed responds 200 with sent:failed for the requested channels, not a 500', async () => {
    mockSendStageComms.mockRejectedValue(new Error('sendgrid down'));
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview', notify: { sms: true, email: true },
    });
    expect(status).toBe(200);
    expect(body.sent).toEqual({ sms: 'failed', email: 'failed' });
    // The transition itself still committed — a comms failure never rolls
    // back or masks the status change.
    expect(body.application.status).toBe('interview');
    expect(mockDb.__rows()[0].status).toBe('interview');
  });

  test('sent:failed only covers channels actually requested; the other stays not_requested', async () => {
    mockSendStageComms.mockRejectedValue(new Error('sendgrid down'));
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview', notify: { sms: true, email: false },
    });
    expect(body.sent).toEqual({ sms: 'failed', email: 'not_requested' });
  });

  test('the response re-reads the row after sending, so comms_history appended by the send is included', async () => {
    mockSendStageComms.mockImplementation(async (app) => {
      const row = mockDb.__rows().find((r) => r.id === app.id);
      row.comms_history = [
        ...(row.comms_history || []),
        { at: new Date().toISOString(), channel: 'sms', outcome: 'sent' },
      ];
      return { sms: 'sent', email: 'sent' };
    });
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const { body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview', notify: { sms: true, email: true },
    });
    expect(body.application.comms_history).toHaveLength(1);
    expect(body.application.comms_history[0]).toMatchObject({ channel: 'sms', outcome: 'sent' });
  });

  test('a re-read failure after a successful send falls back to the pre-send committed row (not a 500)', async () => {
    mockSendStageComms.mockResolvedValue({ sms: 'sent', email: 'sent' });
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    // The route now reads the row twice outside the transaction: the pre-send
    // authority check (must succeed) and the post-send re-read (this one fails).
    const origImpl = mockDb.getMockImplementation();
    let outsideTrxReads = 0;
    mockDb.mockImplementation((table) => {
      outsideTrxReads += 1;
      if (outsideTrxReads === 2) { mockDb.mockImplementation(origImpl); throw new Error('re-read boom'); }
      return origImpl(table);
    });
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', {
      status: 'interview', notify: { sms: true, email: true },
    });
    expect(status).toBe(200);
    expect(body.application.status).toBe('interview');
    expect(body.sent).toEqual({ sms: 'sent', email: 'sent' });
  });

  test('well-formed but unknown application id -> 404', async () => {
    mockDb.__setRows([]);
    const { status } = await patch('bbbbbbbb-0000-4000-8000-000000000099', { status: 'reviewed' });
    expect(status).toBe(404);
  });

  test('malformed id -> 404', async () => {
    const res = await fetch(`${base}/api/admin/careers/not-a-uuid/status`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'reviewed' }),
    });
    expect(res.status).toBe(404);
  });
});

describe('GET /:id detail never exposes the raw token', () => {
  test('opening the detail acknowledges the applicant replies through the ONE inbound read writer, bounded to the loaded snapshot', async () => {
    mockDb.__setRows([appRow({
      status: 'interview',
      comms_history: [
        { id: 'e-1', stage: 'applicant_reply', channel: 'sms', outcome: 'received', unified_message_id: 'm-1' },
        { id: 'e-2', stage: 'applicant_reply', channel: 'sms', outcome: 'received', unified_message_id: 'm-2' },
        { id: 'e-3', stage: 'interview_invite', channel: 'sms', outcome: 'sent' },
      ],
    })]);
    mockMarkInboundSmsRead.mockClear();
    const before = new Date();
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001`, { headers: { Authorization: 'Bearer admin' } });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    // Centralized writer (Codex r20 P1): read stamp + attribution, legacy
    // mirror and the applicant-reply bell all reconcile there.
    expect(mockMarkInboundSmsRead).toHaveBeenCalledTimes(1);
    const args = mockMarkInboundSmsRead.mock.calls[0][0];
    expect(args).toMatchObject({ applicationId: 'aaaaaaaa-0000-4000-8000-000000000001', adminUserId: expect.any(String), role: 'admin' });
    // Bound to the replies IN the returned snapshot (Codex r29 P1): the
    // unified ids of the applicant_reply entries, nothing else.
    expect(args.replyMessageIds).toEqual(['m-1', 'm-2']);
    expect(args.replyEntryIds).toEqual(['e-1', 'e-2']);
    // Bounded to the loaded snapshot (Codex r18 P2): a reply committing after
    // the detail row was read keeps its unread flag.
    expect(args.readBefore.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(args.readBefore.getTime()).toBeLessThanOrEqual(Date.now());
  });

  // The page's own re-reads (after an offer action, or its Try again) ask with ?peek=1: a reply that arrived meanwhile
  // may sit behind a dialog, so only an explicit open acknowledges it.
  test('a peek re-read returns the same detail and acknowledges no reply', async () => {
    mockDb.__setRows([appRow({
      status: 'offer',
      comms_history: [{ id: 'e-1', stage: 'applicant_reply', channel: 'sms', outcome: 'received', unified_message_id: 'm-1' }],
    })]);
    mockMarkInboundSmsRead.mockClear();
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001?peek=1`);
    expect(res.status).toBe(200);
    expect((await res.json()).application.comms_history).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(mockMarkInboundSmsRead).not.toHaveBeenCalled();
  });

  test('detail signs applicant attachments per ledger entry (reply_media)', async () => {
    const smsMedia = require('../services/sms-media');
    const spy = jest.spyOn(smsMedia, 'signMediaForClient').mockResolvedValue([{ key: 'k', url: 'https://signed/x', contentType: 'image/jpeg' }]);
    mockDb.__setRows([appRow({ status: 'interview', comms_history: [{ id: 'e-7', channel: 'sms', stage: 'applicant_reply', outcome: 'received', media: [{ key: 'k', contentType: 'image/jpeg' }] }] })]);
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001`, { headers: { Authorization: 'Bearer admin' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reply_media).toEqual({ 'e-7': [{ key: 'k', url: 'https://signed/x', contentType: 'image/jpeg' }] });
    spy.mockRestore();
  });

  test('detail carries interview_url for owner only (not interview_token) and redacts url for non-owner admin', async () => {
    mockDb.__setRows([appRow({ interview_token: 'd'.repeat(64), status: 'interview' })]);
    mockStaffEmail = null;
    const nonOwnerRes = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001`);
    const nonOwnerBody = await nonOwnerRes.json();
    expect(nonOwnerBody.application.interview_token).toBeUndefined();
    expect(nonOwnerBody.application.interview_url).toBeNull();
    expect(nonOwnerBody.application.has_interview_link).toBe(true);

    mockStaffEmail = 'contact@wavespestcontrol.com';
    try {
      const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001`);
      const body = await res.json();
      expect(body.application.interview_token).toBeUndefined();
      expect(body.application.has_interview_link).toBe(true);
      expect(body.application.interview_url).toBe(`https://portal.wavespestcontrol.com/careers/interview/${'d'.repeat(64)}`);
    } finally {
      mockStaffEmail = null;
    }
  });

  test('no token yet -> interview_url null', async () => {
    mockDb.__setRows([appRow({ status: 'new' })]);
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001`);
    const body = await res.json();
    expect(body.application.interview_url).toBeNull();
  });
});

// A person who calls and later fills in the form has two records: the texts
// stay on one and the answers are on the other. The detail names the others.
describe('GET /:id lists the same person\'s other records (same phone number)', () => {
  const { CONTACT_PHONE_LAST_TEN_SQL } = require('../services/job-applications');
  const OPEN = 'aaaaaaaa-0000-4000-8000-000000000001';
  const detail = async () => (await fetch(`${base}/api/admin/careers/${OPEN}`)).json();

  test('the other records with the same last ten digits come back newest first, each as id, status, name, origin and date only', async () => {
    mockDb.__setRows([
      appRow({ id: OPEN, status: 'new', contact_snapshot: { name: 'Jane Doe', phone: '+19415550142', email: 'jane@example.com' }, source: { page_url: 'https://www.wavespestcontrol.com/careers/apply/' } }),
      appRow({ id: 'aaaaaaaa-0000-4000-8000-000000000002', status: 'new', contact_snapshot: { name: 'Jane D', phone: '(941) 555-0142' }, source: { channel: 'phone_call', call_log_id: 'c-1', call_summary: 'asked about the job' }, interview_token: 'f'.repeat(64), created_at: new Date('2026-11-04T18:31:00.000Z') }),
      appRow({ id: 'aaaaaaaa-0000-4000-8000-000000000003', status: 'new', contact_snapshot: { name: 'Other Person', phone: '9415550199' }, created_at: new Date('2026-11-05T00:00:00.000Z') }),
      appRow({ id: 'aaaaaaaa-0000-4000-8000-000000000004', status: 'rejected', contact_snapshot: { name: 'Jane Doe', phone: '9415550142' }, source: null, created_at: new Date('2026-11-06T12:00:00.000Z') }),
    ]);

    const body = await detail();

    expect(body.same_phone).toEqual([
      { id: 'aaaaaaaa-0000-4000-8000-000000000004', status: 'rejected', name: 'Jane Doe', origin: null, created_at: '2026-11-06T12:00:00.000Z' },
      { id: 'aaaaaaaa-0000-4000-8000-000000000002', status: 'new', name: 'Jane D', origin: 'phone_call', created_at: '2026-11-04T18:31:00.000Z' },
    ]);
    // The read is the shared phone match, bound to the ten-digit key.
    expect(mockDb.__samePhoneQueries()).toEqual([{ sql: CONTACT_PHONE_LAST_TEN_SQL, bindings: ['9415550142'] }]);
    // The opened application itself is unchanged by the list.
    expect(body.application.id).toBe(OPEN);
  });

  test('an online-form record reads as web_form', async () => {
    mockDb.__setRows([
      appRow({ id: OPEN, contact_snapshot: { name: 'Jane D', phone: '9415550142' }, source: { channel: 'phone_call' } }),
      appRow({ id: 'aaaaaaaa-0000-4000-8000-000000000002', contact_snapshot: { name: 'Jane Doe', phone: '+19415550142' }, source: { page_url: 'https://www.wavespestcontrol.com/careers/apply/' } }),
    ]);
    expect((await detail()).same_phone.map((r) => r.origin)).toEqual(['web_form']);
  });

  test('a record with no ten-digit phone answers an empty list and makes no same-phone read', async () => {
    mockDb.__setRows([appRow({ id: OPEN, contact_snapshot: { name: 'Jane Doe', phone: '555-0142' } })]);
    const body = await detail();
    expect(body.same_phone).toEqual([]);
    expect(mockDb.__samePhoneQueries()).toEqual([]);
  });

  test('a failed same-phone read still answers the detail, with an empty list', async () => {
    mockDb.__setRows([appRow({ id: OPEN })]);
    mockDb.__setSamePhoneFails(true);
    const res = await fetch(`${base}/api/admin/careers/${OPEN}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.application.id).toBe(OPEN);
    expect(body.same_phone).toEqual([]);
  });
});

describe('History names the staff member behind each stage change (audit F10)', () => {
  const STAFF = mockStaffId;
  const GONE = 'bbbbbbbb-0000-4000-8000-000000000002';
  const history = () => [
    { from: 'new', to: 'reviewed', note: null, by: STAFF, at: '2026-10-27T14:00:00Z' },
    { from: 'reviewed', to: 'reviewed', note: 'Left a voicemail', by: GONE, at: '2026-10-28T14:00:00Z' },
    { from: 'reviewed', to: 'reviewed', note: 'Withdrew', by: 'applicant', at: '2026-10-29T14:00:00Z' },
  ];

  test('the detail adds by_name for a staff id on file and leaves other entries and the stored history alone', async () => {
    mockDb.__setRows([appRow({ status_history: history() })]);
    mockDb.__setStaff([{ id: STAFF, name: 'Sam Office' }]);
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.application.status_history.map((e) => e.by_name)).toEqual(['Sam Office', undefined, undefined]);
    expect(mockDb.__rows()[0].status_history.some((e) => 'by_name' in e)).toBe(false);
  });

  test('a stage change response names the history it returns, so the page shows it at once', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed', status_history: history() })]);
    mockDb.__setStaff([{ id: STAFF, name: 'Sam Office' }]);
    const { status, body } = await patch('aaaaaaaa-0000-4000-8000-000000000001', { status: 'reviewed', note: 'Second call' });
    expect(status).toBe(200);
    expect(body.application.status_history).toHaveLength(4);
    // The entry this request just wrote carries the signed-in staff name.
    expect(body.application.status_history[3]).toMatchObject({ note: 'Second call', by: STAFF, by_name: 'Sam Office' });
    expect(body.application.status_history[0].by_name).toBe('Sam Office');
    expect(mockDb.__rows()[0].status_history.some((e) => 'by_name' in e)).toBe(false);
  });

  test('a failed name read still answers the detail, without names', async () => {
    mockDb.__setRows([appRow({ status_history: history() })]);
    mockDb.__setStaff(null);
    const res = await fetch(`${base}/api/admin/careers/aaaaaaaa-0000-4000-8000-000000000001`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.application.status_history.some((e) => 'by_name' in e)).toBe(false);
  });
});

describe('PATCH /:id/status — closing an application withdraws its outstanding job offers', () => {
  const APP_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

  test.each(['rejected', 'withdrawn', 'hired'])('moving to %s withdraws the live offers in the same transaction', async (status) => {
    mockDb.__setRows([appRow({ status: 'offer' })]);
    const res = await patch(APP_ID, { status });
    expect(res.status).toBe(200);
    expect(mockDb.__closedOffers()).toEqual([expect.objectContaining({
      where: { application_id: APP_ID },
      statuses: ['draft', 'sent', 'date_requested'],
      payload: expect.objectContaining({ status: 'withdrawn', withdrawn_by: mockStaffId }),
    })]);
    // A sent offer already past its expiry is stored as expired, not withdrawn: it closed on that date.
    expect(mockDb.__expiryStores()).toEqual([{
      where: { application_id: APP_ID, status: 'sent' }, statuses: null, column: ['expires_at', '<', expect.any(Date)],
      payload: { status: 'expired', updated_at: expect.any(Date) },
    }]);
    // One clock: the expiry cutoff is the instant the withdrawal is stamped with.
    expect(mockDb.__expiryStores()[0].column[2]).toBe(mockDb.__closedOffers()[0].payload.withdrawn_at);
  });

  test.each(['reviewed', 'interview'])('moving back from offer to %s withdraws the live offers, so an old link cannot sign over the new decision', async (status) => {
    mockDb.__setRows([appRow({ status: 'offer' })]);
    const res = await patch(APP_ID, { status });
    expect(res.status).toBe(200);
    expect(mockDb.__closedOffers()).toEqual([expect.objectContaining({ where: { application_id: APP_ID }, payload: expect.objectContaining({ status: 'withdrawn' }) })]);
  });

  test('a stage that keeps the application open, a note with no change, and an unchanged stage touch no offer', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    await patch(APP_ID, { status: 'interview' });
    await patch(APP_ID, { status: 'interview', note: 'called back' });
    mockDb.__setRows([appRow({ status: 'rejected' })]);
    await patch(APP_ID, { status: 'rejected', note: 'still no' });
    expect(mockDb.__closedOffers()).toEqual([]);
    expect(mockDb.__expiryStores()).toEqual([]);
  });
});

// The stage dialog reads what a move does to the job offers from the preview: the same rule and the same owner check as
// the move itself, with the offer gate on or off.
describe('GET /:id/stage-preview — what the move does to job offers', () => {
  const APP_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
  const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
  const offersFor = (status) => previewOffers(APP_ID, status);
  // A move that keeps the offers withdraws none: its stamp is the empty list's.
  const EMPTY = require('../services/job-offers').offerStampOf([]);
  const NONE = { held: false, draft: false, owner_only: false, stamp: EMPTY };
  const STAMP = expect.stringMatching(/^[0-9a-f]{32}$/);
  afterEach(() => { mockStaffEmail = null; });

  test('a move out of Offer names the held offer and the draft; only the owner account may make it', async () => {
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'sent', expires_at: inDays(3) }, { id: 'o2', status: 'draft', expires_at: null }]);
    expect(await offersFor('reviewed')).toEqual({ held: true, draft: true, owner_only: true, stamp: STAMP });
    expect(await offersFor('interview')).toEqual({ held: true, draft: true, owner_only: true, stamp: STAMP }); // the templated preview too
    mockStaffEmail = 'contact@wavespestcontrol.com';
    expect(await offersFor('rejected')).toEqual({ held: true, draft: true, owner_only: false, stamp: STAMP });
  });

  test('a date request is held past its expiry, an expired sent offer is not, and a draft alone needs no owner', async () => {
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'date_requested', expires_at: inDays(-2) }]);
    expect(await offersFor('hired')).toEqual({ held: true, draft: false, owner_only: true, stamp: STAMP });
    mockDb.__setHeldOffers([{ id: 'o1', status: 'sent', expires_at: inDays(-2) }]);
    expect(await offersFor('hired')).toEqual({ held: false, draft: false, owner_only: false, stamp: STAMP });
    mockDb.__setHeldOffers([{ id: 'o2', status: 'draft', expires_at: null }]);
    expect(await offersFor('reviewed')).toEqual({ held: false, draft: true, owner_only: false, stamp: STAMP });
  });

  test('a move that keeps the offers says nothing about them', async () => {
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'sent', expires_at: inDays(3) }]);
    expect(await offersFor('interview')).toEqual(NONE);
    expect(await offersFor('offer')).toEqual(NONE);
  });

  test('with the offer gate off the move still withdraws, so the preview still says so', async () => {
    mockIsEnabled.mockImplementation((name) => name !== 'jobOffers');
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'sent', expires_at: inDays(3) }]);
    expect(await offersFor('withdrawn')).toEqual({ held: true, draft: false, owner_only: true, stamp: STAMP });
  });

  // The move withdraws only the offers its dialog showed: the preview's stamp rides back as expected_offers.
  test('a move whose offers changed since the preview is refused, and nothing changes', async () => {
    mockStaffEmail = 'contact@wavespestcontrol.com';
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o2', status: 'draft', expires_at: null }]);
    const { stamp } = await offersFor('reviewed');
    // Another session sends the draft before Confirm.
    mockDb.__setHeldOffers([{ id: 'o2', status: 'sent', expires_at: inDays(7) }]);
    const refused = await patch(APP_ID, { status: 'reviewed', expected_status: 'offer', expected_offers: stamp });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'OFFERS_CHANGED', application: expect.objectContaining({ status: 'offer' }) });
    expect(mockDb.__rows()[0].status).toBe('offer');
    expect(mockDb.__closedOffers()).toEqual([]);
    // A fresh preview names the sent offer; the move with its stamp goes through and withdraws it.
    const fresh = await offersFor('reviewed');
    expect(fresh).toMatchObject({ held: true, draft: false });
    expect(fresh.stamp).not.toBe(stamp);
    const moved = await patch(APP_ID, { status: 'reviewed', expected_status: 'offer', expected_offers: fresh.stamp });
    expect(moved.status).toBe(200);
    expect(mockDb.__closedOffers()).toHaveLength(1);
  });

  test('a draft edited in place after the preview is refused too', async () => {
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o2', status: 'draft', expires_at: null, updated_at: '2026-11-20T10:00:00.000Z' }]);
    const { stamp } = await offersFor('reviewed');
    // Another admin saves new pay terms: the same draft row, a newer version.
    mockDb.__setHeldOffers([{ id: 'o2', status: 'draft', expires_at: null, updated_at: '2026-11-20T10:05:00.000Z' }]);
    const refused = await patch(APP_ID, { status: 'reviewed', expected_status: 'offer', expected_offers: stamp });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('OFFERS_CHANGED');
    expect(mockDb.__rows()[0].status).toBe('offer');
    expect(mockDb.__closedOffers()).toEqual([]);
  });

  // The preview read the application at one stage and the move leaves another (the detail on screen was stale, and the
  // stage came back to it before Confirm): the move would withdraw other offers than the preview named, so it is refused.
  test('a move the preview read at another stage is refused either way, and the stamp must be a stamp', async () => {
    mockStaffEmail = 'contact@wavespestcontrol.com';
    // The preview read Reviewed, where a move to Interview keeps the offers. By Confirm the application is back in
    // Offer with an offer out, so the same move would withdraw it.
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const keeps = await offersFor('interview');
    expect(keeps).toEqual(NONE);
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o3', status: 'sent', expires_at: inDays(7), updated_at: '2026-11-20T10:00:00.000Z' }]);
    const refused = await patch(APP_ID, { status: 'interview', expected_status: 'offer', expected_offers: keeps.stamp });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('OFFERS_CHANGED');
    // The other way: the preview read Offer, where the move withdraws o3. By Confirm the application is in Reviewed,
    // where the move keeps it.
    const withdraws = await offersFor('interview');
    expect(withdraws).toMatchObject({ held: true, stamp: STAMP });
    mockDb.__setRows([appRow({ status: 'reviewed' })]);
    const kept = await patch(APP_ID, { status: 'interview', expected_status: 'reviewed', expected_offers: withdraws.stamp });
    expect(kept.status).toBe(409);
    expect(kept.body.code).toBe('OFFERS_CHANGED');
    expect(mockDb.__rows()[0].status).toBe('reviewed');
    expect(mockDb.__closedOffers()).toEqual([]);
    // The move its preview named goes through; a value that is not a stamp is a 400.
    expect((await patch(APP_ID, { status: 'interview', expected_status: 'reviewed', expected_offers: keeps.stamp })).status).toBe(200);
    expect((await patch(APP_ID, { status: 'rejected', expected_offers: 'not a stamp' })).status).toBe(400);
    expect(mockDb.__closedOffers()).toEqual([]);
  });
});

describe('PATCH /:id/status — an offer the applicant holds is withdrawn only by the owner account', () => {
  const APP_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
  const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
  afterEach(() => { mockStaffEmail = null; });

  // Each move carries the stamp of its preview, as the stage dialog sends it.
  const stampFor = async (status) => (await previewOffers(APP_ID, status)).stamp;

  test.each(['rejected', 'reviewed'])('another admin moving an application with a sent offer to %s is refused; nothing changes', async (status) => {
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'sent', expires_at: inDays(3) }]);
    const res = await patch(APP_ID, { status, expected_offers: await stampFor(status) });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'OWNER_ONLY' });
    expect(mockDb.__rows()[0].status).toBe('offer');
    expect(mockDb.__closedOffers()).toEqual([]);
  });

  test('a date request is held even past the expiry; an expired sent offer is not', async () => {
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'date_requested', expires_at: inDays(-2) }]);
    expect((await patch(APP_ID, { status: 'rejected', expected_offers: await stampFor('rejected') })).status).toBe(403);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'sent', expires_at: inDays(-2) }]);
    expect((await patch(APP_ID, { status: 'rejected', expected_offers: await stampFor('rejected') })).status).toBe(200);
    expect(mockDb.__closedOffers()).toHaveLength(1);
  });

  test('the owner account can move it, and the offer is withdrawn in the same transaction', async () => {
    mockStaffEmail = 'contact@wavespestcontrol.com';
    mockDb.__setRows([appRow({ status: 'offer' })]);
    mockDb.__setHeldOffers([{ id: 'o1', status: 'sent', expires_at: inDays(3) }]);
    const res = await patch(APP_ID, { status: 'rejected', expected_offers: await stampFor('rejected') });
    expect(res.status).toBe(200);
    expect(mockDb.__closedOffers()).toEqual([expect.objectContaining({ payload: expect.objectContaining({ status: 'withdrawn' }) })]);
  });

  // A page loaded before the offers stamp sends none. Its dialog never showed an offer, so its move goes through only
  // when it withdraws none; otherwise it is told to reload, and nothing changes.
  test('a move without the offers stamp is refused when it would withdraw an offer or a draft, and goes through when it withdraws none', async () => {
    mockStaffEmail = 'contact@wavespestcontrol.com';
    for (const live of [{ id: 'o1', status: 'sent', expires_at: inDays(3) }, { id: 'o2', status: 'draft', expires_at: null }]) {
      mockDb.__setRows([appRow({ status: 'offer' })]);
      mockDb.__setHeldOffers([live]);
      const refused = await patch(APP_ID, { status: 'rejected' });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'OFFERS_UNSEEN', application: expect.objectContaining({ status: 'offer' }) });
      expect(refused.body.error).toMatch(/^This application has a job offer this page does not show\. Reload the page/);
      expect(mockDb.__rows()[0].status).toBe('offer');
      expect(mockDb.__closedOffers()).toEqual([]);
    }
    mockDb.__setHeldOffers([]);
    expect((await patch(APP_ID, { status: 'rejected' })).status).toBe(200);
    expect(mockDb.__rows()[0].status).toBe('rejected');
  });
});

describe('Interview link redaction & contact-change handoff invalidation', () => {
  const APP_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
  const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  afterEach(() => { mockStaffEmail = null; });

  test('non-owner detail responses redact interview URLs and tokens from comms_history while owner keeps them', async () => {
    const url = `https://portal.wavespestcontrol.com/careers/interview/${TOKEN}`;
    mockDb.__setRows([appRow({
      status: 'interview',
      interview_token: TOKEN,
      comms_history: [
        { id: 'c1', stage: 'interview_invite', channel: 'sms', outcome: 'sent', body: `Pick a time here: ${url}` },
        { id: 'c2', stage: 'interview_invite', channel: 'email', outcome: 'sent', subject: 'Interview invite', body: `Link: ${url} (${TOKEN})` },
      ],
    })]);

    // Non-owner admin gets null interview_url and redacted comms_history.
    mockStaffEmail = null;
    const nonOwnerRes = await fetch(`${base}/api/admin/careers/${APP_ID}`);
    const nonOwnerBody = await nonOwnerRes.json();
    expect(nonOwnerRes.status).toBe(200);
    expect(nonOwnerBody.application.interview_url).toBeNull();
    expect(nonOwnerBody.application.has_interview_link).toBe(true);
    expect(JSON.stringify(nonOwnerBody.application.comms_history)).not.toContain(TOKEN);
    expect(nonOwnerBody.application.comms_history[0].body).toContain('/careers/interview/[link hidden]');
    expect(nonOwnerBody.application.comms_history[1].body).toContain('/careers/interview/[link hidden]');

    // Owner account keeps the full interview_url and unredacted history; stored DB row was never mutated.
    mockStaffEmail = 'contact@wavespestcontrol.com';
    const ownerRes = await fetch(`${base}/api/admin/careers/${APP_ID}`);
    const ownerBody = await ownerRes.json();
    expect(ownerRes.status).toBe(200);
    expect(ownerBody.application.interview_url).toBe(url);
    expect(ownerBody.application.comms_history[0].body).toContain(TOKEN);
  });

  test('changing applicant email or phone via PATCH /:id/contact invalidates pending interview invite handoff', async () => {
    mockDb.__setRows([appRow({
      status: 'reviewed',
      contact_snapshot: { name: 'Jane Doe', phone: '9415550142', email: 'typo@example.com', city: 'Sarasota' },
    })]);

    let eligibilityBeforeEdit = null;
    let eligibilityAfterEmailEdit = null;
    mockSendStageComms.mockImplementationOnce(async (_app, _stage, opts) => {
      eligibilityBeforeEdit = await opts.stillEligible();
      // Simulate admin correcting the applicant's email before provider handoff completes.
      const patchRes = await fetch(`${base}/api/admin/careers/${APP_ID}/contact`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Jane Doe', phone: '9415550142', email: 'fixed@example.com', city: 'Sarasota' }),
      });
      expect(patchRes.status).toBe(200);
      eligibilityAfterEmailEdit = await opts.stillEligible();
      return { sms: 'sent', email: 'stale' };
    });

    const res = await patch(APP_ID, { status: 'interview', notify: { sms: true, email: true } });
    expect(res.status).toBe(200);
    expect(eligibilityBeforeEdit).toBe(true);
    expect(eligibilityAfterEmailEdit).toBe(false);
  });

  test('PATCH /:id/prehire-checks updates allowlisted check, logs status_history, sends zero comms, and rejects invalid keys', async () => {
    mockDb.__setRows([appRow({
      id: APP_ID,
      status: 'interview',
      contact_snapshot: { name: 'Alex Tester', phone: '9415550199', email: 'alex@example.com', city: 'Sarasota' },
      prehire_checks: {},
    })]);

    const bad = await fetch(`${base}/api/admin/careers/${APP_ID}/prehire-checks`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'social_media', done: true }),
    });
    expect(bad.status).toBe(400);

    const okRes = await fetch(`${base}/api/admin/careers/${APP_ID}/prehire-checks`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'fdle_reviewed', done: true, initials: 'AB', note: 'Clear — saved in Staff Docs' }),
    });
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.application.prehire_checks.fdle_reviewed).toMatchObject({ done: true, initials: 'AB', note: 'Clear — saved in Staff Docs' });
    expect(body.application.prehire_checks.fdle_reviewed.checked_at).toBeTruthy();
    expect(body.application.status_history.at(-1).note).toContain('FDLE Florida criminal check');
    expect(mockSendStageComms).not.toHaveBeenCalled();
  });
});
