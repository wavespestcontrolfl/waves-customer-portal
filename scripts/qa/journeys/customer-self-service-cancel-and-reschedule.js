'use strict';
/* global localStorage */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { etDateString, addETDays, etParts, parseETDateTime } = require('../../../server/utils/datetime-et');
const { insertVisit } = require('../fixtures');

function nextOpenSelfServeDate(daysOff, blackouts, minOffset = 4, maxOffset = 12) {
  const now = new Date();
  for (let offset = minOffset; offset <= maxOffset; offset++) {
    const candidate = addETDays(now, offset);
    const date = etDateString(candidate);
    if (!daysOff.includes(etParts(candidate).dayOfWeek) && !blackouts.has(date)) return date;
  }
  throw new Error('No open scheduling date found inside self-serve window');
}

function inside24hFutureSlot() {
  // 12 hours ahead in ET is always in the future and strictly inside the 24-hour move lock.
  const target = new Date(Date.now() + 12 * 3600000);
  const { hour } = etParts(target);
  return {
    scheduledDate: etDateString(target),
    windowStart: `${String(hour).padStart(2, '0')}:00:00`,
  };
}

async function loginCancelCustomerViaOtp(page, ctx) {
  const { baseUrl, fixture, json, captureFile } = ctx;
  await json(await page.request.post(`${baseUrl}/api/auth/send-code`, { data: { phone: fixture.cancelPhone } }));
  const captures = fs.readFileSync(captureFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const code = captures.filter((entry) => entry.kind === 'verification' && entry.phone === fixture.cancelPhone).at(-1)?.code;
  assert.ok(code, 'Expected captured OTP for cancel customer');
  const session = await json(await page.request.post(`${baseUrl}/api/auth/verify-code`, {
    data: { phone: fixture.cancelPhone, code },
  }));
  assert.ok(session.token);
  return session;
}

function pickDifferentSlot(availability, currentDate, currentStart) {
  for (const day of (availability?.days || [])) {
    for (const slot of (day?.slots || [])) {
      if (day.date !== currentDate || slot.start_time !== currentStart.slice(0, 5)) {
        return { day, slot };
      }
    }
  }
  return null;
}

async function verify24hLockRefusal(page, ctx, openSlot) {
  const { baseUrl, db, fixture, json } = ctx;
  const lockedPayload = await json(await page.request.get(`${baseUrl}/api/public/reschedule/${fixture.rescheduleLockedToken}`));
  assert.notEqual(lockedPayload.state, 'reschedulable');
  assert.equal(lockedPayload.reason, 'self_serve_notice');

  await page.goto(`${baseUrl}/reschedule/${fixture.rescheduleLockedToken}`);
  await page.getByText(/coming up too soon to move online/i).waitFor();
  assert.equal(await page.getByRole('button', { name: /Confirm/ }).count(), 0);

  const beforeRow = await db('scheduled_services').where({ id: fixture.selfServeLockedAppointmentId }).first('scheduled_date', 'window_start');
  const refused = await json(await page.request.post(`${baseUrl}/api/public/reschedule/${fixture.rescheduleLockedToken}`, {
    data: { date: openSlot.day.date, start_time: openSlot.slot.start_time, end_time: openSlot.slot.end_time, technician_id: openSlot.slot.technician_id || null },
  }), 409);
  assert.equal(refused.code, 'SELF_SERVE_NOTICE');
  const afterRow = await db('scheduled_services').where({ id: fixture.selfServeLockedAppointmentId }).first('scheduled_date', 'window_start');
  assert.deepEqual(afterRow, beforeRow, 'Locked visit must stay untouched after 409 refusal');
}

async function verifySelfServeReschedule(page, ctx, session, openDate) {
  const { baseUrl, db, fixture, json, captureFile } = ctx;
  await page.goto(`${baseUrl}/login`);
  await page.evaluate(({ token, refreshToken }) => {
    localStorage.clear();
    localStorage.setItem('waves_token', token);
    if (refreshToken) localStorage.setItem('waves_refresh_token', refreshToken);
  }, { token: session.token, refreshToken: session.refreshToken || '' });

  await page.goto(`${baseUrl}/`);
  const rescheduleLink = page.locator(`a[href*="/reschedule/${fixture.rescheduleToken}"]`).first();
  await rescheduleLink.waitFor();

  const reschResPromise = page.waitForResponse((res) => res.url().endsWith(`/api/public/reschedule/${fixture.rescheduleToken}`) && res.request().method() === 'GET');
  await page.goto(`${baseUrl}/reschedule/${fixture.rescheduleToken}`);
  const reschPayload = await (await reschResPromise).json();
  assert.equal(reschPayload.state, 'reschedulable');

  const picked = pickDifferentSlot(reschPayload.availability, openDate, '10:00:00');
  assert.ok(picked, 'Expected an alternative open slot for self-serve reschedule');

  const beforeSms = fs.readFileSync(captureFile, 'utf8').split('\n').filter(Boolean).length;
  if (picked.day.date !== reschPayload.availability?.days?.[0]?.date && picked.day.fullDate) {
    await page.getByRole('option', { name: new RegExp(picked.day.fullDate) }).click();
  }
  await page.getByRole('button', { name: new RegExp(`^Choose ${picked.slot.start_label}`) }).first().click();
  const commitPromise = page.waitForResponse((res) => res.url().endsWith(`/api/public/reschedule/${fixture.rescheduleToken}`) && res.request().method() === 'POST');
  await page.getByRole('button', { name: /Confirm/ }).click();
  const committed = await json(await commitPromise, 200);
  assert.equal(committed.newDate, picked.day.date);

  await page.getByText(/all set/i).first().waitFor();
  const logs = await db('reschedule_log').where({ scheduled_service_id: fixture.selfServeRescheduleAppointmentId });
  assert.equal(logs.length, 1, 'Reschedule commit must write reschedule_log');
  let sentSms = false;
  for (let i = 0; i < 15; i++) {
    const capturesAfter = fs.readFileSync(captureFile, 'utf8').split('\n').filter(Boolean).slice(beforeSms).map(JSON.parse);
    if (capturesAfter.some((entry) => entry.kind === 'sms' && entry.to === fixture.cancelPhone)) {
      sentSms = true;
      break;
    }
    await page.waitForTimeout(200);
  }
  assert.ok(sentSms, 'Reschedule must send confirmation SMS');
  return picked;
}

async function verifySelfServeCancelFlow(page, ctx) {
  const { baseUrl, db, fixture, artifactDir, waitForFonts } = ctx;
  await page.goto(`${baseUrl}/?tab=plan`);
  await page.getByText('Account Options', { exact: true }).waitFor();

  const previewPromise = page.waitForResponse((res) => res.url().endsWith('/api/requests/cancel-resolution'));
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal((await previewPromise).status(), 200);

  await page.getByRole('heading', { name: /Review cancelling/ }).waitFor();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Price', exact: true }).click();

  const reasonPreview = page.waitForResponse((res) => res.url().endsWith('/api/requests/cancel-resolution'));
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal((await reasonPreview).status(), 200);

  // The answer can arrive before the page draws the next screen: wait for the offer or the final step, then look.
  const skipOfferBtn = page.getByRole('button', { name: /Continue with cancellation/ });
  await skipOfferBtn.or(page.getByRole('button', { name: 'Cancel my plan', exact: true })).first().waitFor();
  if (await skipOfferBtn.count()) await skipOfferBtn.first().click();

  const submitCancel = page.waitForResponse((res) => res.url().endsWith('/api/requests') && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'Cancel my plan', exact: true }).click();
  const submitCancelStatus = (await submitCancel).status();
  assert.ok(submitCancelStatus === 200 || submitCancelStatus === 201, `Expected 200/201 from POST /api/requests, got ${submitCancelStatus}`);

  await page.getByRole('status').filter({ hasText: /cancel/i }).first().waitFor();
  await waitForFonts(page);
  await page.screenshot({ path: path.join(artifactDir, 'customer-cancel-reschedule-mobile.png'), fullPage: false });

  const reqRows = await db('service_requests').where({ customer_id: fixture.cancelCustomerId, category: 'cancellation' });
  assert.equal(reqRows.length, 1, 'CancelFlow must record cancellation service_request');
  const caseRows = await db('cancellation_cases').where({ customer_id: fixture.cancelCustomerId });
  assert.equal(caseRows.length, 1, 'CancelFlow v2 must record cancellation_cases row');
  const cancelledCustomer = await db('customers').where({ id: fixture.cancelCustomerId }).first('active', 'pipeline_stage', 'churned_at');
  assert.equal(cancelledCustomer.active, false, 'Target customer must be marked inactive after self-service cancel');
  assert.equal(cancelledCustomer.pipeline_stage, 'churned', 'Target customer pipeline_stage must move to churned');
  assert.ok(cancelledCustomer.churned_at, 'Target customer must record churned_at');
  const cancelledRecurringVisit = await db('scheduled_services')
    .where({ id: fixture.selfServeRescheduleAppointmentId })
    .first('status');
  assert.equal(cancelledRecurringVisit.status, 'cancelled', 'Target customer recurring visit must be cancelled');
  const primaryCustomer = await db('customers').where({ id: fixture.customerId }).first('active');
  assert.equal(primaryCustomer.active, true, 'Primary fixture customer must stay active and untouched');
}

module.exports = {
  name: 'customer-self-service-cancel-and-reschedule',
  async run(ctx) {
    const { page, db, fixture } = ctx;
    const weekly = await db('system_settings').where({ key: 'schedule_weekly_days_off' }).first('value');
    const daysOff = JSON.parse(weekly?.value || '[0,6]').map(Number);
    const blackouts = new Set((await db('schedule_blackout_dates').select(db.raw('date::text AS date'))).map((r) => r.date));
    const openDate = nextOpenSelfServeDate(daysOff, blackouts);
    const locked = inside24hFutureSlot();

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      const session = await loginCancelCustomerViaOtp(page, ctx);

      await insertVisit(db, fixture, {
        id: fixture.selfServeRescheduleAppointmentId,
        customer_id: fixture.cancelCustomerId,
        technician_id: fixture.technicianId,
        scheduledDate: openDate,
        windowStart: '10:00:00',
        status: 'confirmed',
        is_recurring: true,
        recurring_pattern: 'quarterly',
        reschedule_token: fixture.rescheduleToken,
      });
      await db('appointment_reminders').insert({
        scheduled_service_id: fixture.selfServeRescheduleAppointmentId,
        customer_id: fixture.cancelCustomerId,
        appointment_time: parseETDateTime(`${openDate}T10:00:00`),
        service_type: fixture.serviceName,
        source: 'manual',
        confirmation_sent: false,
      });

      const movedTo = await verifySelfServeReschedule(page, ctx, session, openDate);

      await insertVisit(db, fixture, {
        id: fixture.selfServeLockedAppointmentId,
        customer_id: fixture.cancelCustomerId,
        technician_id: fixture.technicianId,
        scheduledDate: locked.scheduledDate,
        windowStart: locked.windowStart,
        status: 'confirmed',
        reschedule_token: fixture.rescheduleLockedToken,
      });

      await verify24hLockRefusal(page, ctx, movedTo);
      await verifySelfServeCancelFlow(page, ctx);

      return {
        openDate,
        rescheduledToDate: movedTo.day.date,
        lockedNoticeRefused: 409,
        cancelFlowVerified: true,
      };
    } finally {
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
  },
};
