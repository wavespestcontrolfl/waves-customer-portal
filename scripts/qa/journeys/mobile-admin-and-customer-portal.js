'use strict';
/* global document, localStorage */
const path = require('node:path');
const assert = require('node:assert/strict');

async function assertNoMobileOverflow(page, routeLabel) {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(scrollWidth <= 391, `Expected no horizontal overflow at 390px on ${routeLabel}, got ${scrollWidth}px`);
}

async function seedCustomerSession(page, baseUrl, token, refreshToken) {
  await page.goto(`${baseUrl}/login`);
  await page.evaluate(({ t, rt }) => {
    localStorage.clear();
    localStorage.setItem('waves_token', t);
    if (rt) localStorage.setItem('waves_refresh_token', rt);
  }, { t: token, rt: refreshToken || '' });
}

async function seedAdminSession(page, baseUrl, token, adminId) {
  await page.goto(`${baseUrl}/admin/login`);
  await page.evaluate(({ t, id }) => {
    localStorage.removeItem('waves_token');
    localStorage.removeItem('waves_refresh_token');
    localStorage.setItem('waves_admin_token', t);
    localStorage.setItem('waves_admin_user', JSON.stringify({ id, name: 'QA Admin', role: 'admin' }));
  }, { t: token, id: adminId });
}

async function verifyCustomerMobilePortal(page, ctx) {
  const { baseUrl, artifactDir, waitForFonts } = ctx;
  await seedCustomerSession(page, baseUrl, ctx.customerToken, ctx.customerRefreshToken);

  for (const [tabUrl, label, waitForTab] of [
    [`${baseUrl}/`, 'customer /', () => page.getByText("Today's visit", { exact: true }).waitFor()],
    [`${baseUrl}/?tab=visits`, 'customer visits', () => page.getByRole('button', { name: 'Upcoming', exact: true }).waitFor()],
    [`${baseUrl}/?tab=billing`, 'customer billing', () => page.locator('#billing-payment-methods').waitFor()],
    [`${baseUrl}/?tab=plan`, 'customer plan', () => page.getByRole('button', { name: 'Cancel plan', exact: true }).waitFor()],
  ]) {
    await page.goto(tabUrl);
    await waitForTab();
    assert.equal(new URL(page.url()).pathname.startsWith('/login'), false, `${label} must stay authenticated`);
    await assertNoMobileOverflow(page, label);
    if (tabUrl === `${baseUrl}/`) {
      await waitForFonts(page);
      await page.screenshot({ path: path.join(artifactDir, 'mobile-customer-portal.png'), fullPage: false });
    }
  }
}

async function verifyAdminMobileSurfaces(page, ctx) {
  const { baseUrl, fixture, artifactDir, waitForFonts } = ctx;
  await seedAdminSession(page, baseUrl, ctx.adminToken, fixture.adminId);

  for (const [routePath, label] of [
    ['/admin/dashboard', 'admin dashboard'],
    ['/admin/customers', 'admin customers'],
    ['/admin/communications', 'admin communications'],
  ]) {
    await page.goto(`${baseUrl}${routePath}`);
    await page.locator('.admin-main').waitFor();
    await assertNoMobileOverflow(page, label);
  }

  await page.goto(`${baseUrl}/admin/dispatch?tab=schedule&date=${fixture.date}`);
  const stopButton = page.getByRole('button', { name: /QA Sibling/ }).first();
  await stopButton.waitFor();
  await assertNoMobileOverflow(page, 'admin dispatch schedule');
  await stopButton.click();

  const completeHeading = page.getByText('Complete service', { exact: true });
  await completeHeading.waitFor();
  await page.getByRole('button', { name: 'Details', exact: true }).click();

  const detailSheet = page.getByRole('dialog', { name: 'Appointment details' });
  await detailSheet.waitFor();
  await assertNoMobileOverflow(page, 'admin dispatch detail sheet');
  await waitForFonts(page);
  await page.screenshot({ path: path.join(artifactDir, 'mobile-admin-dispatch.png'), fullPage: false });
  await detailSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await detailSheet.waitFor({ state: 'hidden' });
}

module.exports = {
  name: 'mobile-admin-and-customer-portal',
  async run(ctx) {
    const { page, baseUrl } = ctx;
    const pageErrors = [];
    const serverErrors = [];
    const onPageError = (err) => pageErrors.push(err.message);
    const onResponse = (res) => {
      if (res.url().includes('/api/') && res.status() >= 500) {
        serverErrors.push(`${res.status()} ${res.url()}`);
      }
    };

    page.on('pageerror', onPageError);
    page.on('response', onResponse);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyCustomerMobilePortal(page, ctx);
      await verifyAdminMobileSurfaces(page, ctx);

      // Auth refusal at 390px: cleared admin session bounces /admin/dashboard to /admin/login.
      await page.evaluate(() => {
        localStorage.removeItem('waves_admin_token');
        localStorage.removeItem('waves_admin_user');
      });
      await page.goto(`${baseUrl}/admin/dashboard`);
      await page.waitForURL((url) => url.pathname === '/admin/login');
      await assertNoMobileOverflow(page, 'admin login redirect');

      assert.deepEqual(pageErrors, [], `Unexpected pageerror at 390px: ${pageErrors.join('; ')}`);
      assert.deepEqual(serverErrors, [], `Unexpected 5xx API responses at 390px: ${serverErrors.join('; ')}`);

      return {
        customerMobileTabsChecked: 4,
        adminMobileRoutesChecked: 4,
        detailSheetOpenedAndClosed: true,
        unauthenticatedRedirect: '/admin/login',
      };
    } finally {
      page.off('pageerror', onPageError);
      page.off('response', onResponse);
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
  },
};
