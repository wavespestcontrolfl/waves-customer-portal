'use strict';

const express = require('express');
const {
  OFFER_SMS_MESSAGE_TYPES,
  isQualifiedLeadRow,
  filterQualifiedLeadCalls,
  isAssessmentService,
  normalizeAreaTown,
  countTechCapacityStops,
  buildAreaCapacityReport,
  computeWeeklyPromiseLedger,
} = require('../services/call-capacity-promise-ledger');

describe('Phase 2b: Matt Area-Capacity View & Weekly 15-Minute Promise Ledger', () => {
  test('excludes South Hillsborough, Punta Gorda, and DeSoto towns/ZIPs while normalizing served SWFL towns', () => {
    expect(normalizeAreaTown('bradenton', '34210')).toBe('Bradenton');
    expect(normalizeAreaTown('', '34202')).toBe('Bradenton');
    expect(normalizeAreaTown('Lakewood Ranch', '34211')).toBe('Lakewood Ranch');
    expect(normalizeAreaTown('Ruskin', '33570')).toBeNull();
    expect(normalizeAreaTown('Riverview', '33578')).toBeNull();
    expect(normalizeAreaTown('Punta Gorda', '33950')).toBeNull();
    expect(normalizeAreaTown('Arcadia', '34266')).toBeNull();
    expect(normalizeAreaTown('Miami', '33101')).toBeNull();
    expect(normalizeAreaTown('Miami', '')).toBeNull();
    expect(normalizeAreaTown('', '33570')).toBeNull();
    // Shared/border ZIP 33982 without explicit served town must not blindly pass via zipToCity
    expect(normalizeAreaTown('', '33982')).toBeNull();
    expect(normalizeAreaTown('Unknown', '34210')).toBeNull();
  });

  test('never misclassifies paid WDO inspection as a free Waves Assessment, collapses co-visits, and respects absences/blackouts', () => {
    expect(isAssessmentService('Waves Assessment')).toBe(true);
    expect(isAssessmentService('Lawn Inspection', 'lawn_inspection')).toBe(true);
    expect(isAssessmentService('WDO Real Estate Inspection')).toBe(false);
    expect(isAssessmentService('Wood Destroying Organism Inspection')).toBe(false);
    expect(isAssessmentService('Quarterly Pest Control')).toBe(false);

    const dates = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27'];
    const techs = [
      { id: 't-1', name: 'Tech One', work_days: [1, 2, 3, 4, 5, 6], shift_start: '08:00', shift_end: '16:00', ramp_extra_minutes: 0 },
      { id: 't-2', name: 'Tech Two', work_days: [1, 2, 3, 4, 5, 6], shift_start: '08:00', shift_end: '16:00', ramp_extra_minutes: 20 },
    ];
    expect(countTechCapacityStops(techs[0], dates).plannedStops).toBe(48);
    expect(countTechCapacityStops(techs[1], dates).plannedStops).toBe(36);
    expect(countTechCapacityStops(techs[0], dates, {
      absentDays: new Set(['t-1:2026-12-22']),
      blackoutDates: new Set(['2026-12-25']),
    }).plannedStops).toBe(32);

    const report = buildAreaCapacityReport({
      techs,
      dates,
      visits: [
        // Two co-visit rows sharing visit_id consume ONE physical stop
        { id: 'v-1a', visit_id: 'grp-1', technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-12-22', service_type: 'Quarterly Pest Control', service_address_city: 'Bradenton', service_address_zip: '34210' },
        { id: 'v-1b', visit_id: 'grp-1', technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-12-22', service_type: 'Mosquito Control', service_address_city: 'Bradenton', service_address_zip: '34210' },
        { id: 'v-2', technician_id: 't-2', status: 'confirmed', scheduled_date: '2026-12-23', service_type: 'Waves Assessment', service_address_city: 'Sarasota', service_address_zip: '34232' },
        // Free callback occupies capacity without inflating paid counts; unassigned stop reduces fleet open capacity
        { id: 'v-3-cb', technician_id: 't-1', status: 'confirmed', is_callback: true, scheduled_date: '2026-12-23', service_type: 'Quarterly Pest Control', service_address_city: 'Bradenton', service_address_zip: '34210' },
        { id: 'v-4-unassigned', technician_id: null, status: 'pending', scheduled_date: '2026-12-24', service_type: 'Quarterly Pest Control', service_address_city: 'Bradenton', service_address_zip: '34210' },
        // Completed today (as Postgres Date object) must NOT consume already elapsed capacity twice
        { id: 'v-5-done', technician_id: 't-1', status: 'completed', scheduled_date: new Date('2026-12-21T05:00:00Z'), service_type: 'Quarterly Pest Control', service_address_city: 'Bradenton', service_address_zip: '34210' },
      ],
      now: new Date('2026-12-21T15:00:00Z'), // Mon 10:00 AM ET -> 6 remaining stops on Mon for t-1, 4 on Mon for t-2
      openLeads: [
        { id: 'l-1', city: 'Sarasota', zip: '34232', service_interest: 'Waves Assessment' },
        { id: 'l-2', city: 'Bradenton', zip: '34210', service_interest: 'WDO Inspection' }, // paid!
        { id: 'l-3', city: 'Bradenton', zip: '34210', service_interest: 'Quarterly Pest Control' },
        { id: 'l-4', city: 'Ruskin', zip: '33570', service_interest: 'Quarterly Pest Control' },
        { id: 'l-5', city: 'Miami', zip: '33101', service_interest: 'Quarterly Pest Control' },
      ],
    });

    // t-1 planned = 6 (today remaining) + 40 = 46; remainingBooked = 2 (v-1, v-3-cb; v-5-done completed today doesn't double-count) -> 44 open
    // t-2 planned = 4 (today remaining) + 30 = 34; remainingBooked = 1 (v-2) -> 33 open
    // minus 1 unassigned stop (v-4-unassigned) -> 76 fleet open stops
    expect(report.totalPlannedStops).toBe(80);
    expect(report.totalPaidStops).toBe(3);
    expect(report.totalAssessmentStops).toBe(1);
    expect(report.totalOpenStops).toBe(76);
    expect(report.areas.map((a) => a.town)).toEqual(['Bradenton', 'Sarasota']);
    expect(report.areas[0]).toMatchObject({ town: 'Bradenton', paidLeads: 2, assessmentLeads: 0, priority: 'fill_paid_first' });
    expect(report.areas[1]).toMatchObject({ town: 'Sarasota', paidLeads: 0, assessmentLeads: 1, priority: 'open_for_assessments' });
  });

  test('computes weekly 15-minute promise ledger with repeat-caller dedupe, pending <15m exclusion, and strict visit attribution', () => {
    const empty = computeWeeklyPromiseLedger({ calls: [], fromDate: '2026-12-13', toDate: '2026-12-19' });
    expect(empty.promisePct).toBeNull();
    expect(empty.medianMinutes).toBeNull();

    const NOW = new Date('2026-12-18T17:40:00Z');
    const ledger = computeWeeklyPromiseLedger({
      fromDate: '2026-12-12',
      toDate: '2026-12-18',
      now: NOW,
      calls: [
        { id: 'c-1', customer_id: 'cu-1', phone_key: '9415550101', started_at: '2026-12-18T14:00:00Z' },
        // Repeat call from same phone: booking linked to SECOND call (c-1-dup) at +8m still counts toward first call's 15m deadline
        { id: 'c-1-dup', customer_id: 'cu-1', phone_key: '9415550101', started_at: '2026-12-18T14:05:00Z' },
        { id: 'c-2', customer_id: 'cu-2', phone_key: '9415550102', started_at: '2026-12-18T15:00:00Z' },
        { id: 'c-3', customer_id: null, phone_key: '9415550103', started_at: '2026-12-18T16:00:00Z' },
        // Booking linked to ANOTHER call ('c-other') must NOT falsely clear c-4
        { id: 'c-4', customer_id: 'cu-4', phone_key: '9415550104', started_at: '2026-12-18T17:00:00Z' },
        // Disclaimed shared phone must NOT receive credit from an unrelated SMS to that shared number
        { id: 'c-disclaimed', customer_id: null, phone_key: '9415550103', caller_id_disclaimed: true, started_at: '2026-12-18T16:00:00Z' },
        // Call 3 minutes ago is still inside the 15-minute window -> pending, NOT missed
        { id: 'c-5-pending', customer_id: null, phone_key: '9415550105', started_at: '2026-12-18T17:37:00Z' },
      ],
      visits: [
        { source_call_log_id: 'c-1-dup', customer_id: 'cu-1', created_at: '2026-12-18T14:08:00Z' },
        { source_call_log_id: 'c-other', customer_id: 'cu-4', created_at: '2026-12-18T17:01:00Z' },
      ],
      estimates: [
        { customer_id: 'cu-2', phone_key: '9415550102', sent_at: '2026-12-18T15:08:00Z' },
      ],
      outboundSms: [
        { phone_key: '9415550103', created_at: '2026-12-18T16:12:00Z' },
        { phone_key: '9415550104', created_at: '2026-12-18T17:30:00Z' },
      ],
    });
    expect(OFFER_SMS_MESSAGE_TYPES).toEqual(expect.arrayContaining(['call_booking_link_text', 'voicemail_quote_link', 'call_route_slot_offer', 'call_price_link']));
    expect(OFFER_SMS_MESSAGE_TYPES).not.toContain('missed_call_text_back');
    expect(OFFER_SMS_MESSAGE_TYPES).not.toContain('auto_reply');

    // Per-day clamping + physical-stop key includes tech & date (split frozen visit_id stays 2 stops)
    const clamped = buildAreaCapacityReport({
      techs: [{ id: 't-1', name: 'Tech One', work_days: [1, 2], shift_start: '08:00', shift_end: '16:00', ramp_extra_minutes: 0 }],
      dates: ['2026-12-21', '2026-12-22'],
      visits: [
        ...Array.from({ length: 10 }, (_, idx) => ({
          id: `mon-${idx}`, visit_id: idx === 0 ? 'split-grp' : null, technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-12-21',
          service_type: 'Quarterly Pest Control', service_address_city: 'Bradenton', service_address_zip: '34210',
        })),
        // Same visit_id moved to Tuesday must NOT collapse into Monday's physical stop
        { id: 'tue-split', visit_id: 'split-grp', technician_id: 't-1', status: 'confirmed', scheduled_date: '2026-12-22', service_type: 'Mosquito Control', service_address_city: 'Bradenton', service_address_zip: '34210' },
      ],
    });
    expect(clamped.technicians[0].openStops).toBe(7);
    expect(clamped.totalOpenStops).toBe(7);

    // Durable delivered_at beats later resent sent_at, call_log_id credits alternate-number offer SMS,
    // and reservation-backed visits measure commitment time (booked_at) rather than hold created_at
    const altLedger = computeWeeklyPromiseLedger({
      fromDate: '2026-12-12',
      toDate: '2026-12-18',
      now: NOW,
      calls: [
        { id: 'c-resend', customer_id: 'cu-r', phone_key: '9415550201', started_at: '2026-12-18T14:00:00Z' },
        { id: 'c-alt', customer_id: null, phone_key: '9415550202', started_at: '2026-12-18T15:00:00Z' },
        { id: 'c-hold-late', customer_id: 'cu-hl', phone_key: '9415550203', started_at: '2026-12-18T15:00:00Z' },
        { id: 'c-hold-pre', customer_id: 'cu-hp', phone_key: '9415550204', started_at: '2026-12-18T15:00:00Z' },
        { id: 'c-ai-pend', customer_id: 'cu-ap', phone_key: '9415550205', started_at: '2026-12-18T15:00:00Z' },
      ],
      visits: [
        // Hold created at +10m but committed at +20m -> misses 15m promise!
        { source_call_log_id: null, customer_id: 'cu-hl', created_at: '2026-12-18T15:10:00Z', booked_at: '2026-12-18T15:20:00Z' },
        // Hold created 5m before call but committed at +6m -> earns 15m booking credit!
        { source_call_log_id: null, customer_id: 'cu-hp', created_at: '2026-12-18T14:55:00Z', booked_at: '2026-12-18T15:06:00Z' },
        // Unreviewed AI voice booking awaiting office approval must NOT earn booking credit!
        { source_call_log_id: 'c-ai-pend', customer_id: 'cu-ap', source_action: 'voice_agent', status: 'pending', customer_confirmed: false, created_at: '2026-12-18T15:02:00Z', booked_at: '2026-12-18T15:02:00Z' },
      ],
      estimates: [
        { customer_id: 'cu-r', phone_key: '9415550201', delivered_at: '2026-12-18T14:06:00Z', sent_at: '2026-12-18T16:30:00Z' },
      ],
      outboundSms: [
        { call_log_id: 'c-alt', phone_key: '9415559999', created_at: '2026-12-18T15:04:00Z' },
      ],
    });
    expect(altLedger).toMatchObject({ totalQualifiedLeads: 5, promisedWithin15m: 3, bookedWithin15m: 1, quoteSentWithin15m: 1, offerSmsWithin15m: 1, missedPromise: 2, promisePct: 60 });

    // Explicitly disqualified stamped lead cannot be overridden by an unrelated qualified lead on the same phone
    const explicitDisq = filterQualifiedLeadCalls(
      [{ id: 'call-explicit-disq', stamped_lead_id: 'l-disq', customer_id: 'cu-ok', phone_key: '9415550199' }],
      [
        { id: 'l-ok', customer_id: 'cu-ok', is_qualified: true, disqualification_reason: null, first_name: 'Sam', last_name: 'Sample', address: '100 Oak St', email: 'sam@example.com', phone_key: '9415550199' },
        { id: 'l-disq', customer_id: 'cu-ok', is_qualified: false, disqualification_reason: 'spam', first_name: 'Sam', last_name: 'Sample', address: '100 Oak St', email: 'sam@example.com', phone_key: '9415550199' },
      ],
    );
    expect(explicitDisq).toEqual([]);

    // Lead qualification filter excludes incomplete or human-disqualified leads from denominator
    const qLeads = [
      { id: 'l-ok', customer_id: 'cu-ok', is_qualified: true, disqualification_reason: null, first_name: 'Sam', last_name: 'Sample', address: '100 Oak St', email: 'sam@example.com', phone_key: '9415550199' },
      { id: 'l-disq', customer_id: 'cu-disq', is_qualified: true, disqualification_reason: 'out_of_area', first_name: 'Bad', last_name: 'Lead', address: '100 Oak St', email: 'bad@example.com', phone_key: '9415550198' },
      { id: 'l-inc', customer_id: 'cu-inc', is_qualified: true, disqualification_reason: null, first_name: 'NoEmail', last_name: 'Lead', address: '100 Oak St', email: '', phone_key: '9415550197' },
    ];
    expect(isQualifiedLeadRow(qLeads[0])).toBe(true);
    expect(isQualifiedLeadRow(qLeads[1])).toBe(false);
    expect(isQualifiedLeadRow(qLeads[2])).toBe(false);
    const filtered = filterQualifiedLeadCalls([
      { id: 'call-ok', customer_id: 'cu-ok', phone_key: '9415550199' },
      { id: 'call-disq', customer_id: 'cu-disq', phone_key: '9415550198' },
      { id: 'call-inc', customer_id: 'cu-inc', phone_key: '9415550197' },
    ], qLeads);
    expect(filtered.map((c) => c.id)).toEqual(['call-ok']);
    expect(ledger).toMatchObject({
      totalQualifiedLeads: 6,
      pendingWithin15m: 1,
      promisedWithin15m: 3,
      promisePct: 60,
      bookedWithin15m: 1,
      quoteSentWithin15m: 1,
      offerSmsWithin15m: 1,
      missedPromise: 2,
      medianMinutes: 8,
    });
  });

  test('admin route enforces requireAdmin (403 for technician) and validates days parameter', async () => {
    jest.resetModules();
    let role = 'technician';
    jest.doMock('../middleware/admin-auth', () => ({
      adminAuthenticate: (req, _res, next) => { req.admin = { id: 'u-1', role }; next(); },
      requireAdmin: (req, res, next) => (req.admin?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })),
    }));
    jest.doMock('../services/call-capacity-promise-ledger', () => ({
      loadCallCapacityPromiseLedger: jest.fn(async ({ days }) => ({ days, areaCapacity: { areas: [] }, promiseLedger: { totalQualifiedLeads: 0 } })),
    }));

    const router = require('../routes/admin-call-capacity-ledger');
    const app = express();
    app.use('/api/admin/call-capacity-ledger', router);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const techRes = await fetch(`${base}/api/admin/call-capacity-ledger?days=7`);
      expect(techRes.status).toBe(403);

      role = 'admin';
      const badRes = await fetch(`${base}/api/admin/call-capacity-ledger?days=99`);
      expect(badRes.status).toBe(400);

      const okRes = await fetch(`${base}/api/admin/call-capacity-ledger?days=14`);
      expect(okRes.status).toBe(200);
      expect((await okRes.json()).days).toBe(14);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
