'use strict';
const assert = require('node:assert/strict');
const { etDateString, addETDays, etParts } = require('../../../server/utils/datetime-et');
const { insertVisit } = require('../fixtures');

// Finds the next open calendar date >= 20 days out matching targetWeekday (0..6)
// and skipping any configured schedule_blackout_dates.
function nextOpenWeekday(targetWeekday, blackouts) {
  const now = new Date();
  for (let offset = 20; offset <= 75; offset += 1) {
    const candidate = addETDays(now, offset);
    const date = etDateString(candidate);
    if (etParts(candidate).dayOfWeek === targetWeekday && !blackouts.has(date)) return date;
  }
  throw new Error(`No open scheduling date found for weekday ${targetWeekday}`);
}

function collectAllScheduleVisitIds(payload) {
  const ids = new Set();
  const addList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && item.id != null) ids.add(String(item.id));
    }
  };
  if (Array.isArray(payload)) {
    addList(payload);
    return ids;
  }
  addList(payload?.services);
  addList(payload?.appointments);
  addList(payload?.unassigned);
  addList(payload?.onHold);
  for (const tech of (payload?.techSummary || [])) {
    addList(tech?.services);
  }
  return ids;
}

// Synthetic Tech #2 service-line split, Mon-Thu work-days guard, capability-off
// advisory warnings, and strict per-technician schedule isolation.
module.exports = {
  name: 'tech-two-service-split-and-capability-isolation',
  async run(ctx) {
    const { page, db, fixture, baseUrl, json } = ctx;
    const adminHeaders = { Authorization: `Bearer ${ctx.adminToken}` };
    const techHeaders = { Authorization: `Bearer ${ctx.techToken}` };
    const otherTechHeaders = { Authorization: `Bearer ${ctx.otherTechToken}` };

    const techTwoId = fixture.technicianId;
    const ownerTechId = fixture.otherTechnicianId;

    // 1. Admin-only fence on technician capability writes.
    const forbidden = await page.request.put(`${baseUrl}/api/admin/timetracking/technicians/${techTwoId}/capabilities`, {
      headers: techHeaders,
      data: { capabilities: [{ service_category: 'lawn', state: 'qualified' }] },
    });
    assert.equal(forbidden.status(), 403, 'Technicians must not modify their own capabilities');

    const blackouts = new Set((await db('schedule_blackout_dates').select(db.raw('date::text AS date'))).map((r) => r.date));
    const mondayDate = nextOpenWeekday(1, blackouts);
    const fridayDate = nextOpenWeekday(5, blackouts);

    const lawnService = await db('services')
      .where('is_active', true)
      .whereIn('category', ['lawn_care', 'tree_shrub'])
      .orderBy('service_key', 'asc')
      .first('id', 'name', 'service_key', 'category');
    assert.ok(lawnService, 'A migrated active lawn_care or tree_shrub catalog service is required');

    try {
      // 2. Configure synthetic Tech #2: pest/mosquito/termite/rodent qualified, lawn & exclusion OFF, Mon-Thu work days.
      const capSaved = await json(await page.request.put(`${baseUrl}/api/admin/timetracking/technicians/${techTwoId}/capabilities`, {
        headers: adminHeaders,
        data: {
          capabilities: [
            { service_category: 'general', state: 'qualified' },
            { service_category: 'mosquito', state: 'qualified' },
            { service_category: 'termite', state: 'qualified' },
            { service_category: 'rodent', state: 'qualified' },
            { service_category: 'lawn', state: 'off' },
            { service_category: 'exclusion', state: 'off' },
          ],
        },
      }));
      assert.equal(capSaved.success, true);
      const stateByCat = Object.fromEntries((capSaved.capabilities || []).map((c) => [c.service_category, c.state]));
      assert.equal(stateByCat.general, 'qualified');
      assert.equal(stateByCat.lawn, 'off');
      assert.equal(stateByCat.exclusion, 'off');

      const daysSaved = await json(await page.request.put(`${baseUrl}/api/admin/timetracking/technicians/${techTwoId}`, {
        headers: adminHeaders,
        data: { workDays: [1, 2, 3, 4] },
      }));
      assert.equal(daysSaved.success, true);

      // 3. Seed three unassigned synthetic visits: Monday pest, Monday lawn, Friday pest.
      await insertVisit(db, fixture, {
        id: fixture.techSplitPestAppointmentId,
        technician_id: null,
        scheduledDate: mondayDate,
        windowStart: '09:00:00',
      });
      await insertVisit(db, fixture, {
        id: fixture.techSplitLawnAppointmentId,
        customer_id: fixture.siblingCustomerId,
        technician_id: null,
        service_id: lawnService.id,
        // Neutral label ensures the capability check resolves lawn via catalog service_id, not string heuristics.
        service_type: 'Scheduled Property Visit',
        scheduledDate: mondayDate,
        windowStart: '11:00:00',
      });
      await insertVisit(db, fixture, {
        id: fixture.techSplitOffDayAppointmentId,
        technician_id: null,
        scheduledDate: fridayDate,
        windowStart: '09:00:00',
      });

      // 4. Assigning Monday pest visit to Tech #2 succeeds cleanly with no capability or off-day warnings.
      const pestAssign = await json(await page.request.put(`${baseUrl}/api/admin/schedule/${fixture.techSplitPestAppointmentId}/assign`, {
        headers: adminHeaders,
        data: { technicianId: techTwoId },
      }));
      assert.equal(pestAssign.success, true);
      assert.equal(pestAssign.job.technician_id, techTwoId);
      assert.equal((pestAssign.warnings || []).length, 0, `Qualified Monday pest visit should have no warnings, got ${JSON.stringify(pestAssign.warnings)}`);

      // 5. Assigning Monday lawn visit to Tech #2 saves with an advisory capability-off warning.
      const lawnWarnAssign = await json(await page.request.put(`${baseUrl}/api/admin/schedule/${fixture.techSplitLawnAppointmentId}/assign`, {
        headers: adminHeaders,
        data: { technicianId: techTwoId },
      }));
      assert.equal(lawnWarnAssign.success, true);
      assert.equal(lawnWarnAssign.job.technician_id, techTwoId, 'Warning-only lawn assignment must still save Tech #2');
      const lawnWarnRow = await db('scheduled_services').where({ id: fixture.techSplitLawnAppointmentId }).first('technician_id');
      assert.equal(lawnWarnRow.technician_id, techTwoId, 'Warning-only lawn assignment must persist Tech #2 in DB');
      assert.ok(
        (lawnWarnAssign.warnings || []).some((w) => /lawn/i.test(String(w))),
        `Assigning lawn to lawn-off Tech #2 must return a lawn capability warning, got ${JSON.stringify(lawnWarnAssign.warnings)}`,
      );

      // 6. Reassigning Monday lawn visit to the lawn-eligible owner tech clears capability warnings.
      const lawnOwnerAssign = await json(await page.request.put(`${baseUrl}/api/admin/schedule/${fixture.techSplitLawnAppointmentId}/assign`, {
        headers: adminHeaders,
        data: { technicianId: ownerTechId },
      }));
      assert.equal(lawnOwnerAssign.success, true);
      assert.equal(lawnOwnerAssign.job.technician_id, ownerTechId);
      assert.equal((lawnOwnerAssign.warnings || []).length, 0, `Reassigning lawn to lawn-eligible tech should clear warnings, got ${JSON.stringify(lawnOwnerAssign.warnings)}`);

      // 7. Assigning Friday pest visit to Mon-Thu Tech #2 saves with an advisory Friday off-day warning.
      const offDayAssign = await json(await page.request.put(`${baseUrl}/api/admin/schedule/${fixture.techSplitOffDayAppointmentId}/assign`, {
        headers: adminHeaders,
        data: { technicianId: techTwoId },
      }));
      assert.equal(offDayAssign.success, true);
      assert.equal(offDayAssign.job.technician_id, techTwoId, 'Warning-only off-day assignment must still save Tech #2');
      const offDayRow = await db('scheduled_services').where({ id: fixture.techSplitOffDayAppointmentId }).first('technician_id');
      assert.equal(offDayRow.technician_id, techTwoId, 'Warning-only off-day assignment must persist Tech #2 in DB');
      assert.ok(
        (offDayAssign.warnings || []).some((w) => /Fridays/i.test(String(w))),
        `Assigning Friday to Mon-Thu Tech #2 must warn about Fridays, got ${JSON.stringify(offDayAssign.warnings)}`,
      );

      // 8. Strict per-technician day feed & write isolation across all returned collections.
      const techTwoDay = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${mondayDate}`, { headers: techHeaders }));
      const techTwoRows = Array.isArray(techTwoDay) ? techTwoDay : (techTwoDay.services || techTwoDay.appointments || []);
      const techTwoAllIds = collectAllScheduleVisitIds(techTwoDay);
      assert.equal(techTwoRows.some((v) => String(v.id) === String(fixture.techSplitPestAppointmentId)), true, 'Tech #2 must see his own pest visit');
      assert.equal(techTwoAllIds.has(String(fixture.techSplitLawnAppointmentId)), false, 'Tech #2 must not see owner tech lawn visit in any schedule collection');
      assert.equal(JSON.stringify(techTwoDay).includes(String(fixture.techSplitLawnAppointmentId)), false, 'Owner tech lawn visit ID must not appear anywhere in Tech #2 day response');

      const ownerDay = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${mondayDate}`, { headers: otherTechHeaders }));
      const ownerRows = Array.isArray(ownerDay) ? ownerDay : (ownerDay.services || ownerDay.appointments || []);
      const ownerAllIds = collectAllScheduleVisitIds(ownerDay);
      assert.equal(ownerRows.some((v) => String(v.id) === String(fixture.techSplitLawnAppointmentId)), true, 'Owner tech must see his own lawn visit');
      assert.equal(ownerAllIds.has(String(fixture.techSplitPestAppointmentId)), false, 'Owner tech must not see Tech #2 pest visit in any schedule collection');
      assert.equal(JSON.stringify(ownerDay).includes(String(fixture.techSplitPestAppointmentId)), false, 'Tech #2 pest visit ID must not appear anywhere in owner tech day response');

      const foreignStatus = await page.request.put(`${baseUrl}/api/admin/schedule/${fixture.techSplitLawnAppointmentId}/status`, {
        headers: techHeaders,
        data: { status: 'en_route' },
      });
      assert.equal(foreignStatus.status(), 404, 'Tech #2 must not mutate another technician visit');

      return {
        mondayDate,
        fridayDate,
        lawnServiceKey: lawnService.service_key,
        lawnWarning: lawnWarnAssign.warnings[0],
        offDayWarning: offDayAssign.warnings[0],
      };
    } finally {
      await page.request.put(`${baseUrl}/api/admin/timetracking/technicians/${techTwoId}`, {
        headers: adminHeaders,
        data: { workDays: null },
      }).catch(() => {});
      await db('technician_capabilities').where({ technician_id: techTwoId }).del().catch(() => {});
    }
  },
};
