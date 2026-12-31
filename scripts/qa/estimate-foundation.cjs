'use strict';
// Actual admin routes with synthetic API responses. No database, customer,
// pricing service, provider send, or other external request is reached.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webkit } = require('playwright');
const { previewServer, launchBrowser, evidence, waitForFonts } = require('./browser');
const root = path.resolve(__dirname, '../..');
const baseline = process.argv.includes('--baseline');
const output = path.join(root, '.tmp/estimate-foundation', baseline ? 'baseline' : 'current');
const { source, createFixtures } = require('./estimate-foundation-fixtures.cjs');

async function main() {
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), baseline, passed: false, scenarios: [], screenshots: [] };
  let server;
  try {
    server = await previewServer(root, process.argv.find((arg) => arg.startsWith('http://')));
    for (const [device, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
      const browser = device === 'desktop' ? await launchBrowser() : await webkit.launch({ headless: true });
      try {
        const context = await browser.newContext({ viewport, hasTouch: device === 'mobile', timezoneId: 'America/New_York', serviceWorkers: 'block' });
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        page.setDefaultNavigationTimeout(60000);
        const state = { device, errors: [], consoleErrors: [], unmatched: [], reads: [], writes: [], geometry: [], passed: false };
        report.scenarios.push(state);
        let releaseCreate;
        const pendingCreate = new Promise((resolve) => { releaseCreate = resolve; });
        let releaseCalculation;
        const pendingCalculation = new Promise((resolve) => { releaseCalculation = resolve; });
        const fixtures = createFixtures({ baseUrl: server.baseUrl, pendingCreate, pendingCalculation });
        const { records } = fixtures;
        await page.addInitScript(() => {
          localStorage.setItem('waves_admin_token', 'synthetic-local-token');
          localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'fixture-user', role: 'admin', name: 'Fixture operator' }));
          if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'synthetic-local-test' });
          const originalFetch = window.fetch.bind(window);
          window.fetch = (input, options) => new URL(String(input), window.location.href).href === `${window.location.origin}/api/admin/usage/track` && options?.method === 'POST'
            ? Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
            : originalFetch(input, options);
        });
        page.on('pageerror', (error) => state.errors.push(error.message));
        page.on('console', (message) => { if (message.type() === 'error') state.consoleErrors.push({ text: message.text(), url: message.location().url }); });
        await page.route('**/*', async (route) => {
          const request = route.request(), url = new URL(request.url());
          if (url.origin !== server.baseUrl || url.pathname.startsWith('/socket.io')) return route.abort();
          if (!url.pathname.startsWith('/api/')) return route.continue();
          const method = request.method(), endpoint = url.pathname;
          const body = method === 'GET' ? null : request.postDataJSON();
          if (method === 'GET') state.reads.push({ endpoint, method });
          else state.writes.push({ endpoint, method, body });
          try {
            const { body: response, status } = await fixtures.dispatch(method, endpoint, body);
            return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(response) });
          } catch (error) {
            state.unmatched.push({ endpoint, method, error: error.message });
            return route.abort();
          }
        });
        // The contact boxes are closed behind "Estimate goes to: …" until asked
        // for; open them before reading or filling the name.
        async function contactName() {
          const box = page.getByLabel('Customer name', { exact: true });
          if (!(await box.isVisible())) {
            await page.locator('button[aria-controls="estimate-contact-fields"]').click();
          }
          return box;
        }
        async function screenshot(name, locator) {
          if (locator) await locator.scrollIntoViewIfNeeded();
          await waitForFonts(page);
          const file = path.join(output, `${device}-${name}.png`);
          await page.screenshot({ path: file });
          report.screenshots.push(path.relative(root, file));
        }
        await page.goto(`${server.baseUrl}/admin/estimates?tab=new`);
        await page.getByRole('heading', { name: 'Create estimate', exact: true }).waitFor();
        assert.equal(new URL(page.url()).pathname, '/admin/pipeline', 'The existing redirect remains authoritative');
        await screenshot('create');
        await (await contactName()).fill('Avery Example');
        await page.getByRole('textbox', { name: 'Phone', exact: true }).fill('+19415550100');
        await page.getByRole('textbox', { name: 'Email', exact: true }).fill('avery@example.invalid');
        await page.getByRole('textbox', { name: 'Service address', exact: true }).fill(source.address);
        await page.getByRole('spinbutton', { name: 'Home Sq Ft', exact: true }).fill('2000');
        await page.getByRole('spinbutton', { name: 'Lot Sq Ft', exact: true }).fill('6000');
        await page.getByRole('switch', { name: 'Pest Control', exact: true }).check();
        await page.getByRole('textbox', { name: 'Customer-visible notes', exact: true }).fill('Retain this unsaved note.');
        const sections = page.getByRole('navigation', { name: 'Estimate sections', exact: true });
        // Below 640 px the section buttons show their short names.
        const sectionName = (short, rest) => (device === 'mobile' ? short : `${short}${rest}`);
        await sections.getByRole('button', { name: sectionName('Customer', ' & property'), exact: true }).focus();
        if (device === 'desktop') {
          await page.keyboard.press('Tab');
          assert.equal(await sections.getByRole('button', { name: 'Services', exact: true }).evaluate((node) => node === document.activeElement), true);
        } else {
          // WebKit's default keyboard preference skips native buttons on
          // Tab. Verify keyboard activation; device settings remain a
          // physical-device check.
          await sections.getByRole('button', { name: 'Services', exact: true }).focus();
        }
        await page.keyboard.press('Enter');
        assert.equal(await page.locator('#estimate-services').evaluate((node) => node === document.activeElement), true);
        await sections.getByRole('button', { name: sectionName('Pricing', ' & terms'), exact: true }).click();
        assert.equal(await page.getByRole('textbox', { name: 'Customer-visible notes', exact: true }).inputValue(), 'Retain this unsaved note.');
        await screenshot('services', page.locator('#estimate-services'));
        await screenshot('pricing', page.locator('#estimate-pricing'));
        const generate = page.getByRole('button', { name: 'Generate Estimate', exact: true });
        const beforeGenerate = await generate.boundingBox();
        try {
          const calculationRequest = page.waitForRequest((request) => request.method() === 'POST' && request.url() === `${server.baseUrl}/api/admin/estimator/calculate-estimate`);
          await generate.click();
          const calculation = (await calculationRequest).postDataJSON();
          assert.equal(calculation.profile.homeSqFt, 2000);
          assert.equal(calculation.profile.lotSqFt, 6000);
          assert.deepEqual(calculation.selectedServices, ['PEST']);
          assert.equal(calculation.options.pestFreq, 4);
          assert.equal(calculation.options.address, source.address);
          assert.equal(calculation.options.manualDiscount, null);
          assert.deepEqual(calculation.options.serviceSpecificDiscounts, []);
          const busyGenerate = page.locator('#estimate-review button[aria-busy="true"]');
          await busyGenerate.waitFor();
          assert.equal((await busyGenerate.innerText()).trim(), 'Generate Estimate');
          assert.equal(await busyGenerate.isDisabled(), true);
          const pendingGenerate = await busyGenerate.boundingBox();
          assert.equal(pendingGenerate.width, beforeGenerate.width, 'Generate width must remain stable while pending');
          assert.equal(pendingGenerate.height, beforeGenerate.height, 'Generate height must remain stable while pending');
          state.pendingGenerate = { label: 'Generate Estimate', width: pendingGenerate.width, height: pendingGenerate.height };
        } finally { releaseCalculation(); }
        const save = page.getByRole('button', { name: 'Save', exact: true });
        await save.waitFor();
        await screenshot('review', page.locator('#estimate-review'));
        const beforeSave = await save.boundingBox();
        await save.click();
        await page.waitForFunction(() => document.querySelector('#estimate-review button[aria-busy="true"]'));
        assert.equal(await save.isDisabled(), true);
        const pendingSave = await save.boundingBox();
        assert.equal(beforeSave.width, pendingSave.width);
        assert.equal(beforeSave.height, pendingSave.height);
        await save.evaluate((node) => node.click());
        assert.equal(state.writes.filter((write) => write.endpoint === '/api/admin/estimates').length, 1);
        state.pendingSave = { width: pendingSave.width, height: pendingSave.height, duplicateSuppressed: true };
        releaseCreate();
        await page.getByText('Example save failed. Please retry.', { exact: true }).waitFor();
        assert.equal(await page.getByRole('textbox', { name: 'Customer-visible notes', exact: true }).inputValue(), 'Retain this unsaved note.');
        await save.click();
        await page.getByText('Draft saved. It has not been sent.', { exact: true }).waitFor();
        const creates = state.writes.filter((write) => write.endpoint === '/api/admin/estimates');
        assert.equal(creates.length, 2);
        assert.equal(creates[0].body.clientDraftId, creates[1].body.clientDraftId);
        assert.equal(new URL(page.url()).searchParams.get('editEstimateId'), 'estimate-example-created');
        await page.reload();
        await page.getByText(/Editing existing estimate for Avery Example/).waitFor();
        assert.equal(await page.getByRole('textbox', { name: 'Customer-visible notes', exact: true }).inputValue(), 'Retain this unsaved note.');
        await (await contactName()).fill('Avery Updated');
        await save.click();
        await page.getByText('Draft saved. It has not been sent.', { exact: true }).waitFor();
        assert.equal(records.get('estimate-example-created').customerName, 'Avery Updated');
        const send = page.getByRole('button', { name: 'Review and send', exact: true });
        await send.click();
        const dialog = page.getByRole('dialog', { name: 'Review and send', exact: true });
        await dialog.getByText('Avery Updated', { exact: true }).waitFor();
        await dialog.getByRole('switch', { name: 'Email', exact: true }).uncheck();
        await screenshot('send-review');
        await screenshot('send-actions', dialog.getByRole('button', { name: 'Confirm send', exact: true }));
        state.sendReview = await dialog.evaluate((node) => ({
          overflow: node.scrollWidth > node.clientWidth,
          targets: [...node.querySelectorAll('button,input[type="datetime-local"],.ui-choice-label')].map((control) => control.getBoundingClientRect().height),
        }));
        assert.equal(state.sendReview.overflow, false);
        assert.ok(state.sendReview.targets.every((height) => height >= 44));
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        assert.equal(await send.evaluate((node) => node === document.activeElement), true);
        fixtures.state.conflictRevision = true;
        await (await contactName()).fill('Keep this unsaved revision');
        await save.click();
        await page.getByText('This example changed in another editor. Reopen the saved estimate.', { exact: true }).waitFor();
        assert.equal(await (await contactName()).inputValue(), 'Keep this unsaved revision');
        assert.equal(records.get('estimate-example-created').customerName, 'Avery Updated');
        await screenshot('conflict', page.locator('#estimate-review'));
        page.once('dialog', (dialog) => dialog.accept());
        await page.goto(`${server.baseUrl}/admin/estimates?editEstimateId=${source.id}`);
        await page.getByText(/Editing existing estimate for Avery Example/).waitFor();
        await screenshot('reopened');
        assert.equal(await page.getByLabel('Type', { exact: true }).inputValue(), 'FIXED');
        assert.equal(await page.getByLabel('Amount', { exact: true }).inputValue(), '25');
        assert.equal(await page.getByRole('textbox', { name: 'Customer-visible notes', exact: true }).inputValue(), source.notes);
        await page.getByRole('button', { name: 'Next estimate (keep services)', exact: true }).click();
        assert.equal(await page.getByRole('textbox', { name: 'Customer-visible notes', exact: true }).inputValue(), '');
        assert.equal(await (await contactName()).inputValue(), '');
        assert.equal(await page.getByRole('switch', { name: 'Pest Control', exact: true }).isChecked(), true);
        assert.equal(await page.getByLabel('Type', { exact: true }).inputValue(), 'NONE');
        for (const label of ['Amount', 'Label (shown on estimate)', 'Internal reason']) {
          assert.equal(await page.getByLabel(label, { exact: true }).inputValue(), '');
        }
        await (await contactName()).fill('Next Example');
        await page.getByRole('spinbutton', { name: 'Home Sq Ft', exact: true }).fill('2000');
        await page.getByRole('button', { name: 'Generate Estimate', exact: true }).click();
        await save.click();
        await page.getByText('Draft saved. It has not been sent.', { exact: true }).waitFor();
        const nextSaved = state.writes.filter((write) => write.endpoint === '/api/admin/estimates').at(-1).body;
        assert.equal(nextSaved.customerName, 'Next Example');
        for (const key of ['customerId', 'propertyId']) assert.equal(nextSaved[key], null, `Next estimate clears ${key}`);
        for (const key of ['address', 'customerPhone', 'customerEmail']) assert.equal(nextSaved[key], '', `Next estimate clears ${key}`);
        assert.equal(nextSaved.notes, '');
        assert.equal(nextSaved.estimateData.inputs.manualDiscountType, 'NONE');
        for (const key of ['manualDiscountPreset', 'manualDiscountValue', 'manualDiscountLabel', 'manualDiscountInternalReason']) {
          assert.equal(nextSaved.estimateData.inputs[key], '');
        }
        assert.deepEqual(nextSaved.estimateData.inputs.serviceSpecificDiscountKeys, []);
        await page.getByRole('switch', { name: 'Lawn Care', exact: true }).check();
        for (const [width, height] of [[390, 844], [700, 900], [820, 1180], [1024, 768], [1440, 1000], [844, 390]]) {
          await page.setViewportSize({ width, height });
          // The admin shell swaps its sidebar for the phone bar in a render after
          // the resize event. Let that render land, then give a squeezed mid-swap
          // layout up to 3 s to clear. An overflow that stays still fails below.
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await page.waitForFunction(() => {
            const builder = document.querySelector('.estimate-builder');
            return document.documentElement.scrollWidth <= innerWidth && builder.scrollWidth <= builder.clientWidth;
          }, null, { timeout: 3000 }).catch(() => {});
          const geometry = await page.locator('.estimate-builder').evaluate((builder) => {
            const visible = (node) => node.getBoundingClientRect().height > 0 && !node.closest('details:not([open])');
            const buttons = [...builder.querySelectorAll('button:not([role="switch"])')].filter(visible);
            const switches = [...builder.querySelectorAll('[role="switch"]')].filter(visible);
            const controls = [...builder.querySelectorAll('input,select,textarea')].filter(visible);
            const measurements = (node) => ({
              name: (node.getAttribute('aria-labelledby') || '').split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim()
                || node.getAttribute('aria-label')?.trim() || [...(node.labels || [])].map((label) => label.textContent.trim()).join(' ').trim()
                || (node.tagName === 'BUTTON' ? node.textContent.trim() : ''),
              height: node.getBoundingClientRect().height, size: parseFloat(getComputedStyle(node).fontSize),
            });
            return {
              viewport: { width: innerWidth, height: innerHeight }, coarse: matchMedia('(any-pointer: coarse)').matches,
              overflow: document.documentElement.scrollWidth > innerWidth || builder.scrollWidth > builder.clientWidth,
              shortButtons: buttons.map(measurements).filter((node) => node.height < 44),
              shortControls: controls.filter((node) => !['checkbox', 'radio'].includes(node.type)).map(measurements).filter((node) => node.height < 44),
              smallFields: controls.filter((node) => !['checkbox', 'radio', 'range'].includes(node.type)).map(measurements).filter((node) => node.size < 16),
              unlabelled: controls.map(measurements).filter((node) => !node.name),
              shortChoices: switches.filter((node) => !node.labels?.[0] || node.labels[0].getBoundingClientRect().height < 44).map(measurements),
            };
          });
          state.geometry.push(geometry);
          assert.equal(geometry.coarse, device === 'mobile', `${device} ${width}px: expected pointer mode`);
          assert.equal(geometry.overflow, false, `${device} ${width}px: horizontal overflow`);
          for (const key of ['shortButtons', 'shortControls', 'smallFields', 'unlabelled', 'shortChoices']) assert.deepEqual(geometry[key], [], `${device} ${width}px: ${key}`);
        }
        await page.setViewportSize(viewport);
        // Enter through the real lead-prefill route. Reopening a draft clears
        // lead linkage intentionally and cannot seed this regression check.
        fixtures.state.conflictRevision = false;
        page.once('dialog', (dialog) => dialog.accept());
        await page.goto(`${server.baseUrl}/admin/estimates?tab=new&leadId=lead-example-a&customerName=Lead%20Example`);
        await page.getByRole('heading', { name: 'Create estimate', exact: true }).waitFor();
        assert.equal(await (await contactName()).inputValue(), 'Lead Example');
        await page.getByRole('spinbutton', { name: 'Home Sq Ft', exact: true }).fill('2000');
        await page.getByRole('switch', { name: 'Pest Control', exact: true }).check();
        await page.getByRole('button', { name: 'Generate Estimate', exact: true }).click();
        await save.click();
        await page.getByText('Draft saved. It has not been sent.', { exact: true }).waitFor();
        const leadSaved = state.writes.filter((write) => write.method === 'POST' && write.endpoint === '/api/admin/estimates').at(-1).body;
        assert.equal(leadSaved.leadId, 'lead-example-a', 'Lead linkage must be seeded before testing reset');
        assert.equal(leadSaved.estimateData.inputs.leadId, 'lead-example-a');
        await page.getByRole('button', { name: 'Next estimate (keep services)', exact: true }).click();
        assert.equal(new URL(page.url()).searchParams.has('leadId'), false);
        await (await contactName()).fill('After Lead Example');
        await page.getByRole('spinbutton', { name: 'Home Sq Ft', exact: true }).fill('2000');
        assert.equal(await page.getByRole('switch', { name: 'Pest Control', exact: true }).isChecked(), true);
        await page.getByRole('button', { name: 'Generate Estimate', exact: true }).click();
        await save.click();
        await page.getByText('Draft saved. It has not been sent.', { exact: true }).waitFor();
        const afterLead = state.writes.filter((write) => write.method === 'POST' && write.endpoint === '/api/admin/estimates').at(-1).body;
        assert.equal(afterLead.customerName, 'After Lead Example');
        assert.equal(afterLead.leadId, null, 'Next estimate must not relink the previous lead');
        assert.equal(afterLead.estimateData.inputs.leadId, '');
        assert.notEqual(afterLead.clientDraftId, leadSaved.clientDraftId);
        state.leadReset = { seededLeadId: leadSaved.leadId, nextLeadId: afterLead.leadId, newDraft: true };
        assert.deepEqual(state.unmatched, []);
        assert.deepEqual(state.errors, []);
        assert.deepEqual(state.consoleErrors, [
          { text: 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)', url: `${server.baseUrl}/api/admin/estimates` },
          { text: 'Failed to load resource: the server responded with a status of 409 (Conflict)', url: `${server.baseUrl}/api/admin/estimates/estimate-example-created` },
        ]);
        const allowedReads = new Set([
          'GET /api/admin/auth/me',
          'GET /api/admin/feature-flags',
          'GET /api/admin/communications/unread-count',
          'GET /api/admin/notifications/unread-count',
          'GET /api/admin/discounts',
          'GET /api/admin/triage',
          'GET /api/admin/leads/lead-example-a',
          'GET /api/tech/dictation/availability',
          'GET /api/admin/pricing-config/lawn_pricing_v2',
          'GET /api/admin/pricing-config/mosquito_misting_pricing',
          'GET /api/admin/pricing-config/onetime_boracare',
          'GET /api/admin/pricing-config/onetime_flea',
          'GET /api/admin/pricing-config/palm_pricing',
          'GET /api/admin/pricing-config/rodent_bait_brackets',
          'GET /api/admin/pricing-config/rodent_dead_animal_removal',
          'GET /api/admin/pricing-config/rodent_setup_fee',
          'GET /api/admin/pricing-config/rodent_waveguard',
          'GET /api/admin/pricing-config/termite_annual_plan',
          'GET /api/admin/pricing-config/termite_rental',
          'GET /api/admin/pricing-config/ts_material_rates',
          `GET /api/admin/customers/${source.customerId}/properties`,
          `GET /api/admin/estimates/customer-spend/${source.customerId}`,
          `GET /api/admin/estimates/${source.id}/edit-source`,
          `GET /api/admin/estimates/${source.id}/group`,
          `GET /api/admin/estimates/${source.id}/walkthrough-photos`,
          'GET /api/admin/estimates/estimate-example-created/edit-source',
          'GET /api/admin/estimates/estimate-example-created/group',
          'GET /api/admin/estimates/estimate-example-created/walkthrough-photos',
          'GET /api/admin/estimates/estimate-example-created/send-preview',
        ]);
        assert.deepEqual(state.reads.filter(({ method, endpoint }) => !allowedReads.has(`${method} ${endpoint}`)), []);
        const allowedWrites = new Set([
          'POST /api/admin/estimator/turf-preview',
          'POST /api/admin/estimator/calculate-estimate',
          'POST /api/admin/estimates',
          'PUT /api/admin/estimates/estimate-example-created',
        ]);
        assert.deepEqual(state.writes.filter(({ method, endpoint }) => !allowedWrites.has(`${method} ${endpoint}`)), []);
        state.passed = true;
        console.log(`Estimate workflow complete: ${device}`);
      } finally { await browser.close(); }
    }
    report.passed = true;
  } catch (error) {
    report.failure = { name: error.name, message: error.message };
    throw error;
  } finally {
    try { await server?.close(); }
    catch (error) {
      report.passed = false;
      report.cleanupFailure = { name: error.name, message: error.message };
      throw error;
    } finally {
      fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    }
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
