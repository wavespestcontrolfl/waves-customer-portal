'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { etDateString, addETDays } = require('../../../server/utils/datetime-et');
const { insertVisit } = require('../fixtures');

function collectDayFeedVisitIds(payload) {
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
  for (const tech of (payload?.techSummary || [])) {
    addList(tech?.services);
  }
  return ids;
}

// Full visit-hold lifecycle against real HTTP + Postgres + reminder sweep:
// another tech cannot hold someone else's visit; a held visit leaves the active
// day feed, joins /on-hold, stays quiet during appointment-reminders, releases
// cleanly when its slot is free, refuses release with 409 SLOT_TAKEN once
// another visit takes its hour, and clears its hold atomically when the office
// reschedules it to an open slot.
module.exports = {
  name: 'visit-hold-release-and-reschedule-lifecycle',
  async run(ctx) {
    const { page, db, fixture, baseUrl, json, runJob } = ctx;
    const adminHeaders = { Authorization: `Bearer ${ctx.adminToken}` };
    const techHeaders = { Authorization: `Bearer ${ctx.techToken}` };
    const otherTechHeaders = { Authorization: `Bearer ${ctx.otherTechToken}` };

    const id = fixture.holdAppointmentId;
    const blockerId = fixture.holdBlockerAppointmentId;
    // Two days out at 2:00 PM ET sits inside the 72h reminder band and leaves
    // room after reminderAppointmentId (12:00 PM - 1:30 PM ET on the same day).
    const holdDate = etDateString(addETDays(new Date(), 2));

    await insertVisit(db, fixture, {
      id,
      scheduledDate: holdDate,
      windowStart: '14:00:00',
      created_at: addETDays(new Date(), -7),
    });

    // 1. Ownership fence: another technician cannot hold a visit they do not own.
    const foreignHold = await page.request.post(`${baseUrl}/api/admin/schedule/${id}/hold`, {
      headers: otherTechHeaders,
      data: { note: 'Unauthorized hold attempt' },
    });
    assert.equal(foreignHold.status(), 404, 'Unrelated technician must not hold another tech visit');

    // 2. Owning technician (or office) puts the visit on hold; repeat call is idempotent.
    const held = await json(await page.request.post(`${baseUrl}/api/admin/schedule/${id}/hold`, {
      headers: techHeaders,
      data: { note: 'Customer will call when ready' },
    }));
    assert.equal(held.success, true);
    assert.equal(held.changed, true);
    assert.ok(held.heldAt, 'heldAt timestamp must be stamped');

    const heldAgain = await json(await page.request.post(`${baseUrl}/api/admin/schedule/${id}/hold`, {
      headers: adminHeaders,
      data: { note: 'Repeat hold' },
    }));
    assert.equal(heldAgain.changed, false, 'Holding an already-held visit must be idempotent');

    const heldRow = await db('scheduled_services').where({ id }).first('status', 'held_at', 'hold_released_at', 'hold_note');
    assert.equal(heldRow.status, 'confirmed', 'Hold keeps status confirmed so plan counts stay accurate');
    assert.ok(heldRow.held_at, 'held_at must be populated');
    assert.equal(heldRow.hold_released_at, null);
    assert.equal(heldRow.hold_note, 'Customer will call when ready');

    // 3. Held visit appears on /on-hold and disappears from the active day schedule feed.
    const onHold = await json(await page.request.get(`${baseUrl}/api/admin/schedule/on-hold`, { headers: adminHeaders }));
    assert.equal(onHold.enabled, true);
    assert.ok((onHold.visits || []).some((v) => String(v.id) === String(id)), 'Held visit must appear in /on-hold');

    const adminDay = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${holdDate}`, { headers: adminHeaders }));
    assert.equal(collectDayFeedVisitIds(adminDay).has(String(id)), false, 'Held visit must not appear on admin day feed');

    const techDay = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${holdDate}`, { headers: techHeaders }));
    assert.equal(collectDayFeedVisitIds(techDay).has(String(id)), false, 'Held visit must not appear on tech day feed');

    // 4. Held visit receives zero reminder SMS during the reminder job.
    const readCaptures = () => fs.readFileSync(ctx.captureFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const beforeCount = readCaptures().length;
    const sweep = await runJob('appointment-reminders');
    assert.equal(sweep.errors, 0);
    assert.equal(sweep.sent72h, 0, 'Held visit inside 72h band must not trigger 72h reminder');
    assert.equal(sweep.sent24h, 0, 'Held visit inside 72h band must not trigger 24h reminder');
    const newTexts = readCaptures().slice(beforeCount).filter((entry) => entry.kind === 'sms');
    assert.equal(newTexts.length, 0, 'Zero reminder SMS may be sent for a held visit');

    // 5. While the 2:00 PM slot is free, direct hold release succeeds and returns the visit to both active day feeds.
    const freeRelease = await json(await page.request.post(`${baseUrl}/api/admin/schedule/${id}/hold/release`, {
      headers: adminHeaders,
    }));
    assert.equal(freeRelease.success, true);
    const releasedRow = await db('scheduled_services').where({ id }).first('held_at', 'hold_released_at');
    assert.equal(releasedRow.held_at, null, 'Free-slot hold release must clear held_at');
    assert.ok(releasedRow.hold_released_at, 'Free-slot hold release must stamp hold_released_at');

    const adminDayReleased = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${holdDate}`, { headers: adminHeaders }));
    assert.equal(collectDayFeedVisitIds(adminDayReleased).has(String(id)), true, 'Released visit must return to admin day feed');
    const techDayReleased = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${holdDate}`, { headers: techHeaders }));
    assert.equal(collectDayFeedVisitIds(techDayReleased).has(String(id)), true, 'Released visit must return to owning tech day feed');
    const onHoldReleased = await json(await page.request.get(`${baseUrl}/api/admin/schedule/on-hold`, { headers: adminHeaders }));
    assert.equal((onHoldReleased.visits || []).some((v) => String(v.id) === String(id)), false, 'Released visit must leave /on-hold');

    // Releasing the hold must restore reminder eligibility (not permanently suppress or pre-stamp it).
    const beforeReleaseReminderCount = readCaptures().length;
    const afterReleaseSweep = await runJob('appointment-reminders');
    assert.equal(afterReleaseSweep.errors, 0);
    assert.equal(afterReleaseSweep.sent72h, 1, 'Released visit inside 72h band must send its 72h reminder');
    const releasedTexts = readCaptures().slice(beforeReleaseReminderCount).filter((entry) => entry.kind === 'sms');
    assert.equal(releasedTexts.length, 1, 'Exactly one reminder SMS must send after hold release');
    const remindedRow = await db('appointment_reminders').where({ scheduled_service_id: id }).first('reminder_72h_sent', 'reminder_72h_sent_at');
    assert.ok(remindedRow && remindedRow.reminder_72h_sent === true && remindedRow.reminder_72h_sent_at, 'appointment_reminders must record reminder_72h_sent_at after post-release reminder sends');

    // Re-hold the visit, then book another visit into 2:00 PM -> release must now refuse with 409 SLOT_TAKEN.
    const reheld = await json(await page.request.post(`${baseUrl}/api/admin/schedule/${id}/hold`, {
      headers: adminHeaders,
      data: { note: 'Held again before slot fills' },
    }));
    assert.equal(reheld.success, true);
    assert.equal(reheld.changed, true);

    await insertVisit(db, fixture, {
      id: blockerId,
      customer_id: fixture.siblingCustomerId,
      scheduledDate: holdDate,
      windowStart: '14:00:00',
    });
    const blockedRelease = await page.request.post(`${baseUrl}/api/admin/schedule/${id}/hold/release`, {
      headers: adminHeaders,
    });
    const blockedBody = await json(blockedRelease, 409);
    assert.equal(blockedBody.code, 'SLOT_TAKEN', 'Releasing into an occupied slot must fail with SLOT_TAKEN');
    const stillHeld = await db('scheduled_services').where({ id }).first('held_at');
    assert.ok(stillHeld.held_at, 'Visit must remain held after SLOT_TAKEN refusal');

    // 6. Office reschedule moves the visit to an open slot and releases the hold atomically.
    const moved = await json(await page.request.post(`${baseUrl}/api/admin/dispatch/${id}/reschedule`, {
      headers: adminHeaders,
      data: { newDate: fixture.nextDate, newWindow: { start: '14:00' }, notifyCustomer: false },
    }));
    assert.ok(moved, 'Office reschedule must succeed');

    const afterRow = await db('scheduled_services')
      .where({ id })
      .first('held_at', 'hold_released_at', 'window_start', db.raw('scheduled_date::text AS scheduled_date'));
    assert.equal(afterRow.scheduled_date, fixture.nextDate);
    assert.equal(afterRow.window_start, '14:00:00');
    assert.equal(afterRow.held_at, null, 'Office reschedule must clear held_at atomically');
    assert.ok(afterRow.hold_released_at, 'Office reschedule must stamp hold_released_at');

    const onHoldAfter = await json(await page.request.get(`${baseUrl}/api/admin/schedule/on-hold`, { headers: adminHeaders }));
    assert.equal((onHoldAfter.visits || []).some((v) => String(v.id) === String(id)), false, 'Rescheduled visit must leave /on-hold');

    return {
      holdAppointmentId: id,
      slotTakenCode: blockedBody.code,
      rescheduledDate: afterRow.scheduled_date,
    };
  },
};
