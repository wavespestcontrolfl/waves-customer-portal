const http = require('http');
const express = require('express');

async function postJson(app, urlPath, body) {
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = srv.address();
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

const {
  isSameDrivewayPair,
  partitionSameDrivewayStops,
  partitionSharedArrivalGroups,
  syncSameDrivewaySiblings,
  resolveSameDrivewayCostShare,
  applySameDrivewayCostShare,
} = require('../services/same-driveway-siblings');

function dbReturning(rows) {
  return () => {
    const q = {
      where() { return q; },
      whereNull() { return q; },
      whereNotIn() { return q; },
      whereIn() { return q; },
      pluck: () => Promise.resolve([]), // linked_day_choices: nobody was unlinked
      select: () => Promise.resolve(rows),
    };
    return q;
  };
}

describe('same-driveway-siblings (PR 1A)', () => {
  const base = {
    id: '11111111-1111-4111-8111-111111111111',
    customer_id: 'cust-1',
    property_id: 'prop-1',
    technician_id: 'tech-1',
    scheduled_date: '2026-12-04',
    window_start: '06:00:00',
    visit_id: null,
  };

  describe('isSameDrivewayPair & partitionSameDrivewayStops', () => {
    it('matches exact same start time, <=120m windows, and local-midnight Date objects', () => {
      const sameTime = { ...base, id: '22222222-2222-4222-8222-222222222222', window_start: '06:00:00' };
      const adjacent = { ...base, id: '33333333-3333-4333-8333-333333333333', window_start: '08:00:00' };
      expect(isSameDrivewayPair(base, sameTime)).toBe(true);
      expect(isSameDrivewayPair(base, adjacent)).toBe(true);
      expect(isSameDrivewayPair({ ...base, scheduled_date: new Date(2026, 11, 4) }, sameTime)).toBe(true);
    });

    it('rejects >120m gap, NULL property_id, different property/tech/day, visit_id rows, and missing window', () => {
      expect(isSameDrivewayPair(base, { ...base, id: 'b', window_start: '09:00:00' })).toBe(false);
      expect(isSameDrivewayPair({ ...base, property_id: null }, { ...base, id: 'b', property_id: null })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', property_id: 'prop-2' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', technician_id: 'tech-2' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', scheduled_date: '2026-12-05' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', visit_id: 'visit-legacy' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', window_start: null })).toBe(false);
    });

    it('sorts NULL route_order after explicit route_order (matching COALESCE(route_order, 999)) and prevents chaining', () => {
      const a = { ...base, id: 'a', window_start: '08:00:00', route_order: 1 };
      const b = { ...base, id: 'b', window_start: '10:00:00', route_order: 2 };
      const c = { ...base, id: 'c', window_start: '12:00:00', route_order: null };
      const buckets = partitionSameDrivewayStops([c, b, a]);
      expect(buckets.map((bucket) => bucket.map((r) => r.id))).toEqual([['a', 'b'], ['c']]);
    });
  });

  describe('syncSameDrivewaySiblings — canonical writer delegation & zero-SMS guard', () => {
    const linking = process.env.GATE_LINKED_JOBS_ONE_INVOICE;
    beforeEach(() => { delete process.env.GATE_LINKED_JOBS_ONE_INVOICE; });
    afterAll(() => { if (linking !== undefined) process.env.GATE_LINKED_JOBS_ONE_INVOICE = linking; });

    it('delegates En Route and On Site to canonical track-transitions with SMS suppressed, _visitSibling, and state fences', async () => {
      const primary = { ...base, status: 'on_site', track_state: 'on_property' };
      const sib = {
        ...base,
        id: '22222222-2222-4222-8222-222222222222',
        status: 'confirmed',
        customer_confirmed: true,
      };
      const markEnRoute = jest.fn(async () => ({ ok: true, state: 'en_route', smsSent: false }));
      const markOnProperty = jest.fn(async () => ({ ok: true, state: 'on_property', arrivalSms: 'suppressed' }));

      const resEnRoute = await syncSameDrivewaySiblings(primary, 'en_route', {
        actorType: 'tech',
        actorId: 'tech-1',
        db: dbReturning([primary, sib]),
        transition: { markEnRoute, markOnProperty },
      });
      expect(resEnRoute.siblingIds).toEqual([sib.id]);
      expect(markEnRoute).toHaveBeenCalledWith(sib.id, {
        actorType: 'tech',
        actorId: 'tech-1',
        _visitSibling: true,
        expectTechnicianId: 'tech-1',
        syncOperationalStatus: true,
        suppressCustomerSms: true,
        keepCurrentJob: true,
        expect: { visitId: '', scheduledDate: '2026-12-04', status: 'confirmed', propertyId: 'prop-1' },
      });

      const resOnSite = await syncSameDrivewaySiblings(primary, 'on_site', {
        actorType: 'tech',
        actorId: 'tech-1',
        db: dbReturning([primary, sib]),
        transition: { markEnRoute, markOnProperty },
      });
      expect(resOnSite.siblingIds).toEqual([sib.id]);
      expect(markOnProperty).toHaveBeenCalledWith(sib.id, {
        actorType: 'tech',
        actorId: 'tech-1',
        actingTechId: 'tech-1',
        expectTechnicianId: 'tech-1',
        _visitSibling: true,
        suppressArrivalSms: true,
        expect: { visitId: '', scheduledDate: '2026-12-04', status: 'confirmed', propertyId: 'prop-1' },
      });
    });

    it('with linking switched off, an En route marks the jobs booked close by, but not one with its own on-site contact', async () => {
      const contacts = jest.spyOn(require('../services/call-visit-recipient'), 'visitsWithOwnOnSite').mockResolvedValueOnce([]).mockResolvedValueOnce(['near']);
      const marked = async () => (await syncSameDrivewaySiblings(base, 'en_route', {
        db: dbReturning([base, { ...base, id: 'near', status: 'confirmed' }]), transition: { markEnRoute: jest.fn(async () => ({ ok: true })) },
      })).siblingIds;
      expect(await marked()).toEqual(['near']);
      expect(await marked()).toEqual([]);
      contacts.mockRestore();
    });

    it('with the links unreadable, an En route marks nobody and an arrival the jobs booked close by', async () => {
      process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true';
      const advance = jest.fn(async () => ({ ok: true }));
      const spy = jest.spyOn(require('../services/linked-day-arrival'), 'linkedIdsToWatch').mockRejectedValue(new Error('down'));
      const sync = (kind) => syncSameDrivewaySiblings(base, kind, {
        db: dbReturning([base, { ...base, id: 'near', status: 'confirmed' }]), transition: { markEnRoute: advance, markOnProperty: advance },
      });
      expect([(await sync('en_route')).siblingIds, (await sync('on_site')).siblingIds]).toEqual([[], ['near']]);
      spy.mockRestore();
    });

    it('with the on-site contacts unreadable, leaves a linked job to its own En route', async () => {
      process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true';
      const markEnRoute = jest.fn(async () => ({ ok: true }));
      const links = jest.spyOn(require('../services/linked-day-arrival'), 'linkedIdsToWatch').mockResolvedValue([base.id, 'near']);
      const contacts = jest.spyOn(require('../services/call-visit-recipient'), 'visitsWithOwnOnSite').mockRejectedValue(new Error('down'));
      const res = await syncSameDrivewaySiblings(base, 'en_route', {
        linkedOnly: true, db: dbReturning([base, { ...base, id: 'near', status: 'confirmed' }]), transition: { markEnRoute },
      });
      expect(contacts).toHaveBeenCalledTimes(1);
      expect([res.siblingIds, markEnRoute.mock.calls]).toEqual([[], []]);
      links.mockRestore(); contacts.mockRestore();
    });

    it('never advances held siblings, non-transitive outside-bucket rows, or rows refused by canonical hold/stale guards', async () => {
      const prevGate = process.env.GATE_VISIT_HOLD;
      process.env.GATE_VISIT_HOLD = 'true';
      try {
        const rowA = { ...base, id: '11111111-1111-4111-8111-111111111111', window_start: '08:00:00', route_order: 1, status: 'completed' };
        const rowB = { ...base, id: '22222222-2222-4222-8222-222222222222', window_start: '10:00:00', route_order: 2, status: 'confirmed' };
        const rowC = { ...base, id: '33333333-3333-4333-8333-333333333333', window_start: '12:00:00', route_order: null, status: 'confirmed', customer_confirmed: true };
        const heldSib = { ...base, id: '44444444-4444-4444-8444-444444444444', window_start: '10:00:00', route_order: 2, status: 'confirmed', held_at: '2026-12-03T12:00:00Z', customer_confirmed: true };
        const racedHold = { ...base, id: '55555555-5555-4555-8555-555555555555', window_start: '10:00:00', route_order: 2, status: 'confirmed', held_at: null, customer_confirmed: true };

        const markOnProperty = jest.fn(async () => ({ ok: false, reason: 'visit_on_hold' }));
        const out = await syncSameDrivewaySiblings(rowB, 'on_site', {
          actorId: 'tech-1',
          db: dbReturning([rowA, rowB, rowC, heldSib, racedHold]),
          transition: { markEnRoute: jest.fn(), markOnProperty },
        });
        expect(out.siblingIds).toEqual([]);
        // rowC is in a separate bucket ([C]) and heldSib is pre-skipped; only racedHold reaches canonical writer which refuses with visit_on_hold
        expect(markOnProperty).toHaveBeenCalledTimes(1);
        expect(markOnProperty.mock.calls[0][0]).toBe(racedHold.id);
      } finally {
        if (prevGate === undefined) delete process.env.GATE_VISIT_HOLD;
        else process.env.GATE_VISIT_HOLD = prevGate;
      }
    });

    it('fences markEnRoute against sibling reassignment both before and during the atomic CAS write', async () => {
      jest.resetModules();
      const setTechJobStatus = jest.fn(async () => {});
      const whereCalls = [];
      let loadCount = 0;
      const rows = [
        // Case 1: reassigned before initial load
        { id: 'sib-reassigned', technician_id: 'tech-2', status: 'confirmed', track_state: 'scheduled', scheduled_date: '2026-12-04', visit_id: null },
        // Case 2: matches tech-1 on load, CAS misses (0 rows), fresh read shows tech-2 now en_route
        { id: 'sib-raced', technician_id: 'tech-1', status: 'confirmed', track_state: 'scheduled', scheduled_date: '2026-12-04', visit_id: null },
        { id: 'sib-raced', technician_id: 'tech-2', status: 'en_route', track_state: 'en_route', scheduled_date: '2026-12-04', visit_id: null },
      ];
      const makeBuilder = () => {
        const b = {
          where(...args) { whereCalls.push(args); return b; },
          whereIn() { return b; },
          leftJoin() { return b; },
          select() { return b; },
          forUpdate() { return b; },
          first: () => Promise.resolve(rows[loadCount++]),
          update: () => Promise.resolve(0),
        };
        return b;
      };
      const dbMock = Object.assign(() => makeBuilder(), {
        transaction: async (fn) => fn(Object.assign(() => makeBuilder(), { raw: jest.fn(async () => ({ rows: [] })) })),
      });
      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/street-level-hold', () => ({ isStreetLevelHoldVisit: jest.fn(async () => false) }));
      jest.doMock('../services/visit-hold', () => ({ isVisitHeld: jest.fn(async () => false) }));
      jest.doMock('../services/tech-status', () => ({ setTechJobStatus }));
      const { markEnRoute } = require('../services/track-transitions');

      const r1 = await markEnRoute('sib-reassigned', {
        _visitSibling: true,
        expectTechnicianId: 'tech-1',
        suppressCustomerSms: true,
        syncOperationalStatus: true,
        expect: { visitId: '', scheduledDate: '2026-12-04', status: 'confirmed' },
      });
      expect(r1).toEqual({ ok: false, reason: 'technician_changed' });

      const r2 = await markEnRoute('sib-raced', {
        _visitSibling: true,
        expectTechnicianId: 'tech-1',
        suppressCustomerSms: true,
        syncOperationalStatus: true,
        expect: { visitId: '', scheduledDate: '2026-12-04', status: 'confirmed' },
      });
      expect(r2).toEqual({ ok: false, reason: 'technician_changed' });
      expect(whereCalls.some((c) => c[0] === 'technician_id' && c[1] === 'tech-1')).toBe(true);
      expect(setTechJobStatus).not.toHaveBeenCalled();
    });
  });

  describe('resolveSameDrivewayCostShare — consistent arrival partition & override guard', () => {
    it('gives drive cost to Visit 1 only and allocates non-overlapping 25m + 25m = 50m (not 75m)', async () => {
      const arrived = '2026-12-04T18:00:00.000Z';
      const v1 = { ...base, id: '11111111-1111-4111-8111-111111111111', status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:25:00.000Z' };
      const v2 = { ...base, id: '22222222-2222-4222-8222-222222222222', status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:50:00.000Z' };

      const share1 = await resolveSameDrivewayCostShare(dbReturning([v1, v2]), v1);
      const share2 = await resolveSameDrivewayCostShare(dbReturning([v1, v2]), v2);
      expect(share1).toEqual({ ownsDriveCost: true, effectiveStartTime: arrived });
      expect(share2.ownsDriveCost).toBe(false);
      expect(share2.allocatedLaborMinutes).toBe(25);
      expect(share2.effectiveStartTime.toISOString()).toBe('2026-12-04T18:25:00.000Z');
    });

    it('partitions 3 staggered arrivals monotonically without bridging earlier completed clusters', async () => {
      const a = { ...base, id: '11111111-1111-4111-8111-111111111111', status: 'completed', actual_start_time: '2026-12-04T18:00:00.000Z', actual_end_time: '2026-12-04T18:30:00.000Z' };
      const b = { ...base, id: '22222222-2222-4222-8222-222222222222', status: 'completed', actual_start_time: '2026-12-04T18:05:00.000Z', actual_end_time: '2026-12-04T18:50:00.000Z' };
      const c = { ...base, id: '33333333-3333-4333-8333-333333333333', status: 'completed', actual_start_time: '2026-12-04T18:12:00.000Z', actual_end_time: '2026-12-04T18:40:00.000Z' };

      // All within 15m of anchor A (18:00) -> single cluster in completion order [A, C, B]
      expect(partitionSharedArrivalGroups([c, a, b]).map((g) => g.map((r) => r.id))).toEqual([[a.id, c.id, b.id]]);
      const sA = await resolveSameDrivewayCostShare(dbReturning([a, b, c]), a);
      const sB = await resolveSameDrivewayCostShare(dbReturning([a, b, c]), b);
      const sC = await resolveSameDrivewayCostShare(dbReturning([a, b, c]), c);
      expect([sA.ownsDriveCost, sB.ownsDriveCost, sC.ownsDriveCost]).toEqual([true, false, false]);
      expect(sC.allocatedLaborMinutes).toBe(10);
      expect(sB.allocatedLaborMinutes).toBe(10);

      // Bridging check: A (18:00->18:30), C (18:20->18:40, >15m after A), B (18:10->18:50).
      // When B completes third, it joins A without bridging C into A's cluster, so C's prior persisted cost stays unchanged.
      const cLate = { ...c, actual_start_time: '2026-12-04T18:20:00.000Z', actual_end_time: '2026-12-04T18:40:00.000Z' };
      const bBridge = { ...b, actual_start_time: '2026-12-04T18:10:00.000Z', actual_end_time: '2026-12-04T18:50:00.000Z' };
      const beforeB = await resolveSameDrivewayCostShare(dbReturning([a, cLate]), cLate);
      const afterB = await resolveSameDrivewayCostShare(dbReturning([a, cLate, bBridge]), cLate);
      expect(beforeB).toBeNull();
      expect(afterB).toBeNull();
      const sBridge = await resolveSameDrivewayCostShare(dbReturning([a, cLate, bBridge]), bBridge);
      expect(sBridge.ownsDriveCost).toBe(false);
      expect(sBridge.allocatedLaborMinutes).toBe(20);
    });

    it('preserves early labor span when a later arrival finishes first (18:00-18:50 + 18:10-18:30 = 20m + 30m = 50m)', async () => {
      const a = { ...base, id: '11111111-1111-4111-8111-111111111111', status: 'completed', actual_start_time: '2026-12-04T18:00:00.000Z', actual_end_time: '2026-12-04T18:50:00.000Z' };
      const b = { ...base, id: '22222222-2222-4222-8222-222222222222', status: 'completed', actual_start_time: '2026-12-04T18:10:00.000Z', actual_end_time: '2026-12-04T18:30:00.000Z' };

      const sB = await resolveSameDrivewayCostShare(dbReturning([a, b]), b);
      const sA = await resolveSameDrivewayCostShare(dbReturning([a, b]), a);
      expect(sB).toEqual({ ownsDriveCost: true, effectiveStartTime: b.actual_start_time });
      expect(sA.ownsDriveCost).toBe(false);
      // A keeps 18:00-18:10 (10m) + 18:30-18:50 (20m) = 30m so B(20m) + A(30m) = 50m union
      expect(sA.allocatedLaborMinutes).toBe(30);
      expect(sA.effectiveStartTime.toISOString()).toBe('2026-12-04T18:00:00.000Z');
    });

    it('allocates exact 5m, 0m, and caps non-overlapping 15m arrivals without inflating to estimate', async () => {
      const arrived = '2026-12-04T18:00:00.000Z';
      const v1 = { ...base, id: '11111111-1111-4111-8111-111111111111', status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:45:00.000Z' };
      const v2FiveMin = { ...base, id: '22222222-2222-4222-8222-222222222222', status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:50:00.000Z' };
      const v2SameMin = { ...v2FiveMin, actual_end_time: '2026-12-04T18:45:00.000Z' };

      const s5 = await resolveSameDrivewayCostShare(dbReturning([v1]), v2FiveMin);
      const s0 = await resolveSameDrivewayCostShare(dbReturning([v1]), v2SameMin);
      expect(s5.allocatedLaborMinutes).toBe(5);
      expect(s0.allocatedLaborMinutes).toBe(0);

      const v1Short = { ...v1, actual_end_time: '2026-12-04T18:05:00.000Z' };
      const v2LaterStart = { ...v2FiveMin, arrived_at: '2026-12-04T18:10:00.000Z', actual_start_time: '2026-12-04T18:10:00.000Z', actual_end_time: '2026-12-04T18:40:00.000Z' };
      const sCap = await resolveSameDrivewayCostShare(dbReturning([v1Short]), v2LaterStart);
      expect(sCap.ownsDriveCost).toBe(false);
      expect(sCap.allocatedLaborMinutes).toBe(30);
    });

    it('keeps drive deduplication (ownsDriveCost: false) even when office overrideLaborMinutes or allocatedLaborMinutes is set', async () => {
      const arrived = '2026-12-04T18:00:00.000Z';
      const v1 = { ...base, id: '11111111-1111-4111-8111-111111111111', status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:25:00.000Z' };
      const v2 = { ...base, id: '22222222-2222-4222-8222-222222222222', status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:50:00.000Z' };

      const withOverride = await applySameDrivewayCostShare(dbReturning([v1]), v2, { overrideLaborMinutes: 35 });
      expect(withOverride.ownsDriveCost).toBe(false);
      expect(withOverride.effectiveStartTime).toBe(arrived);
      expect(withOverride.effectiveAllocatedLabor).toBeUndefined();

      const withAllocated = await applySameDrivewayCostShare(dbReturning([v1]), v2, { allocatedLaborMinutes: 18 });
      expect(withAllocated.ownsDriveCost).toBe(false);
      expect(withAllocated.effectiveAllocatedLabor).toBe(18);
    });

    it('returns null when sibling is at a different property', async () => {
      const arrived = '2026-12-04T18:00:00.000Z';
      const v1 = { ...base, status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:25:00.000Z' };
      const otherHome = { ...v1, id: '22222222-2222-4222-8222-222222222222', property_id: 'prop-2' };
      expect(await resolveSameDrivewayCostShare(dbReturning([otherHome]), v1)).toBeNull();
    });

    it('counts shared time once for linked jobs booked hours apart, and leaves a real second trip whole', async () => {
      const at = (clock) => `2026-12-04T${clock}:00.000Z`;
      const job = (id, windowStart, arrivedAt, endedAt) => ({
        ...base, id, window_start: windowStart, status: 'completed', arrived_at: arrivedAt, actual_start_time: arrivedAt, actual_end_time: endedAt,
      });
      const first = job('a', '08:00:00', at('13:00'), at('13:30'));
      const second = job('b', '13:00:00', at('13:00'), at('14:15'));
      expect(await resolveSameDrivewayCostShare(dbReturning([second]), first)).toMatchObject({ ownsDriveCost: true });
      expect(await resolveSameDrivewayCostShare(dbReturning([first]), second)).toMatchObject({ ownsDriveCost: false, allocatedLaborMinutes: 45 });
      expect(await resolveSameDrivewayCostShare(dbReturning([first]), job('b', '13:00:00', at('18:00'), at('19:00')))).toBeNull();
    });
  });

  describe('POST /api/tech/services/:id/not-done-alert', () => {
    const validId = '11111111-1111-4111-8111-111111111111';
    let app;
    let mockSvc;
    let raiseMock;
    let updateCalled;

    beforeEach(() => {
      jest.resetModules();
      updateCalled = false;
      raiseMock = jest.fn(async () => ({ id: 'notif-1' }));
      mockSvc = {
        id: validId,
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        status: 'on_site',
        scheduled_date: '2026-12-04',
        window_start: '06:00:00',
        service_type: 'Termite Foam',
        customer_first_name: 'Fibi',
        customer_last_name: 'Valerio',
        tech_name: 'Matt Test',
      };

      jest.doMock('../models/db', () => () => {
        const q = {
          leftJoin() { return q; },
          where() { return q; },
          first: () => Promise.resolve(mockSvc),
          update: () => { updateCalled = true; return Promise.resolve(1); },
        };
        return q;
      });
      jest.doMock('../middleware/admin-auth', () => ({
        ...jest.requireActual('../middleware/admin-auth'),
        adminAuthenticate: (req, _res, next) => {
          req.technicianId = 'tech-1';
          req.techRole = 'technician';
          req.technician = { id: 'tech-1', name: 'Matt Test' };
          next();
        },
        requireTechOrAdmin: (_req, _res, next) => next(),
      }));
      jest.doMock('../services/technician-visit-scope', () => ({
        technicianVisitRowInScope: (req, row) => String(row.technician_id) === String(req.technicianId),
      }));
      jest.doMock('../services/admin-alert-compose', () => ({
        ...jest.requireActual('../services/admin-alert-compose'),
        raiseAdminAlert: raiseMock,
      }));

      const router = require('../routes/tech-track');
      app = express();
      app.use(express.json());
      app.use('/api/tech/services', router);
    });

    it('raises a Schedule needs-you bell scoped to the scheduled attempt and gets a fresh key after reschedule', async () => {
      const res = await postJson(app, `/api/tech/services/${validId}/not-done-alert`, {
        reason: 'Customer asked to hold foam until attic dries',
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, notifiedOffice: true, visitStatus: 'on_site' });
      expect(updateCalled).toBe(false);
      const [category, spec, opts] = raiseMock.mock.calls[0];
      expect(category).toBe('schedule');
      expect(spec.area).toBe('Schedule');
      expect(spec.severity).toBe('needs-you');
      expect(spec.link).toBe(`/admin/dispatch?tab=schedule&date=2026-12-04&appointment=${validId}`);
      expect(opts.dedupeKey).toBe(`tech_not_done_visit:${validId}:2026-12-04:06:00`);
      const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
      expect(() => composeAdminAlert(spec)).not.toThrow();

      // After rescheduling the same appointment ID to a later date, a new alert gets a distinct dedupeKey
      mockSvc.scheduled_date = '2026-12-11';
      mockSvc.window_start = '08:00:00';
      const res2 = await postJson(app, `/api/tech/services/${validId}/not-done-alert`, { reason: 'Locked gate' });
      expect(res2.status).toBe(200);
      expect(raiseMock.mock.calls[1][2].dedupeKey).toBe(`tech_not_done_visit:${validId}:2026-12-11:08:00`);
      expect(raiseMock.mock.calls[1][1].link).toBe(`/admin/dispatch?tab=schedule&date=2026-12-11&appointment=${validId}`);
    });

    it('rejects unassigned tech (403), terminal visit (409), and invalid UUID (404)', async () => {
      mockSvc.technician_id = 'other-tech';
      expect((await postJson(app, `/api/tech/services/${validId}/not-done-alert`)).status).toBe(403);
      mockSvc.technician_id = 'tech-1';
      mockSvc.status = 'completed';
      expect((await postJson(app, `/api/tech/services/${validId}/not-done-alert`)).status).toBe(409);
      expect((await postJson(app, '/api/tech/services/not-a-uuid/not-done-alert')).status).toBe(404);
      expect(raiseMock).not.toHaveBeenCalled();
    });
  });
});
