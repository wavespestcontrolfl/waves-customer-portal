'use strict';
/* global document, localStorage */
const path = require('node:path');
const assert = require('node:assert/strict');
const { etDateString } = require('../../../server/utils/datetime-et');
const { insertVisit } = require('../fixtures');

function collectDayVisitIds(payload) {
  const ids = new Set();
  const list = Array.isArray(payload) ? payload : (payload?.services || payload?.appointments || []);
  for (const row of list) if (row?.id != null) ids.add(String(row.id));
  for (const tech of (payload?.techSummary || [])) {
    for (const row of (tech?.services || [])) if (row?.id != null) ids.add(String(row.id));
  }
  return ids;
}

async function assertTechApiIsolation(page, ctx, today) {
  const { baseUrl, fixture, json } = ctx;
  const techHeaders = { Authorization: `Bearer ${ctx.techToken}` };

  const settingsRes = await page.request.get(`${baseUrl}/api/admin/settings`, { headers: techHeaders });
  assert.equal(settingsRes.status(), 403, 'Tech #2 must receive 403 on admin-only /api/admin/settings');

  const todayFeed = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${today}`, { headers: techHeaders }));
  const todayList = Array.isArray(todayFeed) ? todayFeed : (todayFeed.services || todayFeed.appointments || []);
  const mine = todayList.find((row) => String(row.id) === String(fixture.techTwoCloseoutAppointmentId));
  assert.ok(mine, 'Tech #2 today feed must include his assigned pest visit');
  assert.equal(collectDayVisitIds(todayFeed).has(String(fixture.techTwoOwnerTodayLawnAppointmentId)), false, 'Tech #2 must not see owner tech lawn visit');
  assert.deepEqual((todayFeed.technicians || []).map((t) => String(t.id)), [String(fixture.technicianId)], 'Tech #2 feed must list only himself in technicians[]');
  for (const hiddenKey of ['monthlyRate', 'leadScore', 'discountAmount', 'pricingProvenance']) {
    assert.equal(Object.prototype.hasOwnProperty.call(mine, hiddenKey), false, `Tech #2 today row must strip ${hiddenKey}`);
  }
  if (mine.billingLane) {
    assert.equal(Object.prototype.hasOwnProperty.call(mine.billingLane, 'monthlyRate'), false, 'Tech #2 today row billingLane must strip monthlyRate');
  }

  const futureFeed = await json(await page.request.get(`${baseUrl}/api/admin/schedule?date=${fixture.nextDate}`, { headers: techHeaders }));
  const futureList = Array.isArray(futureFeed) ? futureFeed : (futureFeed.services || futureFeed.appointments || []);
  for (const row of futureList) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'monthlyRate'), false, 'Future-day rows must strip monthlyRate for techs');
    if (row.billingLane?.prediction) {
      assert.equal(row.billingLane.prediction.amount, null, 'Future-day rows must redact prediction.amount for techs');
      assert.equal(row.billingLane.prediction.grossAmount, null, 'Future-day rows must redact prediction.grossAmount for techs');
    }
  }

  const catalog = await json(await page.request.get(`${baseUrl}/api/admin/dispatch/products/catalog`, { headers: techHeaders }));
  assert.ok(Array.isArray(catalog.products) && catalog.products.length > 0, 'Products catalog should load for tech');
  for (const hiddenCostKey of ['cost_per_unit', 'best_price', 'best_vendor']) {
    assert.ok(catalog.products.every((p) => !Object.prototype.hasOwnProperty.call(p, hiddenCostKey)), `Catalog must strip ${hiddenCostKey} for techs`);
  }
}

async function completeVisitInBrowser(page, ctx) {
  const { baseUrl, fixture, artifactDir, waitForFonts } = ctx;
  await page.goto(`${baseUrl}/admin/login`);
  await page.evaluate(({ token, id }) => {
    localStorage.removeItem('waves_token');
    localStorage.removeItem('waves_refresh_token');
    localStorage.setItem('waves_admin_token', token);
    localStorage.setItem('waves_admin_user', JSON.stringify({ id, name: 'QA Technician', role: 'technician' }));
  }, { token: ctx.techToken, id: fixture.technicianId });

  // Deep link to admin-only /admin/dashboard must bounce to the technician's first screen, the
  // Scoreboard tab of Schedule (owner 2026-12-21).
  await page.goto(`${baseUrl}/admin/dashboard`);
  await page.waitForURL((url) => url.pathname === '/admin/dispatch' && url.searchParams.get('tab') === 'scoreboard');
  await page.getByRole('button', { name: 'Ask Waves', exact: true }).waitFor();
  assert.equal(await page.getByText('QA Unrelated').count(), 0, 'Owner tech customer must not appear on Tech #2 first screen');

  await page.goto(`${baseUrl}/admin/today`);

  const stopButton = page.getByRole('button', { name: /QA Sibling/ }).first();
  await stopButton.waitFor();
  const visibleText = await page.evaluate(() => document.body.innerText);
  assert.equal(visibleText.includes('QA Unrelated'), false, 'Owner tech customer must not appear on Tech #2 Today screen');
  assert.equal(visibleText.includes('Held from calls'), false, 'Admin held-calls banner must stay hidden from techs');
  assert.equal(visibleText.includes('$55'), false, 'Customer monthly_rate must not leak into Tech #2 Today UI');

  await stopButton.click();
  await page.getByRole('button', { name: 'En route', exact: true }).waitFor();
  const enRouteRes = page.waitForResponse((res) => res.url().endsWith(`/api/tech/services/${fixture.techTwoCloseoutAppointmentId}/en-route`) && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'En route', exact: true }).click();
  assert.equal((await enRouteRes).status(), 200);

  const onSiteBtn = page.getByRole('button', { name: 'On site', exact: true });
  await onSiteBtn.waitFor();
  const onSiteRes = page.waitForResponse((res) => res.url().endsWith(`/api/tech/services/${fixture.techTwoCloseoutAppointmentId}/on-site`) && res.request().method() === 'POST');
  await onSiteBtn.click();
  assert.equal((await onSiteRes).status(), 200);

  await page.getByRole('button', { name: 'Report', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Service Recap' });
  await dialog.waitFor();
  await dialog.getByPlaceholder(/Quick internal note/).fill('QA Tech #2 perimeter pest closeout');

  const textCheckbox = dialog.getByRole('checkbox', { name: 'Text this recap to the customer' });
  if (await textCheckbox.isChecked()) await textCheckbox.uncheck();

  const completeRes = page.waitForResponse((res) => res.url().endsWith(`/api/admin/dispatch/${fixture.techTwoCloseoutAppointmentId}/pest-recap`) && res.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Complete Service', exact: true }).click();
  assert.equal((await completeRes).status(), 200);
  await dialog.waitFor({ state: 'hidden' });

  await waitForFonts(page);
  await page.screenshot({ path: path.join(artifactDir, 'tech-two-today-mobile.png'), fullPage: false });
}

module.exports = {
  name: 'tech-two-browser-schedule-and-closeout',
  async run(ctx) {
    const { page, db, fixture, baseUrl, json } = ctx;
    const today = etDateString();
    const lawnService = await db('services')
      .where('is_active', true)
      .whereIn('category', ['lawn_care', 'tree_shrub'])
      .orderBy('service_key', 'asc')
      .first('id', 'name');
    assert.ok(lawnService, 'Active lawn_care or tree_shrub service required');

    await insertVisit(db, fixture, {
      id: fixture.techTwoCloseoutAppointmentId,
      customer_id: fixture.siblingCustomerId,
      technician_id: fixture.technicianId,
      service_id: fixture.serviceId,
      service_type: fixture.serviceName,
      scheduledDate: today,
      windowStart: '10:00:00',
      estimatedPrice: 99,
      status: 'confirmed',
    });
    await insertVisit(db, fixture, {
      id: fixture.techTwoOwnerTodayLawnAppointmentId,
      customer_id: fixture.foreignCustomerId,
      technician_id: fixture.otherTechnicianId,
      service_id: lawnService.id,
      service_type: lawnService.name,
      scheduledDate: today,
      windowStart: '11:00:00',
      estimatedPrice: 120,
      status: 'confirmed',
    });

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await assertTechApiIsolation(page, ctx, today);
      await completeVisitInBrowser(page, ctx);

      const completedRow = await db('scheduled_services').where({ id: fixture.techTwoCloseoutAppointmentId }).first('status');
      assert.equal(completedRow.status, 'completed', 'Completed visit must persist status=completed');
      const recordRow = await db('service_records').where({ scheduled_service_id: fixture.techTwoCloseoutAppointmentId }).first('id', 'technician_notes');
      assert.ok(recordRow, 'Browser completion must create a service_records row');

      // Duplicate completion with a fresh Idempotency-Key must be refused (409).
      await json(await page.request.post(`${baseUrl}/api/admin/dispatch/${fixture.techTwoCloseoutAppointmentId}/complete`, {
        headers: { Authorization: `Bearer ${ctx.techToken}`, 'Idempotency-Key': `${fixture.runId}-tech2-dup` },
        data: { customerRecap: 'Duplicate attempt', sendCompletionSms: false },
      }), 409);

      return {
        today,
        completedVisitId: fixture.techTwoCloseoutAppointmentId,
        serviceRecordId: recordRow.id,
        duplicateRefused: 409,
      };
    } finally {
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
  },
};
