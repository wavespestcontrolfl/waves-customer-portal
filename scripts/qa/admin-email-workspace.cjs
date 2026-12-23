'use strict';
// SYNTHETIC UI QA. Only the managed frontend runs; every API is intercepted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { previewServer, launchBrowser, waitForFonts, evidence } = require('./browser');
const root = path.resolve(__dirname, '../..');
const baseline = process.argv.includes('--baseline');
const output = path.join(root, '.tmp/email-workspace', baseline ? 'before' : 'after');
// Inbox rows carry only what the real list route selects: a field it leaves out must be missing here too.
const listColumns = fs.readFileSync(path.join(root, 'server/routes/admin-email.js'), 'utf8').match(/const LIST_COLUMNS = \[([^\]]+)\]/)[1].match(/\w+/g).concat('draft_ready');
const listRow = (mail) => Object.fromEntries(Object.entries(mail).filter(([name]) => listColumns.includes(name)));
const stamp = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const fixtureMail = [
  { id: '00000000-0000-4000-8000-000000000001', gmail_thread_id: 'thread-a', from_address: 'avery@example.invalid', from_name: 'Avery Sample', subject: 'A question before tomorrow’s visit', snippet: 'Should I move the patio furniture before you arrive?', body_text: 'Hi Waves,\n\nShould I move the patio furniture before you arrive tomorrow? The side gate will be unlocked and the dog will be inside.\n\nThanks,\nAvery', classification: 'customer_request', is_read: false, is_starred: false, received_at: stamp(6), to_address: 'office@example.invalid', has_attachments: true, attachments: [{ id: 'fixture-file', gmail_attachment_id: 'fixture-attachment', filename: 'Patio notes.pdf', size_bytes: 24576 }] },
  { id: '00000000-0000-4000-8000-000000000002', gmail_thread_id: 'thread-b', from_address: 'jordan@example.invalid', from_name: 'Jordan Example', subject: 'Please help me find my service report', snippet: 'I would like to review the notes from my last service.', body_text: 'Hello, could you help me find my latest service report? Thank you.', classification: 'customer_request', is_read: false, is_starred: true, received_at: stamp(18) },
  { id: '00000000-0000-4000-8000-000000000003', gmail_thread_id: 'thread-c', from_address: 'morgan@example.invalid', from_name: 'Morgan Fixture', subject: 'Lawn care in Parrish', snippet: 'We are interested in a lawn care plan for our home.', body_text: 'Hello, we are interested in a lawn care plan for our home in Parrish.', classification: 'lead_inquiry', is_read: true, received_at: stamp(35), extracted_data: { person_name: 'Morgan Fixture', service_interest: 'Lawn care', urgency: 'normal' } },
  { id: '00000000-0000-4000-8000-000000000004', gmail_thread_id: 'thread-d', from_address: 'supplier@example.invalid', from_name: 'Sample Supply', subject: 'September supplies', snippet: 'Your requested invoice is ready for review.', body_text: 'Your requested invoice is ready for review.', classification: 'vendor_invoice', is_read: true, received_at: stamp(95), extracted_data: { vendor_name: 'Sample Supply', invoice_amount: '125.00' } },
];
const a = fixtureMail[0], b = fixtureMail[1];
const template = { template_key: 'sample_template', name: 'Sample service notice', mode: 'service', status: 'draft', allowed_variables: [] };
const channel = (page, name) => page.getByRole('navigation', { name: 'Messages section', exact: true }).getByRole('button', { name, exact: true });

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), scenarios: [], requests: [], unmatched: [], pageErrors: [], screenshots: [], geometry: [] };
  let server, browser, safari;
  let stage = 'startup';
  const states = [];
  async function openPage(width, { engine = browser, role = 'admin', theme = 'light', coarse = width < 1100, timezone = 'America/New_York' } = {}) {
    const state = { emails: structuredClone(fixtureMail), role, connected: true, fail: new Set(), sends: [], blocked: [{ id: 'fixture-block', domain: 'unwanted.example.invalid', reason: 'Manual block from admin portal', blocked_count: 3, created_at: stamp(200) }] };
    states.push(state);
    // The top-frame fixture below disables registration. Playwright's blanket
    // block script reads denied APIs inside sandboxed HTML email frames.
    const page = await engine.newPage({ viewport: { width, height: width < 600 ? 844 : 1000 }, hasTouch: coarse, timezoneId: timezone });
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(60000);
    await page.addInitScript((darkMode) => {
      if (window !== window.top) return;
      localStorage.setItem('waves_admin_token', 'fixture-token');
      localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'fixture-owner', role: 'admin' }));
      localStorage.setItem('waves_admin_navigation:fixture-owner', JSON.stringify({ version: 2, pins: [], groups: {}, darkMode, fieldView: false }));
      const realFetch = window.fetch.bind(window);
      window.fetch = (url, options) => String(url).endsWith('/admin/usage/track') ? Promise.resolve(new Response('{}', { headers: { 'Content-Type': 'application/json' } })) : realFetch(url, options);
      navigator.sendBeacon = () => true;
      if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'fixture' });
    }, theme === 'dark');
    page.on('pageerror', (error) => report.pageErrors.push({ stage, message: error.message }));
    page.on('dialog', (dialog) => dialog.accept());
    await page.route('**/*', async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== server.baseUrl || url.pathname.startsWith('/socket.io/')) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const api = url.pathname.slice(4);
      const record = { stage, method: request.method(), path: api, search: url.search };
      report.requests.push(record);
      let body, status = 200;
      if (api === '/admin/auth/me') body = { id: 'fixture-owner', name: 'Fixture operator', email: 'operator@example.invalid', role: state.role };
      else if (api === '/health') body = { status: 'ok', gates: {} };
      else if (api === '/admin/feature-flags') body = { flags: {} };
      else if (api === '/admin/notifications/unread-count') body = { count: 0 };
      else if (api === '/admin/communications/unread-count') body = { conversations: 0 };
      else if (api === '/admin/usage/track') body = {};
      else if (api === '/admin/email/oauth/status') { await state.statusHold; body = { connected: state.connected, address: 'office@waves.invalid' }; }
      else if (api === '/admin/email/signature') body = { signature: '<div><b>Waves Pest Control</b><br>(941) 555-0100<br>www.wavespestcontrol.com</div>' };
      else if (api === '/admin/email/reclassify-options') body = { categories: [] };
      else if (api === '/admin/email/oauth/auth-url') body = { url: `${server.baseUrl}/synthetic-oauth` };
      else if (api === '/admin/email/inbox') {
        await state.inboxHold;
        const search = (url.searchParams.get('search') || '').toLowerCase();
        let emails = state.emails.filter((mail) => !search || `${mail.subject} ${mail.from_name}`.toLowerCase().includes(search));
        if (url.searchParams.get('category') === 'unread') emails = emails.filter((mail) => !mail.is_read);
        if (url.searchParams.get('category') === 'starred') emails = emails.filter((mail) => mail.is_starred);
        body = { emails: emails.map(listRow), total: state.total ?? emails.length };
      }
      else if (api === '/admin/email/stats') body = { total: 42, unread: 7, today: 12, vendor: 4, starred: 3 };
      else if (api === '/admin/email/daily-digest') body = { total_received: 12, leads_created: 2, spam_quarantined: 1, invoices_processed: 2, domains_blocked_today: 0 };
      else if (api === '/admin/email/blocked') body = { blocked: state.blocked };
      // Schedule send: an empty Scheduled list.
      else if (api === '/admin/email/scheduled') body = { emails: [] };
      else if (api === '/admin/email/files') { await state.fileHold; const name = request.postDataBuffer().toString().match(/filename="([^"]+)"/)[1]; const sent = request.postDataBuffer().length; body = { file: { id: `file-${name}`, name, size: sent > 20000 ? sent : 245760 } }; }
      else if (api === '/admin/email/files/video') { state.video = request.postDataJSON(); await state.videoHold; body = { file: { id: 'file-video', name: 'lanai walk.mp4', size: 6 * 1024 * 1024 } }; }
      else if (api === '/admin/email/send') { record.payload = request.postDataJSON(); state.sends.push(record.payload); await state.sendHold; body = { success: true, messageId: 'fixture-sent' }; }
      else if (api.startsWith('/admin/email/thread/')) { await state.threadHold; body = { thread: state.history || state.emails.filter((mail) => api.endsWith(mail.gmail_thread_id)) }; }
      else if (api.startsWith('/admin/email/message/')) {
        const id = api.split('/')[4], mail = state.emails.find((message) => message.id === id) || structuredClone(fixtureMail.find((message) => message.id === id));
        if (api.endsWith('/read')) { if (mail) mail.is_read = true; body = { read: true }; }
        else if (api.endsWith('/star')) { if (mail && !state.fail.has(api)) mail.is_starred = !mail.is_starred; body = { is_starred: mail?.is_starred }; }
        else if (/\/(archive|trash)$/.test(api)) { if (!state.fail.has(api)) state.emails = state.emails.filter((message) => message.id !== id); body = { success: true }; }
        else if (api.endsWith('/reclassify')) body = { classification: { category: 'customer_request', person_name: 'Avery Sample', urgency: 'normal' } };
        else if (api.endsWith('/ai-draft')) { await state.draftHold; body = { reply_draft: 'Thanks for checking. We will review the access notes before your appointment.', check: ['$39', 'Jan 2'], files_in_gmail: ['Access notes.pdf'] }; }
        else if (api.includes('/attachment/')) return route.fulfill({ contentType: 'application/pdf', body: 'Synthetic attachment' });
        else { if (mail) mail.is_read = true; body = mail || { error: 'Message not found' }; status = mail ? 200 : 404; }
      }
      else if (api === '/admin/email/block') { record.payload = request.postDataJSON(); if (!state.fail.has(api)) state.blocked.push({ id: 'fixture-new-block', ...record.payload, created_at: stamp(0) }); body = { success: true }; }
      else if (api.startsWith('/admin/email/blocked/')) { if (!state.fail.has(api)) state.blocked = state.blocked.filter((entry) => !api.endsWith(entry.id)); body = { success: true }; }
      else if (api === '/admin/communications/link-library') body = { links: [{ key: 'fixture-quote', name: 'Request a quote', category: 'booking', url: 'https://www.wavespestcontrol.com/quote/' }] };
      else if (api === '/admin/customers') body = { customers: [{ id: 'fixture-customer', firstName: 'Avery', lastName: 'Sample', first_name: 'Avery', last_name: 'Sample', email: a.from_address, phone: '9415550111' }] };
      else if (api === '/admin/communications/send-prep') { record.payload = request.postDataJSON(); body = { success: true, message: 'Synthetic guide delivered by email.' }; }
      else if (api === '/admin/email-templates') body = { templates: [template] };
      else if (api === '/admin/email-templates/preference-groups') body = { groups: [{ key: 'service', name: 'Service' }] };
      else if (api === '/admin/email-templates/sample_template') body = { template, versions: [], fixtures: [] };
      else if (api === '/admin/email-templates/issues') body = { issues: state.empty ? [] : [
        { id: 'issue-1', created_at: stamp(12), template_key: template.template_key, event_type: 'render_failed', workflow: 'Service notice', reason: 'Missing scheduled date' },
      ] };
      else if (api === '/admin/email-templates/suppressions') body = { suppressions: state.empty ? [] : [
        { id: 'entry-1', email: a.from_address, group_key: 'service', group_name: 'Service', suppression_type: 'manual', status: 'active', suppressed_at: stamp(15), customer: { id: 'fixture-customer', first_name: 'Jo', last_name: 'Li', phone: '+19415550100' } },
      ], stats: [] };
      else if (api === '/admin/communications/log') body = { messages: !state.empty && url.searchParams.get('needsResponse') === 'true' ? [
        { id: 'message-1', twilioSid: 'SM111', from: '+19415550111', to: '+19415550100', customerName: 'Avery Sample', body: a.snippet, responseNeedsResponse: true, createdAt: stamp(6) },
      ] : [], page: 1, hasMore: false };
      else if (api === '/admin/leads/followup-queue') body = { hotClicks: state.empty ? [] : [
        { bucket: 'hot_click', leadId: 'lead-1', name: 'Dana Click', serviceLabel: 'Pest control', city: 'Sarasota', clickedAt: stamp(2), sortAt: stamp(2) },
      ], staleDrafts: [], quietCallers: [] };
      else if (api === '/ai/admin/calls') body = { calls: state.empty ? [] : [
        { id: 'call-1', direction: 'inbound', answered_by: 'missed', duration_seconds: 0, first_name: 'Gail', last_name: 'Caller', from_phone: '+19415550100', created_at: stamp(20) },
      ] };
      else if (api === '/admin/communications/blocked-numbers') body = { blocked: [] };
      else if (api === '/admin/communications/agent-draft') body = { draft: null };
      // The Communications page reads the Portal and Voicemail tab counts.
      else if (api === '/admin/portal-inbox') body = { enabled: true, items: [], olderItems: [], total: 0, older: { chats: 0, requests: 0 } };
      else if (api === '/admin/portal-inbox/summary') body = { enabled: true, count: 0 };
      else if (api === '/admin/voicemail/summary') body = { count: 0 };
      else if (api === '/admin/staff-chat/threads') body = { enabled: false, threads: [] };
      // The live call panel polls for calls with live text (GATE_LIVE_CALL_TRANSCRIPTION, off here).
      else if (api === '/admin/call-recordings/live') body = { enabled: false, calls: [] };
      // The SMS composer's mic asks whether server dictation is on (GATE_SERVER_DICTATION, off here).
      else if (api === '/tech/dictation/availability') body = { available: false };
      else if (api === '/tech/line') body = { line: null };
      else if (api === '/tech/line/missed-calls') body = { calls: [] };
      else { report.unmatched.push(record); body = { error: 'Unmatched synthetic request' }; status = 500; }
      if (state.fail.has(api)) { status = 503; body = { error: 'Synthetic service unavailable' }; }
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    });
    return { page, state };
  }
  async function scenario(name, run) { stage = name; console.log(`Checking: ${name}`); await run(); report.scenarios.push({ name, passed: true }); }
  async function attach(page, files) {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach', exact: true }).click();
    await (await chooser).setFiles(files);
  }
  async function shot(page, name) {
    await waitForFonts(page);
    const file = `${name}.png`;
    await page.screenshot({ path: path.join(output, file), fullPage: true, animations: "disabled" });
    if (!baseline) assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'Page must fit the viewport');
    report.screenshots.push(file);
  }
  const row = (page, mail = a) => page.getByRole('button', { name: /^Open email:/ }).filter({ hasText: mail.subject });
  async function inbox(page, route = '/admin/communications#tab=email') {
    await page.goto(`${server.baseUrl}${route}`);
    await row(page).waitFor();
  }
  async function openMail(page, mail = a) {
    await row(page, mail).click();
    await page.getByRole('heading', { name: mail.subject, exact: true }).waitFor();
    await page.getByText(mail.body_text, { exact: true }).waitFor();
  }
  // A phone opens the reply as its own screen; wider screens keep it under the email.
  const phone = (page) => page.viewportSize().width < 768;
  // Leaving the page sends a held email at once, as at the end of the undo wait.
  const skipUndo = (page) => page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  async function openReply(page) {
    if (phone(page)) await page.getByRole('button', { name: /^(Reply|Resume reply)$/ }).click();
    const box = page.getByRole('textbox', { name: 'Reply', exact: true });
    await box.waitFor();
    return box;
  }
  async function closeReply(page) {
    if (phone(page)) await page.getByRole('button', { name: 'Close reply', exact: true }).click();
  }
  async function geometry(page, label) {
    const measurements = await page.locator('[data-ui-density="comfortable"] button, [data-ui-density="comfortable"] input:not([type="radio"]):not([type="checkbox"]), [data-ui-density="comfortable"] textarea, [data-ui-density="comfortable"] select').evaluateAll((nodes) => nodes.filter((node) => node.getClientRects().length).map((node) => ({ tag: node.tagName, name: node.getAttribute('aria-label') || node.textContent.trim() || node.id, height: node.getBoundingClientRect().height, fontSize: parseFloat(getComputedStyle(node).fontSize) })));
    assert.ok(measurements.length);
    for (const item of measurements) {
      assert.ok(item.height >= 43.5, `${label}: ${item.name} must be at least 44px`);
      assert.ok(item.fontSize >= (item.tag === 'BUTTON' ? 14 : 16), `${label}: ${item.name} text must be readable`);
    }
    report.geometry.push({ label, measurements });
  }
  async function checkTarget(locator, label) {
    await locator.waitFor();
    await locator.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }));
    const size = await locator.evaluate((node) => {
      const { height, width } = node.getBoundingClientRect();
      return { name: node.textContent.trim(), height, width, fontSize: parseFloat(getComputedStyle(node).fontSize) };
    });
    report.geometry.push({ label, measurements: [size] });
    return size;
  }

  async function checkMessages(width, theme) {
    const { page, state } = await openPage(width, { coarse: width === 390, theme });
    const label = `${width}-${theme}`;
    const view = (name) => page.getByRole('navigation', { name: 'Template views' }).getByRole('button', { name, exact: true });
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    const error = page.getByText('Synthetic service unavailable', { exact: true });
    await page.goto(`${server.baseUrl}/admin/communications#tab=email_templates`);
    await view('Issues').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.adminTheme || 'light'), theme);
    state.fail.add('/admin/email-templates/issues');
    await view('Issues').click();
    await error.waitFor();
    await shot(page, `issues-error-${label}`);
    state.fail.clear();
    await retry.click();
    const issue = page.getByRole('button', { name: template.template_key, exact: true });
    const targets = [await checkTarget(issue, `issues-${label}`)];
    assert.equal(await error.count(), 0);
    await shot(page, `issues-${label}`);
    await issue.press('Enter');
    // The template opens beside the list on a wide screen, and in its place on a narrow one.
    await page.getByRole('button', { name: 'Reload', exact: true }).waitFor();
    assert.equal(await page.locator('#email-template-row-sample_template').isVisible(), width >= 1280);
    assert.equal(await page.getByRole('button', { name: 'Back', exact: true }).isVisible(), width < 1280);

    await view('Suppressions').click();
    const customer = page.getByRole('link', { name: 'Jo Li', exact: true });
    targets.push(await checkTarget(customer, `suppressions-${label}`));
    assert.equal(await customer.getAttribute('href'), '/admin/customers?customerId=fixture-customer');
    const phone = page.getByRole('link', { name: '+19415550100', exact: true });
    targets.push(await checkTarget(phone, `phone-${label}`));
    assert.equal(await phone.getAttribute('href'), 'tel:+19415550100');
    await shot(page, `suppressions-${label}`);
    // The form shares the tablet viewport with the admin sidebar.
    const fields = [page.getByPlaceholder('customer@example.com'), page.getByRole('combobox').filter({ hasText: 'Global suppression' })];
    for (const field of fields) {
      const fit = await field.evaluate((node) => {
        const style = getComputedStyle(node);
        const context = document.createElement('canvas').getContext('2d');
        context.font = style.font;
        const text = node.placeholder || node.selectedOptions[0].text;
        const space = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return { text, space, required: context.measureText(text).width };
      });
      report.geometry.push({ label: `form-${label}`, measurements: [fit] });
      assert.ok(fit.space + 1 >= fit.required, `${label}: ${JSON.stringify(fit)}`);
    }

    state.empty = true;
    await view('Issues').click();
    await page.getByText('No recent template issues.').waitFor();
    await shot(page, `issues-empty-${label}`);
    await view('Suppressions').click();
    await page.getByText('No suppressions match the current filters.').waitFor();
    await shot(page, `suppressions-empty-${label}`);

    await channel(page, 'Needs you').click();
    await page.getByText('Nothing is waiting.', { exact: true }).waitFor();
    await shot(page, `needs-you-empty-${label}`);
    state.empty = false;
    state.fail.add('/admin/leads/followup-queue');
    await page.reload();
    const leadsFailed = page.getByText('Could not load leads.', { exact: true });
    await leadsFailed.waitFor();
    const actions = (name) => page.getByRole('group', { name: `Actions for ${name}`, exact: true });
    for (const name of ['Avery Sample', 'Gail Caller']) await actions(name).waitFor();
    await shot(page, `needs-you-error-${label}`);
    state.fail.clear();
    await retry.click();
    for (const name of ['Avery Sample', 'Dana Click', 'Gail Caller']) {
      targets.push(await checkTarget(actions(name).getByRole('button', { name: 'Done', exact: true }), `needs-you-${label}`));
    }
    assert.equal(await leadsFailed.count(), 0);
    await shot(page, `needs-you-${label}`);
    assert.deepEqual(targets.filter(({ height, width, fontSize }) => height < 43.5 || width < 43.5 || fontSize < 14), [], label);
    await page.close();
  }

  try {
    server = await previewServer(root);
    browser = await launchBrowser();
    if (!baseline) {
      for (const width of [820, 390, 1440]) {
        for (const theme of ['light', 'dark']) {
          await scenario(`Email templates and Needs you at ${width} in ${theme}`, () => checkMessages(width, theme));
        }
      }
    }
    for (const width of [1440, 390]) {
      await scenario(`Email inbox, conversation and compose at ${width}`, async () => {
        const { page } = await openPage(width);
        await page.goto(`${server.baseUrl}/admin/communications#tab=email`);
        await page.getByText(a.subject, { exact: false }).first().waitFor();
        if (!baseline) {
          const activity = page.locator('details').filter({ hasText: 'Email activity' });
          assert.equal(await activity.evaluate((node) => Boolean(node.compareDocumentPosition(document.querySelector('[aria-label="Email inbox"]')) & Node.DOCUMENT_POSITION_PRECEDING)), true);
          assert.equal(await activity.getAttribute('open'), null);
          await activity.locator('summary').click();
          assert.equal(await activity.getAttribute('open'), '');
          assert.equal(await activity.getByText('Unread', { exact: true }).isVisible(), true);
          await page.locator('dl dd').first().waitFor();
          assert.equal(await page.locator('dl').evaluate((node) => [...node.children].every((card) =>
            Math.abs(card.querySelector('dt').getBoundingClientRect().left - card.querySelector('dd').getBoundingClientRect().left) < 1)),
          true, 'Summary values must align with their labels');
          await activity.locator('summary').click();
          assert.equal(await activity.getAttribute('open'), null);
          await page.evaluate(() => window.scrollTo(0, 0));
        }
        await shot(page, `inbox-${width}`);
        await page.getByText(a.subject, { exact: false }).first().click();
        await page.getByText(a.body_text, { exact: true }).waitFor();
        await shot(page, `conversation-${width}`);
        if (!baseline) {
          await openReply(page);
          await shot(page, `reply-${width}`);
          await closeReply(page);
        }
        await page.getByRole('button', { name: /New email/i, exact: true }).click();
        await page.getByRole('dialog', { name: 'New email', exact: true }).waitFor();
        await shot(page, `compose-${width}`);
        await page.close();
      });
    }
    if (!baseline) await scenario('Retry a retained conversation after a channel refresh failure', async () => {
      const { page, state } = await openPage(390);
      await page.goto(`${server.baseUrl}/admin/communications#tab=email`);
      await page.getByRole('button', { name: /^Open email:/ }).filter({ hasText: a.subject }).click();
      await (await openReply(page)).fill('Retain this reactivation draft'); await closeReply(page);
      await channel(page, 'Texts').click();
      state.fail.add(`/admin/email/message/${a.id}`);
      await channel(page, 'Email').click();
      await page.getByText('The linked email is unavailable.', { exact: true }).waitFor();
      state.fail.delete(`/admin/email/message/${a.id}`);
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await page.getByText(a.body_text, { exact: true }).waitFor();
      assert.equal(await (await openReply(page)).inputValue(), 'Retain this reactivation draft');
      await shot(page, 'reactivation-retry-390');
      await page.close();
    });
    if (!baseline) await scenario('Mobile inbox escape after a retained message refresh fails', async () => {
      const { page, state } = await openPage(390);
      await inbox(page); await openMail(page);
      await (await openReply(page)).fill('Keep this reply after returning'); await closeReply(page);
      await channel(page, 'Texts').click();
      state.fail.add(`/admin/email/message/${a.id}`);
      await channel(page, 'Email').click();
      await page.getByText('The linked email is unavailable.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await row(page).waitFor();
      await openMail(page, b);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await openMail(page);
      assert.equal(await (await openReply(page)).inputValue(), 'Keep this reply after returning');
      await shot(page, 'retained-message-error-return-390');
      await page.close();
    });
    if (!baseline) {
      await scenario('Older email dates stay Eastern in a UTC browser', async () => {
        const { page, state } = await openPage(1440, { timezone: 'UTC' });
        state.emails[0].received_at = '2020-07-02T02:30:00.000Z';
        await inbox(page);
        await row(page).getByText('Jul 1', { exact: true }).waitFor();
        await page.close();
      });
      await scenario('Desktop draft browsing, refresh, channels and browser history', async () => {
        const { page, state } = await openPage(1440);
        await inbox(page, `/admin/email?id=${a.id}&source=fixture#tab=email`);
        await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Retained first reply');
        await openMail(page, b);
        assert.equal(await page.getByRole('textbox', { name: 'Reply', exact: true }).inputValue(), '');
        await page.goBack();
        await page.getByRole('heading', { name: a.subject, exact: true }).waitFor();
        assert.equal(await page.getByRole('textbox', { name: 'Reply', exact: true }).inputValue(), 'Retained first reply');
        await page.goForward();
        await page.getByRole('heading', { name: b.subject, exact: true }).waitFor();
        await openMail(page, a);
        await channel(page, 'Texts').click();
        const reads = report.requests.filter((request) => request.path.startsWith('/admin/email/')).length;
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(report.requests.filter((request) => request.path.startsWith('/admin/email/')).length, reads);
        await channel(page, 'Email').click();
        await page.getByRole('textbox', { name: 'Reply', exact: true }).waitFor();
        assert.equal(await page.getByRole('textbox', { name: 'Reply', exact: true }).inputValue(), 'Retained first reply');
        await page.reload();
        await page.getByRole('textbox', { name: 'Reply', exact: true }).waitFor();
        assert.equal(await page.getByRole('textbox', { name: 'Reply', exact: true }).inputValue(), 'Retained first reply');
        assert.equal(new URL(page.url()).searchParams.get('source'), 'fixture');
        assert.equal(state.sends.length, 0);
        await shot(page, 'recovered-reply-1440');
        await page.close();
      });
      for (const width of [1440, 390]) {
        await scenario(`Reply failure, pending guard and confirmed send at ${width}`, async () => {
          const { page, state } = await openPage(width);
          await inbox(page); await openMail(page);
          const reply = await openReply(page);
          const send = page.getByRole('button', { name: 'Send', exact: true });
          await reply.fill('Fixture reply with a clear recipient');
          state.fail.add('/admin/email/send');
          await send.click(); await skipUndo(page);
          await page.getByText('Reply send was not confirmed. Your draft is still here.', { exact: true }).waitFor();
          assert.equal(await reply.inputValue(), 'Fixture reply with a clear recipient');
          await shot(page, `failed-reply-${width}`);
          assert.equal(await send.isDisabled(), true, 'Unknown outcome must block another send');
          await page.getByRole('button', { name: 'I checked Sent: it was not sent', exact: true }).click();
          state.fail.delete('/admin/email/send');
          state.sendHold = new Promise((resolve) => { state.releaseSend = resolve; });
          await send.click();
          if (width === 1440) await send.evaluate((button) => button.click());
          else assert.equal(await reply.count(), 0, 'The reply is out of the way while it is being sent');
          await skipUndo(page); await page.getByText('Sending…', { exact: true }).waitFor();
          if (width === 1440) { assert.equal(await send.isDisabled(), true); await send.evaluate((button) => button.click()); }
          assert.equal(state.sends.length, 2, 'A repeated pending click must not submit again');
          const { idempotencyKey: retryKey, ...sentPayload } = state.sends[1];
          assert.equal(typeof retryKey, 'string');
          assert.ok(retryKey.length > 0, 'Retry send must carry an idempotencyKey');
          assert.deepEqual(sentPayload, { to: a.from_address, subject: `Re: ${a.subject}`, body: 'Fixture reply with a clear recipient', threadId: a.gmail_thread_id, replyEmailId: a.id });
          state.releaseSend();
          await page.getByText('Reply sent.', { exact: true }).waitFor();
          if (width === 390) assert.equal(await reply.count(), 0, 'A sent reply closes its screen');
          else assert.equal(await reply.inputValue(), '');
          await shot(page, `sent-reply-${width}`);
          await page.close();
        });
        await scenario(`Undo stops a reply, and it goes out by itself when left alone at ${width}`, async () => {
          const { page, state } = await openPage(width);
          await inbox(page); await openMail(page);
          const reply = await openReply(page);
          await reply.fill('See you Thursday.');
          const send = page.getByRole('button', { name: 'Send', exact: true });
          const undo = page.getByRole('button', { name: 'Undo', exact: true });
          await send.click(); await undo.waitFor();
          await geometry(page, `Undo ${width}`);
          await shot(page, `undo-${width}`);
          await undo.click();
          await page.getByText('Not sent. Your draft is still here.', { exact: true }).waitFor();
          assert.equal(await reply.inputValue(), 'See you Thursday.');
          await shot(page, `undone-${width}`);
          await send.click(); await undo.waitFor();
          assert.equal(state.sends.length, 0);
          await page.getByText('Reply sent.', { exact: true }).waitFor({ timeout: 15000 });
          assert.deepEqual(state.sends.map((sent) => sent.body), ['See you Thursday.']);
          await page.close();
        });
        await scenario(`Reply all, Cc and Bcc reach everyone and survive a reload at ${width}`, async () => {
          const { page, state } = await openPage(width);
          const group = { ...a, to_address: 'office@waves.invalid, Sam <sam@example.invalid>', cc_address: 'jo@example.invalid' };
          state.emails = [group, ...state.emails.filter((mail) => mail.id !== a.id)]; state.history = [group];
          await inbox(page); await openMail(page);
          await page.getByText('Cc: jo@example.invalid', { exact: true }).waitFor();
          await openReply(page);
          await shot(page, `reply-before-all-${width}`);
          await page.getByRole('button', { name: 'Reply all', exact: true }).click();
          const cc = page.getByLabel('Cc', { exact: true }), bcc = page.getByLabel('Bcc', { exact: true });
          assert.equal(await cc.inputValue(), 'sam@example.invalid, jo@example.invalid');
          await bcc.fill('records@example.invalid');
          await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Thanks, everyone.');
          await geometry(page, `Reply all ${width}`);
          await shot(page, `reply-all-${width}`);
          await page.reload();
          await page.getByText('Cc: jo@example.invalid', { exact: true }).waitFor();
          await openReply(page);
          assert.equal(await bcc.inputValue(), 'records@example.invalid');
          await page.getByRole('button', { name: 'Send', exact: true }).click(); await skipUndo(page);
          await page.getByText('Reply sent.', { exact: true }).waitFor();
          const { to, cc: sentCc, bcc: sentBcc } = state.sends[0];
          assert.deepEqual([to, sentCc, sentBcc], [a.from_address, 'sam@example.invalid, jo@example.invalid', 'records@example.invalid']);
          await page.close();
        });
        await scenario(`Attached files go with a reply and survive a reload at ${width}`, async () => {
          const { page, state } = await openPage(width);
          await inbox(page); await openMail(page); await openReply(page);
          await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Here are both.');
          const send = page.getByRole('button', { name: 'Send', exact: true });
          let release; state.fileHold = new Promise((resolve) => { release = resolve; });
          await attach(page, [{ name: 'Service agreement for the Palmetto Street property 2026.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') }, { name: 'patio.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') }]);
          await page.getByText('Attaching…', { exact: true }).first().waitFor();
          assert.equal(await send.isDisabled(), true, 'Send waits for the upload');
          release();
          await page.getByText('(240 KB)', { exact: true }).nth(1).waitFor();
          // A real 12-megapixel photo, made smaller in the browser before it uploads.
          const photo = Buffer.from(await page.evaluate(() => {
            const canvas = Object.assign(document.createElement('canvas'), { width: 4032, height: 3024 });
            const ctx = canvas.getContext('2d');
            for (let i = 0; i < 60000; i += 1) { ctx.fillStyle = `hsl(${(i * 37) % 360} 60% ${30 + (i % 40)}%)`; ctx.fillRect((i * 7919) % 4032, (i * 6101) % 3024, 40, 24); }
            return canvas.toDataURL('image/jpeg', 0.97).split(',')[1];
          }), 'base64');
          await attach(page, [{ name: 'lanai.jpg', mimeType: 'image/jpeg', buffer: photo }]);
          const smaller = await page.getByText(/^\(.+, was .+ MB\)$/).textContent();
          console.log(`  lanai.jpg ${smaller}`);
          await geometry(page, `Attached files ${width}`);
          await shot(page, `files-${width}`);
          await page.reload(); await openReply(page);
          await page.getByText(smaller, { exact: true }).waitFor();
          for (const name of ['patio.jpg', 'lanai.jpg']) await page.getByRole('button', { name: `Remove ${name}`, exact: true }).click();
          await send.click(); await skipUndo(page);
          await page.getByText('Reply sent.', { exact: true }).waitFor();
          assert.deepEqual(state.sends[0].fileIds, ['file-Service agreement for the Palmetto Street property 2026.pdf']);
          await page.close();
        });
        await scenario(`A big video is made smaller at ${width}`, async () => {
          const { page, state } = await openPage(width);
          await inbox(page); await openMail(page); await openReply(page);
          let release; state.videoHold = new Promise((resolve) => { release = resolve; });
          await attach(page, [{ name: 'lanai walk.MOV', mimeType: 'video/quicktime', buffer: Buffer.alloc(20 * 1024 * 1024, 1) }]);
          await page.getByText('Making the video smaller…', { exact: true }).waitFor();
          await shot(page, `video-working-${width}`);
          release();
          await page.getByText('(6.0 MB, was 20.0 MB)', { exact: true }).waitFor();
          assert.equal(state.video.parts.length, 2);
          await geometry(page, `Video ${width}`);
          await page.close();
        });
        await scenario(`Forward carries the original and asks only for a recipient at ${width}`, async () => {
          const { page, state } = await openPage(width);
          await inbox(page); await openMail(page);
          await shot(page, `forward-button-${width}`);
          await page.getByRole('button', { name: 'Forward', exact: true }).click();
          const dialog = page.getByRole('dialog', { name: 'New email', exact: true });
          await dialog.getByText('Attached: Patio notes.pdf', { exact: true }).waitFor();
          assert.equal(await dialog.getByLabel('Subject', { exact: true }).inputValue(), `Fwd: ${a.subject}`);
          const send = dialog.getByRole('button', { name: 'Send', exact: true });
          assert.equal(await send.isDisabled(), true, 'A forward needs a recipient');
          await dialog.getByLabel(/^To\b/).fill('sam@example.invalid');
          await dialog.getByLabel('Subject', { exact: true }).click();
          await geometry(page, `Forward ${width}`);
          await dialog.getByText('Added under your message', { exact: true }).scrollIntoViewIfNeeded();
          await shot(page, `forward-${width}`);
          await send.click(); await dialog.waitFor({ state: 'hidden' });
          await page.getByRole('button', { name: 'Undo', exact: true }).click();
          await dialog.getByText('Attached: Patio notes.pdf', { exact: true }).waitFor();
          assert.equal(state.sends.length, 0);
          await send.click(); await skipUndo(page);
          await page.getByText('Email sent.', { exact: true }).first().waitFor();
          assert.equal(state.sends[0].forwardEmailId, a.id);
          await page.close();
        });
        await scenario(`Compose recovery, customer lookup, Quick Links and focus at ${width}`, async () => {
          const { page, state } = await openPage(width);
          await inbox(page);
          const opener = page.getByRole('button', { name: 'New email', exact: true });
          await opener.click();
          const dialog = page.getByRole('dialog', { name: 'New email', exact: true });
          await dialog.getByLabel(/^To\b/).fill('Avery');
          await dialog.getByRole('button', { name: /Avery Sample/ }).click();
          assert.equal(await dialog.getByLabel(/^To\b/).inputValue(), a.from_address);
          await dialog.getByLabel('Subject', { exact: true }).fill('Fixture subject');
          await dialog.getByLabel('Message', { exact: false }).fill('Fixture draft for recovery');
          const links = dialog.getByRole('button', { name: 'Quick Links', exact: true });
          await links.click();
          const picker = page.getByRole('dialog', { name: 'Quick Links', exact: true });
          await picker.getByRole('searchbox').fill('quote');
          await shot(page, `quick-links-${width}`);
          await geometry(page, `Quick Links ${width}`);
          await page.keyboard.press('Escape');
          assert.equal(await links.evaluate((element) => element === document.activeElement), true);
          await links.click();
          await picker.getByRole('button', { name: /^Request a quote/ }).click();
          assert.ok((await dialog.getByLabel('Message', { exact: false }).inputValue()).includes('https://www.wavespestcontrol.com/quote/'));
          await page.keyboard.press('Escape');
          assert.equal(await page.getByRole('button', { name: 'Resume draft', exact: true }).evaluate((element) => element === document.activeElement), true);
          await page.reload();
          await page.getByRole('button', { name: 'Resume draft', exact: true }).click();
          assert.equal(await dialog.getByLabel(/^To\b/).inputValue(), a.from_address);
          assert.equal(await dialog.getByLabel('Subject', { exact: true }).inputValue(), 'Fixture subject');
          await shot(page, `recovered-compose-${width}`);
          await geometry(page, `Compose ${width}`);
          if (width === 390) {
            // Desktop engines expose zero env insets. Inject representative
            // iPhone padding to verify the production panel's sizing rules.
            const safeArea = await dialog.evaluate((node) => {
              const original = [node.style.paddingTop, node.style.paddingBottom];
              node.style.paddingTop = '59px'; node.style.paddingBottom = '34px';
              const panel = node.getBoundingClientRect();
              const footer = node.lastElementChild.getBoundingClientRect();
              return { original, top: panel.top, bottom: panel.bottom, footerBottom: footer.bottom, viewport: innerHeight };
            });
            assert.ok(safeArea.top >= -1 && safeArea.bottom <= safeArea.viewport + 1 && safeArea.footerBottom <= safeArea.viewport - 33, 'Safe-area padding must keep the panel and footer inside the viewport');
            await shot(page, 'compose-simulated-safe-area-390');
            await dialog.evaluate((node, original) => { [node.style.paddingTop, node.style.paddingBottom] = original; }, safeArea.original);
            await page.setViewportSize({ width, height: 480 });
            await dialog.getByLabel('Message', { exact: false }).focus();
            await dialog.getByLabel('Message', { exact: false }).scrollIntoViewIfNeeded();
            const footer = await dialog.getByRole('button', { name: 'Send', exact: true }).boundingBox();
            assert.ok(footer.y >= 0 && footer.y + footer.height <= 480);
            await shot(page, 'compose-contracted-viewport-390');
          }
          await dialog.getByRole('button', { name: 'Discard', exact: true }).click();
          await page.getByRole('button', { name: 'New email', exact: true }).waitFor();
          assert.equal(state.sends.length, 0);
          await page.close();
        });
      }
      for (const origin of ['rows', 'direct link']) {
        await scenario(`Back to inbox preserves browser history from ${origin}`, async () => {
          const { page, state } = await openPage(1440);
          const previous = `${server.baseUrl}/synthetic-history-entry`;
          await page.route(previous, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Synthetic previous page</title>' }));
          await page.goto(previous);
          if (origin === 'direct link') { state.emails = []; state.history = [a]; }
          await page.goto(`${server.baseUrl}/admin/communications?tag=return${origin === 'direct link' ? `&id=${a.id}` : ''}#tab=email`);
          if (origin === 'rows') {
            await row(page).click(); await page.getByRole('heading', { name: a.subject, exact: true }).waitFor();
            await row(page, b).click(); await page.getByRole('heading', { name: b.subject, exact: true }).waitFor();
            await page.reload(); await page.getByRole('heading', { name: b.subject, exact: true }).waitFor();
            await page.goBack(); await page.getByRole('heading', { name: a.subject, exact: true }).waitFor();
            await page.goForward(); await page.getByRole('heading', { name: b.subject, exact: true }).waitFor();
          } else {
            await page.getByRole('heading', { name: a.subject, exact: true }).waitFor();
            await page.getByText('0 matching messages', { exact: true }).waitFor();
          }
          await page.setViewportSize({ width: 390, height: 844 });
          await page.getByRole('button', { name: 'Back', exact: true }).click();
          await page.waitForURL((url) => url.pathname === '/admin/communications' && !url.searchParams.has('id'));
          assert.equal(new URL(page.url()).searchParams.get('tag'), 'return');
          await page.goBack();
          assert.equal(page.url(), previous);
          await page.close();
        });
      }

      await scenario('Keyboard inbox selection, mobile return and authenticated attachment download', async () => {
        const { page } = await openPage(390);
        await inbox(page);
        await row(page).focus(); await page.keyboard.press('Enter');
        await page.getByRole('heading', { name: a.subject, exact: true }).waitFor();
        assert.equal(await page.getByRole('heading', { name: a.subject, exact: true }).evaluate((node) => document.activeElement === node), true);
        const downloading = page.waitForEvent('download');
        await page.getByRole('button', { name: /Patio notes.pdf/ }).click();
        const download = await downloading;
        assert.equal(download.suggestedFilename(), 'Patio notes.pdf');
        assert.equal(await download.failure(), null);
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        await page.waitForFunction((subject) => document.activeElement?.textContent?.includes(subject), a.subject);
        assert.equal(new URL(page.url()).searchParams.has('id'), false);
        await page.close();
      });
      await scenario('Loading, connection failure, inbox retry and partial counts', async () => {
        const { page, state } = await openPage(390);
        state.statusHold = new Promise((resolve) => { state.releaseStatus = resolve; });
        await page.goto(`${server.baseUrl}/admin/communications#tab=email`);
        await page.getByText('Loading email…', { exact: true }).waitFor();
        await shot(page, 'loading-390');
        state.fail.add('/admin/email/oauth/status'); state.releaseStatus();
        await page.getByText('Email connection status is unavailable.', { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: /Connect Gmail/ }).count(), 0);
        await shot(page, 'connection-error-390');
        state.fail.delete('/admin/email/oauth/status'); state.fail.add('/admin/email/inbox');
        state.fail.add('/admin/email/stats'); state.fail.add('/admin/email/daily-digest');
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await page.getByText('The email inbox is unavailable.', { exact: true }).waitFor();
        await page.getByText('Email counts are unavailable.', { exact: true }).waitFor();
        await shot(page, 'partial-data-390');
        state.fail.delete('/admin/email/inbox'); state.emails = [];
        await page.getByRole('region', { name: 'Email inbox', exact: true }).getByRole('button', { name: 'Retry', exact: true }).click();
        await page.getByText('No emails found', { exact: true }).waitFor();
        await shot(page, 'empty-inbox-390');
        await page.close();
      });
      await scenario('Blocked sender failures retain the entered address and confirmed writes update the list', async () => {
        const { page, state } = await openPage(390);
        await inbox(page);
        await page.getByRole('navigation', { name: 'Email section', exact: true }).getByRole('button', { name: 'Blocked', exact: true }).click();
        await page.getByText('unwanted.example.invalid', { exact: true }).waitFor();
        assert.equal(await page.getByRole('region', { name: 'Blocked senders', exact: true }).locator('ul').evaluate((node) => {
          const card = node.parentElement.getBoundingClientRect(), row = node.firstElementChild.getBoundingClientRect();
          return Math.abs(card.left - row.left) <= 1 && Math.abs(card.right - row.right) <= 1;
        }), true, 'Blocked rows must fill their card without native list indentation');
        await page.getByLabel('Domain or email to block', { exact: true }).fill('newsletter.example.invalid');
        state.fail.add('/admin/email/block');
        await page.getByRole('button', { name: 'Block', exact: true }).click();
        await page.getByText('Could not block the sender. Try again.', { exact: true }).waitFor();
        assert.equal(await page.getByLabel('Domain or email to block', { exact: true }).inputValue(), 'newsletter.example.invalid');
        await shot(page, 'blocked-send-failure-390');
        state.fail.delete('/admin/email/block');
        await page.getByRole('button', { name: 'Block', exact: true }).click();
        await page.getByText('newsletter.example.invalid', { exact: true }).waitFor();
        const entry = page.getByRole('listitem').filter({ hasText: 'newsletter.example.invalid' });
        await entry.getByRole('button', { name: 'Unblock', exact: true }).click();
        await page.getByText('Sender unblocked.', { exact: true }).waitFor();
        assert.equal(await entry.count(), 0);
        await shot(page, 'blocked-senders-390');
        await page.close();
      });
      await scenario('Filters, pagination and sandboxed HTML keep their existing contracts', async () => {
        const { page, state } = await openPage(1440);
        state.total = 101;
        state.emails[0].body_html = '<p>Fixture HTML email content</p><script>parent.fixtureUnsafe = true</script>';
        await inbox(page);
        await page.getByRole('button', { name: 'Next', exact: true }).click();
        await page.getByText('Page 2 of 3', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Unread (7)', exact: true }).click();
        await page.getByText('Page 1 of 3', { exact: true }).waitFor();
        await page.getByLabel('Search emails', { exact: true }).fill('question');
        await page.waitForResponse((response) => response.url().includes('/email/inbox?') && response.url().includes('search=question'));
        const archivedResponse = page.waitForResponse((response) => response.url().includes('/email/inbox?') && response.url().includes('is_archived=true'));
        await page.getByRole('button', { name: 'Archived', exact: true }).click();
        await archivedResponse;
        await row(page).click();
        await page.frameLocator('iframe[title="Email body"]').getByText('Fixture HTML email content', { exact: true }).waitFor();
        assert.equal(await page.locator('iframe[title="Email body"]').getAttribute('sandbox'), 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
        assert.equal(await page.evaluate(() => window.fixtureUnsafe), undefined);
        await shot(page, 'html-email-1440');
        await page.close();
      });
      for (const width of [390, 1440]) await scenario(`An opened email fits the page at ${width}, and nothing in it can run`, async () => {
        const { page, state } = await openPage(width);
        const picture = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420"><rect width="640" height="420" fill="orange"/></svg>')}`;
        const attack = "top.postMessage('fixture-ran','*')";
        state.emails[0].body_html = `<script>${attack}</script><table width="640" style="width:640px"><tr><td style="width:320px"><img src="${picture}" width="320" onload="${attack}"></td><td style="width:320px">Up to 35% off</td></tr></table>`
          + `<img src="broken:" onerror="${attack}">${'<p>Select garage cabinets, shelving and accessories.</p>'.repeat(40)}<a href="javascript:${attack}" target="_self">Trick link</a><p>End of email</p>`;
        await page.addInitScript(() => { if (window === top) addEventListener('message', (event) => { if (event.data === 'fixture-ran') window.fixtureRan = true; }); });
        await inbox(page);
        await row(page).click();
        const body = page.frameLocator('iframe[title="Email body"]');
        await body.getByText('End of email', { exact: true }).waitFor();
        await body.getByText('Trick link', { exact: true }).click();
        await page.waitForTimeout(500);
        const frame = await body.locator('html').evaluate((node) => ({ tall: node.scrollHeight - innerHeight, wide: node.scrollWidth - innerWidth, height: innerHeight }));
        assert.ok(frame.height > 1000 && frame.tall <= 1 && frame.wide <= 1, `The email must not scroll inside the page: ${JSON.stringify(frame)}`);
        assert.equal(await page.evaluate(() => window.fixtureRan), undefined);
        await shot(page, `opened-email-${width}`);
        await page.close();
      });
      await scenario('Long conversations fold older mail and keep it open across a send', async () => {
        const { page, state } = await openPage(1440);
        state.history = Array.from({ length: 18 }, (_, index) => ({ ...a, id: `history-${index}`, has_attachments: false, attachments: [], body_text: `Fixture history message ${index + 1}.\n\nA longer update about the appointment and access notes.`, received_at: stamp(36 - index) }));
        await inbox(page); await row(page).click();
        const history = page.getByRole('region', { name: 'Email history', exact: true });
        await history.getByText(state.history.at(-1).body_text, { exact: true }).waitFor();
        assert.equal(await history.getByRole('article').count(), 1);
        await shot(page, 'long-history-1440');
        await history.getByRole('button', { name: '17 earlier messages', exact: true }).click();
        assert.equal(await history.getByRole('article').count(), 18);
        const top = await page.evaluate(() => scrollY);
        const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
        await reply.fill('Fixture refresh while reading older mail');
        await page.getByRole('button', { name: 'Send', exact: true }).click(); await skipUndo(page);
        await page.getByText('Reply sent.', { exact: true }).waitFor();
        assert.ok(await history.getByRole('article').count() >= 18, 'Opened older mail stays open after a send');
        assert.ok(await page.evaluate(() => scrollY) >= top);
        await page.close();
      });
      for (const theme of ['light', 'dark']) {
        for (const width of [390, 1440]) {
          await scenario(`Email screens at ${width} in ${theme}`, async () => {
            const { page, state } = await openPage(width, { theme });
            state.history = [{ ...a, id: 'earlier-1', body_text: 'An earlier note.' }, a];
            state.emails.find((mail) => mail.id === a.id).draft_ready = true;
            await inbox(page);
            await page.getByText('Draft ready', { exact: true }).waitFor();
            await shot(page, `theme-inbox-${width}-${theme}`);
            await openMail(page);
            await page.getByText(/^Draft ready\. Tap AI draft/).waitFor();
            await shot(page, `theme-email-${width}-${theme}`);
            const reply = await openReply(page);
            await page.getByText(/^Draft ready\. Tap AI draft/).scrollIntoViewIfNeeded();
            await shot(page, `theme-draft-ready-${width}-${theme}`);
            await reply.fill('Hi Avery, no need to move the furniture.');
            await page.getByTitle('Signature preview').first().waitFor();
            await geometry(page, `reply ${width} ${theme}`);
            await attach(page, [{ name: 'patio.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') }]);
            await page.getByText('(240 KB)', { exact: true }).waitFor();
            await attach(page, [{ name: 'walkthrough.zip', mimeType: 'video/quicktime', buffer: Buffer.alloc(19 * 1024 * 1024) }]);
            await page.getByText(/^Not attached: walkthrough\.zip/).waitFor();
            await shot(page, `theme-reply-${width}-${theme}`);
            await page.getByRole('button', { name: 'AI draft', exact: true }).click();
            await page.getByText(/records: \$39, Jan 2\./).waitFor();
            await page.getByText('Only in the Gmail draft, not in this reply: Access notes.pdf').waitFor();
            await geometry(page, `AI draft ${width} ${theme}`);
            await shot(page, `theme-ai-draft-${width}-${theme}`);
            await page.getByRole('button', { name: 'Undo AI draft', exact: true }).click();
            assert.equal(await page.getByRole('textbox', { name: 'Reply', exact: true }).inputValue(), 'Hi Avery, no need to move the furniture.');
            await page.close();
          });
        }
      }
      for (const role of ['csr', 'technician']) {
        await scenario(`${role} cannot open office tabs or request their records`, async () => {
          for (const tab of ['email', 'email_templates', 'queue', 'need']) {
            const { page } = await openPage(390, { role });
            await page.goto(`${server.baseUrl}/admin/communications?id=${a.id}#tab=${tab}`);
            await channel(page, 'Texts').waitFor();
            for (const name of ['Email', 'Templates', 'Needs you']) assert.equal(await channel(page, name).count(), 0);
            await page.close();
          }
          const requests = report.requests.filter((r) => r.stage === stage);
          assert.deepEqual(requests.filter((r) => r.path.startsWith('/admin/email') || r.path === '/admin/leads/followup-queue'
            || r.path === '/ai/admin/calls' || r.path === '/admin/portal-inbox' || new URLSearchParams(r.search).has('needsResponse')), []);
        });
      }
      safari = await require('playwright').webkit.launch();
      for (const [width, engine, coarse, label] of [[700, browser, true, '700 coarse'], [820, browser, true, '820 coarse'], [1024, browser, false, '1024 fine'], [1440, browser, false, '1440 fine'], [720, browser, false, '200 percent layout equivalent'], [390, safari, true, 'WebKit 390']]) {
        await scenario(`Responsive controls and draft return: ${label}`, async () => {
          const { page } = await openPage(width, { engine, coarse });
          await inbox(page); await geometry(page, label);
          await shot(page, `inbox-${label.replaceAll(' ', '-')}`);
          await openMail(page);
          await (await openReply(page)).fill('Fixture responsive reply');
          await geometry(page, `${label} reply`);
          if (width < 1280) {
            await closeReply(page);
            assert.equal(await row(page).isVisible(), false);
            await page.getByRole('button', { name: 'Back', exact: true }).click();
            await row(page).waitFor(); await openMail(page);
            assert.equal(await (await openReply(page)).inputValue(), 'Fixture responsive reply');
          }
          await shot(page, `reply-${label.replaceAll(' ', '-')}`);
          await page.close();
        });
      }
    }
    assert.deepEqual(report.unmatched, []);
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
  } finally {
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    for (const state of states) { state.releaseSend?.(); state.releaseDraft?.(); state.releaseThread?.(); state.releaseInbox?.(); state.releaseStatus?.(); }
    await server?.close();
    await Promise.allSettled([browser, safari].filter(Boolean).map(async (engine) => {
      for (const context of engine.contexts()) await context.setOffline(true).catch(() => {});
      await Promise.race([engine.close(), new Promise((resolve) => { const timer = setTimeout(resolve, 10000); timer.unref(); })]);
    }));
  }
  console.log(JSON.stringify({ passed: report.passed, scenarios: report.scenarios.length, output }));
}
main().catch((error) => { console.error(error); process.exit(1); });
