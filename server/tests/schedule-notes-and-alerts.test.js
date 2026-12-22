'use strict';

const {
  serializeScheduleRowNotes,
  assertSafeScheduleNoteWrite,
  attachWeekNotesAndPropertyAlerts,
  recheckTechWeekNotesAndAlerts,
} = require('../services/scheduling/schedule-notes-and-alerts');

describe('schedule-notes-and-alerts', () => {
  const adminReq = { techRole: 'admin', technicianId: 'admin-1' };
  const techReq = { techRole: 'technician', technicianId: 'tech-1' };

  describe('serializeScheduleRowNotes', () => {
    test('returns unredacted notes without notesRedacted flag for admin', () => {
      const res = serializeScheduleRowNotes(adminReq, true, 'Gate #4829, side yard', ['4829']);
      expect(res).toEqual({ notes: 'Gate #4829, side yard', notesRedacted: false });
    });

    test('redacts access codes and flags notesRedacted for out-of-window technician', () => {
      const res = serializeScheduleRowNotes(techReq, false, 'Gate #4829, call on arrival', ['4829']);
      expect(res.notes).not.toContain('4829');
      expect(res.notes).toContain('[redacted]');
      expect(res.notesRedacted).toBe(true);
    });

    test('keeps plain non-code notes unflagged for out-of-window technician', () => {
      const res = serializeScheduleRowNotes(techReq, false, 'Customer prefers morning visit', []);
      expect(res).toEqual({ notes: 'Customer prefers morning visit', notesRedacted: false });
    });
  });

  describe('assertSafeScheduleNoteWrite', () => {
    const fakeConn = (table) => ({
      where: () => ({
        first: async () => (table === 'property_preferences' ? { property_gate_code: '4829' } : null),
        select: async () => [],
      }),
    });

    test('refuses 409 on note_only save when incoming text contains [redacted] marker over real code', async () => {
      const locked = {
        id: 'svc-1',
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        scheduled_date: '2099-05-10',
        status: 'confirmed',
        notes: 'Gate #4829, dog inside',
      };
      await expect(
        assertSafeScheduleNoteWrite(fakeConn, techReq, locked, 'Gate [redacted], dog outside', {
          mode: 'note_only',
          notesChanged: true,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: 'NOTES_REDACTED_OUTSIDE_WINDOW',
      });
    });

    test('refuses 409 even after visit window opens if client submits stale [redacted] snapshot', async () => {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const lockedInWindow = {
        id: 'svc-2',
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        scheduled_date: today,
        status: 'on_site',
        notes: 'Gate #4829, dog inside',
      };
      await expect(
        assertSafeScheduleNoteWrite(fakeConn, techReq, lockedInWindow, 'Gate [redacted], updated', {
          mode: 'note_only',
          notesChanged: true,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: 'NOTES_REDACTED_OUTSIDE_WINDOW',
      });
    });

    test('refuses 409 when out-of-window technician overwrites stored hidden access code with fresh text', async () => {
      const lockedOut = {
        id: 'svc-3',
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        scheduled_date: '2099-05-10',
        status: 'confirmed',
        notes: 'Property code 4829',
      };
      await expect(
        assertSafeScheduleNoteWrite(fakeConn, techReq, lockedOut, 'Brand new note wiping code', {
          mode: 'note_only',
          notesChanged: true,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: 'NOTES_REDACTED_OUTSIDE_WINDOW',
      });
    });

    test('skips notes update instead of failing non-note update_details save from stale bundle', async () => {
      const lockedOut = {
        id: 'svc-4',
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        scheduled_date: '2099-05-10',
        status: 'confirmed',
        notes: 'Gate #4829',
      };
      const outcome = await assertSafeScheduleNoteWrite(fakeConn, techReq, lockedOut, 'Gate [redacted]', {
        mode: 'update_details',
        notesChanged: false,
      });
      expect(outcome).toEqual({ skip: true });
    });

    test('allows admin note edits and intentional clears normally', async () => {
      const locked = {
        id: 'svc-5',
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        scheduled_date: '2099-05-10',
        status: 'confirmed',
        notes: 'Gate #4829',
      };
      const editRes = await assertSafeScheduleNoteWrite(fakeConn, adminReq, locked, 'Gate #9191', {
        mode: 'update_details',
        notesChanged: true,
      });
      expect(editRes).toEqual({ skip: false, notes: 'Gate #9191' });

      const clearRes = await assertSafeScheduleNoteWrite(fakeConn, adminReq, locked, '', {
        mode: 'update_details',
        notesChanged: true,
      });
      expect(clearRes).toEqual({ skip: false, notes: '' });
    });
  });

  describe('attachWeekNotesAndPropertyAlerts & recheckTechWeekNotesAndAlerts', () => {
    function buildWeekMockConn({ prefsRows = [], completedIds = ['cust-1'], visitNowRow = null }) {
      return (table) => {
        const chain = {
          whereIn: () => chain,
          where: () => chain,
          whereNotIn: () => chain,
          whereNot: () => chain,
          leftJoin: () => chain,
          join: () => chain,
          orderBy: () => chain,
          distinct: () => chain,
          pluck: async () => [],
          first: async () => visitNowRow,
          select: async () => {
            if (table === 'property_preferences') return prefsRows;
            if (table.startsWith('service_records')) return completedIds.map((id) => ({ customer_id: id, service_type: 'Pest Control', service_date: '2026-11-01' }));
            if (table === 'scheduled_services' && visitNowRow) return [visitNowRow];
            return [];
          },
        };
        return chain;
      };
    }

    test('attaches notes and propertyAlerts (gate/lockbox codes) onto Week view rows for admin and redacts out-of-window tech', async () => {
      const rawVisit = {
        id: 'svc-w1',
        customer_id: 'cust-1',
        property_id: null,
        technician_id: 'tech-1',
        scheduled_date: '2099-06-15',
        window_start: '09:00:00',
        status: 'confirmed',
        service_type: 'Quarterly Pest Control Service',
        notes: 'Keypad 7391 at side gate',
        service_preferences: null,
      };
      const weekGateVisits = [{ ...rawVisit, address_line1: '100 Main St', city: 'Bradenton', zip: '34211' }];
      const adminRow = { id: 'svc-w1', zone: 'bradenton' };
      const adminDays = [{ date: '2099-06-15', services: [adminRow], count: 1, zones: { bradenton: 1 } }];
      const conn = buildWeekMockConn({
        prefsRows: [{ customer_id: 'cust-1', property_gate_code: '7391', lockbox_code: '8822' }],
      });

      await attachWeekNotesAndPropertyAlerts({
        conn,
        req: adminReq,
        allServices: [rawVisit],
        weekGateVisits,
        days: adminDays,
        normalizeServiceType: (s) => s,
        logger: { warn: jest.fn() },
      });

      expect(adminRow.notes).toBe('Keypad 7391 at side gate');
      expect(adminRow.notesRedacted).toBeUndefined();
      expect(JSON.stringify(adminRow.propertyAlerts)).toContain('7391');
      expect(JSON.stringify(adminRow.propertyAlerts)).toContain('8822');

      const techRow = { id: 'svc-w1', zone: 'bradenton' };
      const techDays = [{ date: '2099-06-15', services: [techRow], count: 1, zones: { bradenton: 1 } }];
      const candidates = await attachWeekNotesAndPropertyAlerts({
        conn,
        req: techReq,
        allServices: [rawVisit],
        weekGateVisits,
        days: techDays,
        normalizeServiceType: (s) => s,
        logger: { warn: jest.fn() },
      });

      expect(JSON.stringify(techDays)).not.toContain('7391');
      expect(JSON.stringify(techDays)).not.toContain('8822');
      expect(techRow.notes).toContain('[redacted]');
      expect(techRow.notesRedacted).toBe(true);
      expect(candidates).toHaveLength(1);
    });

    test('Week view: a call note that names no house shows only for a customer with one home we could read', async () => {
      const visit = { id: 'svc-w1', customer_id: 'cust-1', property_id: null, scheduled_date: '2099-06-15', window_start: '09:00:00', status: 'confirmed', service_type: 'Pest Control' };
      const alertsWith = async (readHomes) => {
        const base = buildWeekMockConn({ prefsRows: [{ customer_id: 'cust-1', access_notes: 'Side gate sticks\n[call Wed Aug 05] Tenant lets you in' }] });
        const conn = (table) => {
          const chain = base(table);
          if (table === 'customer_properties') chain.select = readHomes;
          return chain;
        };
        const row = { id: 'svc-w1' };
        await attachWeekNotesAndPropertyAlerts({
          conn, req: adminReq, allServices: [visit], weekGateVisits: [{ ...visit, address_line1: '100 Main St' }],
          days: [{ date: '2099-06-15', services: [row] }], normalizeServiceType: (s) => s, logger: { warn: jest.fn() },
        });
        return JSON.stringify(row.propertyAlerts);
      };
      const home = (id) => ({ id, customer_id: 'cust-1', is_primary: id === 'h1' });
      expect(await alertsWith(async () => [home('h1')])).toContain('Tenant lets you in');
      for (const readHomes of [async () => [home('h1'), home('h2')], async () => { throw new Error('down'); }]) {
        const alerts = await alertsWith(readHomes);
        expect(alerts).toContain('Side gate sticks');
        expect(alerts).not.toContain('Tenant lets you in');
      }
    });

    test('recheckTechWeekNotesAndAlerts redacts notes and strips gate codes if visit loses window mid-request', async () => {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const rawVisit = {
        id: 'svc-w2',
        customer_id: 'cust-1',
        property_id: null,
        technician_id: 'tech-1',
        scheduled_date: today,
        window_start: '10:00:00',
        status: 'confirmed',
        service_type: 'Quarterly Pest Control Service',
        notes: 'Gate 5544',
        service_preferences: null,
      };
      const weekGateVisits = [{ ...rawVisit, address_line1: '100 Main St', city: 'Bradenton', zip: '34211' }];
      const techRow = { id: 'svc-w2', zone: 'bradenton' };
      const techDays = [{ date: today, services: [techRow], count: 1, zones: { bradenton: 1 } }];

      const initialConn = buildWeekMockConn({
        prefsRows: [{ customer_id: 'cust-1', property_gate_code: '5544' }],
      });
      const candidates = await attachWeekNotesAndPropertyAlerts({
        conn: initialConn,
        req: techReq,
        allServices: [rawVisit],
        weekGateVisits,
        days: techDays,
        normalizeServiceType: (s) => s,
        logger: { warn: jest.fn() },
      });
      expect(techRow.notes).toBe('Gate 5544');

      // Simulate concurrent reschedule out of window during recheck
      const movedConn = buildWeekMockConn({
        prefsRows: [{ customer_id: 'cust-1', property_gate_code: '5544' }],
        visitNowRow: { ...rawVisit, scheduled_date: '2099-09-01' },
      });
      await recheckTechWeekNotesAndAlerts(movedConn, techReq, techDays, candidates);

      expect(JSON.stringify(techDays)).not.toContain('5544');
      expect(techRow.notes).toContain('[redacted]');
      expect(techRow.notesRedacted).toBe(true);
    });

    test('fails closed on technician Week feed when property_preferences or property_preference_overrides query fails', async () => {
      const rawVisit = {
        id: 'svc-w-fail',
        customer_id: 'cust-1',
        property_id: null,
        technician_id: 'tech-1',
        scheduled_date: '2099-06-15',
        window_start: '09:00:00',
        status: 'confirmed',
        service_type: 'Quarterly Pest Control Service',
        notes: '7391 at side fence',
        service_preferences: null,
      };
      const weekGateVisits = [{ ...rawVisit, address_line1: '100 Main St', city: 'Bradenton', zip: '34211' }];

      for (const failingTable of ['property_preferences', 'property_preference_overrides']) {
        const baseConn = buildWeekMockConn({
          prefsRows: [{ customer_id: 'cust-1', property_gate_code: '7391' }],
        });
        const failingConn = (table) => {
          if (table === failingTable) {
            const c = {
              whereIn: () => c,
              where: () => c,
              select: async () => { throw new Error(`${failingTable} read failed`); },
            };
            return c;
          }
          return baseConn(table);
        };
        const techRow = { id: 'svc-w-fail', zone: 'bradenton' };
        const techDays = [{ date: '2099-06-15', services: [techRow], count: 1, zones: { bradenton: 1 } }];
        await expect(
          attachWeekNotesAndPropertyAlerts({
            conn: failingConn,
            req: techReq,
            allServices: [rawVisit],
            weekGateVisits,
            days: techDays,
            normalizeServiceType: (s) => s,
            logger: { warn: jest.fn() },
          }),
        ).rejects.toThrow(`${failingTable} read failed`);
        expect(techRow.notes).toBeUndefined();
      }
    });

    test('includes primary-address evidence so stamped visits matching primary home keep gate alerts for in-window technician with zero customer_properties', async () => {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const rawVisit = {
        id: 'svc-w-stamped',
        customer_id: 'cust-1',
        property_id: null,
        technician_id: 'tech-1',
        scheduled_date: today,
        window_start: '09:00:00',
        status: 'on_site',
        service_type: 'Quarterly Pest Control Service',
        notes: '',
        service_preferences: null,
        customer_address_line1: '100 Main St',
        customer_address_line2: null,
        customer_city: 'Bradenton',
        customer_zip: '34211',
      };
      // weekGateVisits carries the stamped service address without customer_address_* aliases until hydrated
      const weekGateVisits = [{
        id: 'svc-w-stamped',
        customer_id: 'cust-1',
        property_id: null,
        technician_id: 'tech-1',
        scheduled_date: today,
        window_start: '09:00:00',
        status: 'on_site',
        address_line1: '100 Main St',
        city: 'Bradenton',
        zip: '34211',
        service_address_line1: '100 Main St',
        service_address_city: 'Bradenton',
        service_address_zip: '34211',
      }];
      const techRow = { id: 'svc-w-stamped', zone: 'bradenton' };
      const techDays = [{ date: today, services: [techRow], count: 1, zones: { bradenton: 1 } }];
      const conn = buildWeekMockConn({
        prefsRows: [{ customer_id: 'cust-1', property_gate_code: '6412' }],
      });

      await attachWeekNotesAndPropertyAlerts({
        conn,
        req: techReq,
        allServices: [rawVisit],
        weekGateVisits,
        days: techDays,
        normalizeServiceType: (s) => s,
        logger: { warn: jest.fn() },
      });

      expect(JSON.stringify(techRow.propertyAlerts)).toContain('6412');
    });
  });
});
