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
  syncSameDrivewaySiblings,
  resolveSameDrivewayCostShare,
  applySameDrivewayCostShare,
} = require('../services/same-driveway-siblings');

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

  describe('isSameDrivewayPair', () => {
    it('matches exact same start time and legacy back-to-back within 120 minutes', () => {
      const sameTime = { ...base, id: '22222222-2222-4222-8222-222222222222', window_start: '06:00:00' };
      const adjacent = { ...base, id: '33333333-3333-4333-8333-333333333333', window_start: '08:00:00' };
      expect(isSameDrivewayPair(base, sameTime)).toBe(true);
      expect(isSameDrivewayPair(base, adjacent)).toBe(true);
      // node-postgres parses DATE columns to local-midnight Date objects
      const localDate = new Date(2026, 11, 4);
      expect(isSameDrivewayPair({ ...base, scheduled_date: localDate }, sameTime)).toBe(true);
    });

    it('rejects >120m gap, NULL property_id, different property (multi-home), different tech/day, and visit_id rows', () => {
      expect(isSameDrivewayPair(base, { ...base, id: 'b', window_start: '09:00:00' })).toBe(false);
      expect(isSameDrivewayPair({ ...base, property_id: null }, { ...base, id: 'b', property_id: null })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', property_id: 'prop-2' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', technician_id: 'tech-2' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', scheduled_date: '2026-12-05' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', visit_id: 'visit-legacy' })).toBe(false);
      expect(isSameDrivewayPair(base, { ...base, id: 'b', window_start: null })).toBe(false);
    });
  });

  describe('syncSameDrivewaySiblings — zero-SMS & timestamp guard', () => {
    it('syncs open same-driveway sibling timestamps/status without touching SMS guards or calling Twilio', async () => {
      const primary = { ...base, status: 'on_site', track_state: 'on_property' };
      const sib = {
        ...base,
        id: '22222222-2222-4222-8222-222222222222',
        status: 'confirmed',
        track_state: 'scheduled',
        arrived_at: null,
        actual_start_time: null,
        check_in_time: null,
        en_route_at: '2026-12-04T11:00:00.000Z',
        track_sms_sent_at: null,
        arrival_sms_sent_at: null,
        customer_confirmed: true,
      };
      const updates = [];
      const historyInserts = [];
      const twilioMock = require('../services/twilio');
      const enRouteSpy = jest.spyOn(twilioMock, 'sendTechEnRoute').mockImplementation(() => {
        throw new Error('must not send SMS during sibling sync');
      });
      const arrivedSpy = jest.spyOn(twilioMock, 'sendTechArrived').mockImplementation(() => {
        throw new Error('must not send SMS during sibling sync');
      });

      const makeQuery = (table) => {
        const isSvc = table === 'scheduled_services' || String(table).startsWith('scheduled_services');
        let isHoldProbe = false;
        let resolvedRows = isSvc ? [{ ...sib }] : [];
        const q = {
          leftJoin() { return q; },
          where() { return q; },
          whereRaw() { return q; },
          whereNull() { return q; },
          whereNotNull() { isHoldProbe = true; return q; },
          whereNot() { return q; },
          whereIn() { return q; },
          whereNotIn() { return q; },
          whereExists() { isHoldProbe = true; return q; },
          modify(fn) { fn(q); return q; },
          select() { return q; },
          forUpdate() { return q; },
          first() { return Promise.resolve(isSvc && !isHoldProbe ? { ...sib } : null); },
          update(patch) {
            if (isSvc) updates.push(patch);
            const p = Promise.resolve(1);
            p.returning = () => Promise.resolve([{ ...sib, ...patch }]);
            return p;
          },
          insert(row) {
            if (table === 'job_status_history') historyInserts.push(row);
            const p = Promise.resolve([row]);
            p.returning = () => Promise.resolve([row]);
            return p;
          },
          del() { return Promise.resolve(0); },
          returning() { return Promise.resolve(resolvedRows); },
          then(onFulfilled, onRejected) { return Promise.resolve(resolvedRows).then(onFulfilled, onRejected); },
        };
        return q;
      };
      const fakeDb = (table) => makeQuery(table);
      fakeDb.transaction = async (fn) => fn(fakeDb);
      fakeDb.raw = (sql) => sql;
      fakeDb.fn = { now: () => new Date() };

      try {
        const stamp = new Date('2026-12-04T11:10:00.000Z');
        const out = await syncSameDrivewaySiblings(primary, 'on_site', {
          actorId: 'tech-1',
          timestamp: stamp,
          db: fakeDb,
        });
        expect(out.siblingIds).toEqual([sib.id]);
        expect(enRouteSpy).not.toHaveBeenCalled();
        expect(arrivedSpy).not.toHaveBeenCalled();
        expect(updates.length).toBeGreaterThanOrEqual(1);
        const lifecyclePatch = updates[0];
        expect(lifecyclePatch.arrived_at).toEqual(stamp);
        expect(lifecyclePatch.actual_start_time).toEqual(stamp);
        expect(lifecyclePatch.track_state).toBe('on_property');
        expect(lifecyclePatch).not.toHaveProperty('track_sms_sent_at');
        expect(lifecyclePatch).not.toHaveProperty('arrival_sms_sent_at');
        expect(historyInserts.some((h) => h.to_status === 'on_site')).toBe(true);
      } finally {
        enRouteSpy.mockRestore();
        arrivedSpy.mockRestore();
      }
    });

    it('never overwrites an existing arrived_at timestamp on a sibling', async () => {
      const earlierArrival = new Date('2026-12-04T11:02:00.000Z');
      const sib = {
        ...base,
        id: '22222222-2222-4222-8222-222222222222',
        status: 'en_route',
        track_state: 'en_route',
        arrived_at: earlierArrival,
        actual_start_time: earlierArrival,
        check_in_time: earlierArrival,
        customer_confirmed: true,
      };
      const updates = [];
      const makeQuery = (table) => {
        const isSvc = table === 'scheduled_services' || String(table).startsWith('scheduled_services');
        let isHoldProbe = false;
        const resolvedRows = isSvc ? [{ ...sib }] : [];
        const q = {
          leftJoin() { return q; },
          where() { return q; },
          whereRaw() { return q; },
          whereNull() { return q; },
          whereNotNull() { isHoldProbe = true; return q; },
          whereNot() { return q; },
          whereIn() { return q; },
          whereNotIn() { return q; },
          whereExists() { isHoldProbe = true; return q; },
          modify(fn) { fn(q); return q; },
          select() { return q; },
          forUpdate() { return q; },
          first: () => Promise.resolve(isSvc && !isHoldProbe ? { ...sib } : null),
          update: (patch) => {
            if (isSvc) updates.push(patch);
            const p = Promise.resolve(1);
            p.returning = () => Promise.resolve([{ ...sib, ...patch }]);
            return p;
          },
          insert: (row) => {
            const p = Promise.resolve([row]);
            p.returning = () => Promise.resolve([row]);
            return p;
          },
          del: () => Promise.resolve(0),
          returning: () => Promise.resolve(resolvedRows),
          then: (onFulfilled, onRejected) => Promise.resolve(resolvedRows).then(onFulfilled, onRejected),
        };
        return q;
      };
      const fakeDb = (table) => makeQuery(table);
      fakeDb.transaction = async (fn) => fn(fakeDb);
      fakeDb.raw = (sql) => sql;
      fakeDb.fn = { now: () => new Date() };

      const out = await syncSameDrivewaySiblings(base, 'on_site', {
        actorId: 'tech-1',
        timestamp: new Date('2026-12-04T11:15:00.000Z'),
        db: fakeDb,
      });
      expect(out.siblingIds).toEqual([sib.id]);
      expect(updates[0]).not.toHaveProperty('arrived_at');
      expect(updates[0]).not.toHaveProperty('actual_start_time');
      expect(updates[0]).not.toHaveProperty('check_in_time');
    });

    it('never advances a sibling that is on customer hold (GATE_VISIT_HOLD) or outside the non-transitive stop bucket', async () => {
      const prevGate = process.env.GATE_VISIT_HOLD;
      process.env.GATE_VISIT_HOLD = 'true';
      try {
        const rowA = { ...base, id: '11111111-1111-4111-8111-111111111111', window_start: '08:00:00', status: 'completed' };
        const rowB = { ...base, id: '22222222-2222-4222-8222-222222222222', window_start: '10:00:00', status: 'confirmed' };
        const rowC = { ...base, id: '33333333-3333-4333-8333-333333333333', window_start: '12:00:00', status: 'confirmed', customer_confirmed: true };
        const heldSib = { ...base, id: '44444444-4444-4444-8444-444444444444', window_start: '10:00:00', status: 'confirmed', held_at: null, customer_confirmed: true };

        // Non-transitive partition matches client routeStops.js: [A, B, heldSib] and [C]
        const buckets = partitionSameDrivewayStops([rowA, rowB, rowC]);
        expect(buckets.map((b) => b.map((r) => r.id))).toEqual([[rowA.id, rowB.id], [rowC.id]]);

        // Even if heldSib slipped past initial read (raced into hold before trx lock),
        // rechecking visitHold.isVisitHeld under forUpdate() blocks any status/timestamp write.
        const updates = [];
        const makeDb = (rows) => {
          const fn = (table) => {
            const isSvc = table === 'scheduled_services' || String(table).startsWith('scheduled_services');
            let heldCheck = false;
            let streetCheck = false;
            const q = {
              where() { return q; },
              whereNull() { return q; },
              whereNotNull(col) { if (col === 'held_at') heldCheck = true; return q; },
              whereNotIn() { return q; },
              whereIn() { return q; },
              whereExists() { streetCheck = true; return q; },
              modify(cb) { cb(q); return q; },
              forUpdate() { return q; },
              select: () => Promise.resolve(isSvc ? rows : []),
              first: () => {
                if (!isSvc) return Promise.resolve(null);
                if (streetCheck) return Promise.resolve(null);
                if (heldCheck) return Promise.resolve({ id: heldSib.id }); // held under lock!
                return Promise.resolve({ ...heldSib });
              },
              update(patch) { updates.push(patch); return Promise.resolve(1); },
            };
            return q;
          };
          fn.transaction = async (cb) => cb(fn);
          return fn;
        };

        const out = await syncSameDrivewaySiblings(rowB, 'on_site', {
          actorId: 'tech-1',
          timestamp: new Date('2026-12-04T15:00:00.000Z'),
          db: makeDb([rowA, rowB, rowC, heldSib]),
        });
        expect(out.siblingIds).toEqual([]);
        expect(updates).toEqual([]);
      } finally {
        if (prevGate === undefined) delete process.env.GATE_VISIT_HOLD;
        else process.env.GATE_VISIT_HOLD = prevGate;
      }
    });
  });

  describe('resolveSameDrivewayCostShare — non-double-counted labor & drive guard', () => {
    function dbReturning(rows) {
      const conn = () => {
        const q = {
          leftJoin() { return q; },
          where() { return q; },
          whereRaw() { return q; },
          whereNull() { return q; },
          whereNotNull() { return q; },
          whereNot() { return q; },
          whereIn() { return q; },
          whereNotIn() { return q; },
          modify(fn) { fn(q); return q; },
          select: () => Promise.resolve(rows),
        };
        return q;
      };
      return conn;
    }

    it('gives drive cost to Visit 1 only and allocates non-overlapping 25m + 25m = 50m (not 75m)', async () => {
      const arrived = '2026-12-04T18:00:00.000Z';
      const v1 = {
        ...base,
        id: '11111111-1111-4111-8111-111111111111',
        status: 'completed',
        arrived_at: arrived,
        actual_start_time: arrived,
        actual_end_time: '2026-12-04T18:25:00.000Z',
        completed_at: '2026-12-04T18:25:00.000Z',
      };
      const v2 = {
        ...base,
        id: '22222222-2222-4222-8222-222222222222',
        status: 'completed',
        arrived_at: arrived,
        actual_start_time: arrived,
        actual_end_time: '2026-12-04T18:50:00.000Z',
        completed_at: '2026-12-04T18:50:00.000Z',
      };

      const share1 = await resolveSameDrivewayCostShare(dbReturning([v2]), v1);
      const share2 = await resolveSameDrivewayCostShare(dbReturning([v1]), v2);

      expect(share1).toEqual({ ownsDriveCost: true, effectiveStartTime: arrived });
      expect(share2.ownsDriveCost).toBe(false);
      expect(share2.allocatedLaborMinutes).toBe(25);
      expect(share2.effectiveStartTime.toISOString()).toBe('2026-12-04T18:25:00.000Z');
    });

    it('allocates exact 5m or 0m when both services close back-to-back without inflating to estimate', async () => {
      const arrived = '2026-12-04T18:00:00.000Z';
      const v1 = {
        ...base,
        id: '11111111-1111-4111-8111-111111111111',
        status: 'completed',
        arrived_at: arrived,
        actual_start_time: arrived,
        actual_end_time: '2026-12-04T18:45:00.000Z',
      };
      const v2FiveMin = {
        ...base,
        id: '22222222-2222-4222-8222-222222222222',
        status: 'completed',
        arrived_at: arrived,
        actual_start_time: arrived,
        actual_end_time: '2026-12-04T18:50:00.000Z',
      };
      const v2SameMin = {
        ...v2FiveMin,
        actual_end_time: '2026-12-04T18:45:00.000Z',
      };

      const s5 = await resolveSameDrivewayCostShare(dbReturning([v1]), v2FiveMin);
      const s0 = await resolveSameDrivewayCostShare(dbReturning([v1]), v2SameMin);
      expect(s5.allocatedLaborMinutes).toBe(5);
      expect(s5.ownsDriveCost).toBe(false);
      expect(s0.allocatedLaborMinutes).toBe(0);
      expect(s0.ownsDriveCost).toBe(false);

      // Non-overlapping arrival within 15m (v1 18:00->18:05, v2 18:10->18:40): v2 keeps its true 30m span (not 35m)
      const v1Short = { ...v1, actual_end_time: '2026-12-04T18:05:00.000Z' };
      const v2LaterStart = {
        ...v2FiveMin,
        arrived_at: '2026-12-04T18:10:00.000Z',
        actual_start_time: '2026-12-04T18:10:00.000Z',
        actual_end_time: '2026-12-04T18:40:00.000Z',
      };
      const sCap = await resolveSameDrivewayCostShare(dbReturning([v1Short]), v2LaterStart);
      expect(sCap.ownsDriveCost).toBe(false);
      expect(sCap.allocatedLaborMinutes).toBe(30);
      expect(sCap.effectiveStartTime.toISOString()).toBe('2026-12-04T18:10:00.000Z');
    });

    it('returns null when sibling is at a different property (multi-property landlord keeps full drive)', async () => {
      const arrived = '2026-12-04T18:00:00.000Z';
      const v1 = { ...base, status: 'completed', arrived_at: arrived, actual_start_time: arrived, actual_end_time: '2026-12-04T18:25:00.000Z' };
      const otherHome = { ...v1, id: '22222222-2222-4222-8222-222222222222', property_id: 'prop-2' };
      expect(await resolveSameDrivewayCostShare(dbReturning([otherHome]), v1)).toBeNull();
    });

    it('keeps drive deduplication (ownsDriveCost: false) even when office overrideLaborMinutes is set', async () => {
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
      mockSvc = {
        id: validId,
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        status: 'on_site',
        scheduled_date: '2026-12-04',
        service_type: 'Bee / Wasp Nest Removal Service',
        customer_first_name: 'Fibi',
        customer_last_name: 'V.',
        tech_name: 'Matt Test',
      };
      raiseMock = jest.fn().mockResolvedValue({ id: 'notif-1' });

      jest.doMock('../models/db', () => {
        const dbFn = () => {
          const q = {
            leftJoin() { return q; },
            where() { return q; },
            first: () => Promise.resolve(mockSvc),
            update: () => { updateCalled = true; return Promise.resolve(1); },
          };
          return q;
        };
        return dbFn;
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
      jest.doMock('../services/admin-alert-compose', () => {
        const actual = jest.requireActual('../services/admin-alert-compose');
        return { ...actual, raiseAdminAlert: raiseMock };
      });

      const router = require('../routes/tech-track');
      app = express();
      app.use(express.json());
      app.use('/api/tech/services', router);
    });

    it('raises a Schedule needs-you office bell without modifying visit status or cancelling', async () => {
      const res = await postJson(app, `/api/tech/services/${validId}/not-done-alert`, {
        reason: 'Customer asked to hold foam until attic dries',
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, notifiedOffice: true, visitStatus: 'on_site' });
      expect(updateCalled).toBe(false);
      expect(raiseMock).toHaveBeenCalledTimes(1);
      const [category, spec, opts] = raiseMock.mock.calls[0];
      expect(category).toBe('schedule');
      expect(spec.area).toBe('Schedule');
      expect(spec.severity).toBe('needs-you');
      expect(spec.link).toBe(`/admin/dispatch?tab=schedule&date=2026-12-04&appointment=${validId}`);
      expect(spec.subject).toEqual({ type: 'visit', id: validId });
      expect(opts.bell).toBe(true);
      expect(opts.dedupeKey).toBe(`tech_not_done_visit:${validId}`);
      // Ensure spec passes real composeAdminAlert rules with zero violations.
      const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
      expect(() => composeAdminAlert(spec)).not.toThrow();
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
