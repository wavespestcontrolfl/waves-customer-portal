jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  sendOne: jest.fn(async () => ({})),
}));
jest.mock('../models/db', () => {
  const qb = () => { throw new Error('db must not be touched when loaders are injected'); };
  qb.raw = () => { throw new Error('db.raw must not be touched when loaders are injected'); };
  return qb;
});
jest.mock('../services/ops-digest-fall-off', () => ({ retireIfClean: jest.fn(async () => {}) }));
const bell = { live: true, writeFails: false };
jest.mock('../services/ops-digest', () => ({
  deliverOpsDigest: jest.fn(async ({ sendEmail }) => {
    if (!bell.live || bell.writeFails) {
      const result = await sendEmail();
      return { ok: !(result && result.ok === false), channel: 'email', result, fallback: bell.live };
    }
    return { ok: true, channel: 'in_app' };
  }),
}));

const { deliverOpsDigest } = require('../services/ops-digest');
const sendgrid = require('../services/sendgrid-mail');
const { retireIfClean } = require('../services/ops-digest-fall-off');
const {
  runGeocodeReviewAlert,
  loadUnpinnedUpcomingBookedVisits,
  _private: { composeGeocodeReviewAlert },
} = require('../services/geocode-review-alert');

const visit = (visitId, scheduledDate = '2026-12-20', name = 'Alex R.', customerId = 'c1') => ({
  visitId,
  customerId,
  scheduledDate,
  name,
  serviceType: 'Quarterly Pest Control',
});

beforeEach(() => {
  jest.clearAllMocks();
  bell.live = true;
  bell.writeFails = false;
  sendgrid.isConfigured.mockReturnValue(true);
  process.env.GATE_GEOCODE_REVIEW = 'true';
  delete process.env.GEOCODE_REVIEW_ALERT_DISABLED;
  delete process.env.GEOCODE_REVIEW_ALERT_EMAIL;
});

afterAll(() => { delete process.env.GATE_GEOCODE_REVIEW; });

describe('composeGeocodeReviewAlert (72h booked visits missing map pin)', () => {
  test('an empty list composes nothing', () => {
    expect(composeGeocodeReviewAlert([])).toBeNull();
  });

  test('composes plural headline, concise summary, and schedule link', () => {
    const out = composeGeocodeReviewAlert([
      visit('v1', '2026-12-20', 'Alex R.', 'c1'),
      visit('v2', '2026-12-21', 'Pat S.', 'c2'),
      visit('v3', '2026-12-22', 'Sam T.', 'c3'),
    ]);
    expect(out.headline).toBe('Booked visits missing a map pin: 3 stops in next 72h');
    expect(out.summary).toBe('2026-12-20 Alex R. · 2026-12-21 Pat S. +1 more');
    expect(out.count).toBe(3);
    expect(out.text).toContain('/admin/dispatch?tab=schedule');
  });

  test('a single unpinned visit reads in the singular', () => {
    const out = composeGeocodeReviewAlert([visit('v1', '2026-12-20', 'Alex R.')]);
    expect(out.headline).toBe('Booked visits missing a map pin: 1 stop in next 72h');
    expect(out.summary).toBe('2026-12-20 · Alex R.');
  });

  test('item keys carry visitId and scheduledDate so reschedules or new stops ring cleanly', () => {
    const before = composeGeocodeReviewAlert([visit('v1', '2026-12-20')]);
    const after = composeGeocodeReviewAlert([visit('v1', '2026-12-21')]);
    expect(before.itemKeys).toEqual(['v1:2026-12-20']);
    expect(after.itemKeys).toEqual(['v1:2026-12-21']);
  });
});

describe('loadUnpinnedUpcomingBookedVisits', () => {
  test('returns empty without touching DB when GATE_GEOCODE_REVIEW is off', async () => {
    delete process.env.GATE_GEOCODE_REVIEW;
    const raw = jest.fn();
    const out = await loadUnpinnedUpcomingBookedVisits({ raw }, new Date('2026-12-19T14:00:00Z'));
    expect(out).toEqual([]);
    expect(raw).not.toHaveBeenCalled();
  });

  test('keeps only unpinned booked visits and ignores pinned visits, pinned properties, and non-divergent primary pins', async () => {
    const conn = {
      raw: jest.fn(async (sql, bindings) => {
        expect(sql).toMatch(/ss\.status IN \('pending', 'confirmed'\)/);
        expect(sql).toMatch(/LEFT JOIN LATERAL/);
        expect(bindings).toEqual(['2026-12-19', '2026-12-22']);
        return {
          rows: [
            // 1. Pinned directly on visit -> excluded
            { visit_id: 'v-pin', customer_id: 'c1', scheduled_date: '2026-12-20', visit_lat: 27.4, visit_lng: -82.4, first_name: 'Pinned', last_name: 'Visit' },
            // 2. Linked property pinned -> excluded
            { visit_id: 'v-prop', customer_id: 'c2', scheduled_date: '2026-12-20', property_id: 'p1', prop_lat: 27.42, prop_lng: -82.43, first_name: 'Pinned', last_name: 'Prop' },
            // 3. No property_id, non-divergent address, customer coords valid -> excluded
            {
              visit_id: 'v-cust', customer_id: 'c3', scheduled_date: '2026-12-20',
              service_address_line1: '100 Main St', customer_address_line1: '100 Main Street',
              customer_lat: 27.33, customer_lng: -82.53, first_name: 'Primary', last_name: 'Pinned',
            },
            // 4. Divergent stamped second property with no property_id or visit pin -> INCLUDED (must not borrow primary pin!)
            {
              visit_id: 'v-div', customer_id: 'c4', scheduled_date: '2026-12-20',
              service_address_line1: '999 Rental Way', customer_address_line1: '100 Main St',
              customer_lat: 27.33, customer_lng: -82.53, primary_prop_lat: 27.33, primary_prop_lng: -82.53,
              first_name: 'Second', last_name: 'Home', service_type: 'Rodent Control',
            },
            // 5. Completely unpinned booked visit -> INCLUDED
            {
              visit_id: 'v-miss', customer_id: 'c5', scheduled_date: '2026-12-21',
              first_name: 'Missing', last_name: 'Pin', service_type: 'Termite Inspection',
            },
          ],
        };
      }),
    };

    const out = await loadUnpinnedUpcomingBookedVisits(conn, new Date('2026-12-19T14:00:00Z'));
    expect(out.map((r) => r.visitId)).toEqual(['v-div', 'v-miss']);
    expect(out[0]).toMatchObject({ visitId: 'v-div', name: 'Second H.', scheduledDate: '2026-12-20', serviceType: 'Rodent Control' });
    expect(out[1]).toMatchObject({ visitId: 'v-miss', name: 'Missing P.', scheduledDate: '2026-12-21', serviceType: 'Termite Inspection' });
  });

  test('enforces exact 72h ET appointment-time window and does not let >200 pinned rows hide a later unpinned stop', async () => {
    // 2026-12-19 09:00 EST -> cutoff is 2026-12-22 09:00 EST
    const nowEst = new Date('2026-12-19T14:00:00Z');
    const pinnedRows = Array.from({ length: 205 }, (_, i) => ({
      visit_id: `v-pinned-${i}`,
      customer_id: `c-pin-${i}`,
      scheduled_date: '2026-12-20',
      window_start: '10:00:00',
      property_id: `p-${i}`,
      prop_lat: 27.4,
      prop_lng: -82.4,
      first_name: 'Pinned',
      last_name: 'Stop',
    }));
    const conn = {
      raw: jest.fn(async (sql) => {
        expect(sql).not.toMatch(/\bLIMIT\s+200\b/i);
        expect(sql).toMatch(/ss\.lat IS NULL OR ss\.lng IS NULL/);
        return {
          rows: [
            // Earlier same-day appointment (08:00 EST < 09:00 EST) -> excluded
            { visit_id: 'v-past-today', customer_id: 'c-a', scheduled_date: '2026-12-19', window_start: '08:00:00', first_name: 'Past', last_name: 'Today' },
            // >72h evening appointment (Dec 22 14:00 EST > Dec 22 09:00 EST) -> excluded
            { visit_id: 'v-over-72h', customer_id: 'c-b', scheduled_date: '2026-12-22', window_start: '14:00:00', first_name: 'Too', last_name: 'Far' },
            ...pinnedRows,
            // Inside 72h (Dec 22 08:30 EST <= Dec 22 09:00 EST), sitting AFTER 205 pinned rows -> INCLUDED
            { visit_id: 'v-late-unpinned', customer_id: 'c-c', scheduled_date: '2026-12-22', window_start: '08:30:00', first_name: 'Late', last_name: 'Stop' },
          ],
        };
      }),
    };

    const out = await loadUnpinnedUpcomingBookedVisits(conn, nowEst);
    expect(out.map((r) => r.visitId)).toEqual(['v-late-unpinned']);
  });
});

describe('runGeocodeReviewAlert', () => {
  test('gate off: nothing is read or posted', async () => {
    delete process.env.GATE_GEOCODE_REVIEW;
    const loadUnpinnedBookedVisits = jest.fn(async () => [visit('v1')]);
    const result = await runGeocodeReviewAlert({ loadUnpinnedBookedVisits });
    expect(result).toEqual({ skipped: 'gated_off' });
    expect(loadUnpinnedBookedVisits).not.toHaveBeenCalled();
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('an empty list retires the standing bell', async () => {
    const result = await runGeocodeReviewAlert({ loadUnpinnedBookedVisits: async () => [] });
    expect(result).toEqual({ skipped: 'nothing_found' });
    expect(retireIfClean).toHaveBeenCalledWith('geocode-review', { lockKey: 'ops-digest:geocode-review' });
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('an unpinned booked visit posts one rolling bell linking to schedule', async () => {
    const result = await runGeocodeReviewAlert({
      loadUnpinnedBookedVisits: async () => [visit('v1', '2026-12-20', 'Alex R.', 'c1'), visit('v2', '2026-12-21', 'Pat S.', 'c2')],
    });
    expect(result.sent).toBe(true);
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    const call = deliverOpsDigest.mock.calls[0][0];
    expect(call).toMatchObject({
      key: 'geocode-review',
      link: '/admin/dispatch?tab=schedule',
      dedupeKey: 'ops-digest:geocode-review',
      refreshOnDedupe: true,
      fallOff: true,
      count: 2,
      itemKeys: ['v1:2026-12-20', 'v2:2026-12-21'],
      headline: 'Booked visits missing a map pin: 2 stops in next 72h',
    });
  });

  test('the kill switch stops the post but still reports what it would have sent', async () => {
    process.env.GEOCODE_REVIEW_ALERT_DISABLED = '1';
    const result = await runGeocodeReviewAlert({ loadUnpinnedBookedVisits: async () => [visit('v1')] });
    expect(result.skipped).toBe('disabled');
    expect(result.count).toBe(1);
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('a failed read is reported, never posted as clean', async () => {
    const result = await runGeocodeReviewAlert({ loadUnpinnedBookedVisits: async () => { throw new Error('boom'); } });
    expect(result).toEqual({ skipped: 'query_failed' });
    expect(retireIfClean).not.toHaveBeenCalled();
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('with the in-app bell dark, the email fallback is throttled to one per window', async () => {
    bell.live = false;
    const result = await runGeocodeReviewAlert({
      loadUnpinnedBookedVisits: async () => [visit('v1')],
      emailFallbackRecently: async () => true,
    });
    expect(result.skipped).toBe('recent_send');
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
  });

  test('with the in-app bell dark, an email is sent and the throttle stamped', async () => {
    bell.live = false;
    const stampEmailFallback = jest.fn(async () => {});
    const result = await runGeocodeReviewAlert({
      loadUnpinnedBookedVisits: async () => [visit('v1')],
      emailFallbackRecently: async () => false,
      stampEmailFallback,
    });
    expect(result.sent).toBe(true);
    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
    expect(stampEmailFallback).toHaveBeenCalledTimes(1);
  });

  test('with the bell dark, a non-internal email recipient is refused (owner inboxes only)', async () => {
    bell.live = false;
    process.env.GEOCODE_REVIEW_ALERT_EMAIL = 'someone@example.com';
    const result = await runGeocodeReviewAlert({
      loadUnpinnedBookedVisits: async () => [visit('v1')],
      emailFallbackRecently: async () => false,
    });
    expect(result.skipped).toBe('recipient');
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
  });

  test('a failed bell write falls back to email with the recipient guard still enforced', async () => {
    bell.writeFails = true;
    process.env.GEOCODE_REVIEW_ALERT_EMAIL = 'someone@example.com';
    const result = await runGeocodeReviewAlert({
      loadUnpinnedBookedVisits: async () => [visit('v1')],
      emailFallbackRecently: async () => false,
    });
    expect(result.skipped).toBe('recipient');
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
  });

  test('a failed bell write is throttled and stamped like any email fallback', async () => {
    bell.writeFails = true;
    const stampEmailFallback = jest.fn(async () => {});
    const first = await runGeocodeReviewAlert({
      loadUnpinnedBookedVisits: async () => [visit('v1')],
      emailFallbackRecently: async () => false,
      stampEmailFallback,
    });
    expect(first.sent).toBe(true);
    expect(stampEmailFallback).toHaveBeenCalledTimes(1);
    const again = await runGeocodeReviewAlert({
      loadUnpinnedBookedVisits: async () => [visit('v1')],
      emailFallbackRecently: async () => true,
      stampEmailFallback,
    });
    expect(again.skipped).toBe('recent_send');
    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
  });

  test('with the bell live, an unconfigured mailer or outside recipient still posts the bell', async () => {
    sendgrid.isConfigured.mockReturnValue(false);
    process.env.GEOCODE_REVIEW_ALERT_EMAIL = 'someone@example.com';
    const result = await runGeocodeReviewAlert({ loadUnpinnedBookedVisits: async () => [visit('v1')] });
    expect(result.sent).toBe(true);
    expect(result.channel).toBe('in_app');
  });
});
