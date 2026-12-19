'use strict';
/* global document, getComputedStyle, innerWidth */
// Exercise the shipped components and their competing CSS rules with no backend.
const assert = require('node:assert/strict');
const path = require('node:path');
const { launchBrowser, launchWebKit, previewPage, previewServer } = require('./browser');
const root = path.resolve(__dirname, '../..');
const html = `<!doctype html><html class="admin-app"><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/src/index.css">
<link rel="stylesheet" href="/src/styles/brand-tokens.css">
<link rel="stylesheet" href="/src/styles/admin-dark.css">
<link rel="stylesheet" href="/src/styles/admin-waves.css">
<link rel="stylesheet" href="/src/components/schedule/phoneSchedule.css">
<link rel="stylesheet" href="/src/pages/admin/staffInbox.css">
<link rel="stylesheet" href="/src/components/tech/tech-field.css">
<style>* { box-sizing: border-box } body { margin: 0; padding: 16px; background: var(--surface-page); color: var(--text-primary) }</style>
</head><body>
<main class="admin-shell-v2" id="root"></main>
<aside hidden><div role="dialog"><input class="ui-control text-16 md:text-13"><code>123</code>
<div data-ui-density="legacy"><span class="text-ui-caption">Note</span></div>
<span class="text-11 uppercase tracking-label">Status</span><span style="font-size: 12px">Details</span>
<span class="text-14 md:text-12">Office</span><span class="u-label">Date</span></div>
<div class="tech-field"><button class="tf-button text-12">Review</button></div></aside>
<script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
const {createElement:h, Fragment} = (await import('/node_modules/.vite/deps/react.js')).default;
const {createRoot} = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
const {default:Header} = await import('/src/components/admin/AdminCommandHeader.jsx');
const {default:List} = await import('/src/components/schedule/MobileDispatchList.jsx');
const {Button} = await import('/src/components/ui/Button.jsx');
const {CalendarDays, Plus} = await import('/node_modules/.vite/deps/lucide-react.js');
const date = '2030-07-15';
const visit = {id:'sample', customerName:'Avery Sample', address:'1 Example Lane', serviceType:'Pest Control',
  technicianId:'tech', technicianName:'Alex', scheduledDate:date, status:'confirmed', windowStart:'08:00', windowEnd:'09:00'};
createRoot(document.getElementById('root')).render(h(Fragment, null,
  h(Header, {title:'Schedule', icon:CalendarDays, variant:'workspace', actions:[{label:'Add appointment',icon:Plus,onClick:()=>{}}]}),
  h(List,{mode:'day',compactDay:true,date,services:[visit],onOpenStopMenu:()=>{},onReschedule:()=>{}}),
  h('div',{id:'legacy', className:'mt-4 flex gap-2'}, h(Button,{variant:'secondary'},'Go back'), h(Button,{variant:'secondary',size:'sm'},'View details')),
  h('div',{className:'staff-inbox-sms mt-4'},
    h(Button,{className:'staff-inbox-new-text','aria-expanded':false},'New text'))
));
</script></body></html>`;

async function palette(control, background) {
  const colors = await control.evaluate(async el => {
    const style = getComputedStyle(el);
    // Flush style changes before waiting for any color transitions.
    el.getBoundingClientRect();
    await Promise.all(el.getAnimations().map(animation => animation.finished));
    return [style.backgroundColor, style.color, getComputedStyle(el.querySelector('span') || el).color];
  });
  assert.deepEqual(colors, [background, 'rgb(4, 57, 94)', 'rgb(4, 57, 94)'], String(control));
}

async function checkPage(page, baseUrl, width) {
  page.setDefaultTimeout(120000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(baseUrl + '/qa-type', route => route.fulfill({ contentType:'text/html', body:html }));
  await page.goto(baseUrl + '/qa-type', {waitUntil:'domcontentloaded'});
  const map = page.locator('.phone-stop-actions a');
  const action = page.locator('.ui-command-action.ui-btn-primary');
  await map.waitFor({timeout:90000}).catch(error => { throw new Error(errors.join('\n') || error.message); });
  assert.ok(await page.evaluate(async () => (await document.fonts.load('14px Roboto')).length > 0));
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.adminTheme = value; }, theme);
    for (const control of [map, action, page.locator('.staff-inbox-new-text')]) {
      await page.mouse.move(0, 0);
      await palette(control, 'rgb(255, 215, 0)');
      await control.hover();
      await palette(control, 'rgb(242, 203, 0)');
      await page.mouse.down();
      await palette(control, 'rgb(229, 191, 0)');
      await page.mouse.move(0, 0);
      await page.mouse.up();
    }
    await action.evaluate(el => { el.disabled = true; });
    await action.hover({force:true});
    await palette(action, 'rgb(255, 215, 0)');
    await action.evaluate(el => { el.disabled = false; });
    await map.hover();
    await palette(map, 'rgb(242, 203, 0)');
    await page.screenshot({path:path.join(root, '.tmp', `admin-type-${width}-${theme}.png`),
      clip:{x:0, y:0, width, height:Math.ceil(await page.locator('#legacy').evaluate(el => el.getBoundingClientRect().bottom)) + 16}});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const families = await page.locator('h1, span, a, button, input, code').evaluateAll(nodes =>
      [...new Set(nodes.map(el => getComputedStyle(el).fontFamily.split(',')[0]))]);
    assert.deepEqual(families, ['Roboto']);
    const sizes = await page.locator('aside input, aside span, aside button').evaluateAll(nodes =>
      nodes.map(el => getComputedStyle(el).fontSize));
    assert.deepEqual(sizes, ['16px', '14px', '14px', '14px', '14px', '14px', '14px']);
    const legacy = await page.locator('#legacy .ui-control').evaluateAll(nodes => nodes.map(el => {
      const style = getComputedStyle(el);
      return [style.fontSize, style.textTransform];
    }));
    assert.deepEqual(legacy, [['14px','none'], ['14px','none']]);
  }
  // A non-admin page must retain the shared legacy styles.
  await page.evaluate(() => {
    document.documentElement.classList.remove('admin-app');
    document.querySelector('main').classList.remove('admin-shell-v2');
  });
  const other = await page.locator('#legacy button').first().evaluate(el => {
    const style = getComputedStyle(el);
    return [style.fontSize, style.textTransform];
  });
  assert.deepEqual(other, ['12px', 'uppercase']);
  assert.deepEqual(errors, []);
}

async function run() {
  const server = await previewServer(root);
  let browser;
  try {
    // Let Vite finish the cold Tailwind scan before starting the browser timeout.
    const css = await fetch(server.baseUrl + '/src/index.css', { headers: { Accept: 'text/css' } });
    assert.equal(css.status, 200);
    await css.text();
    browser = await (process.argv.includes('--webkit') ? launchWebKit() : launchBrowser());
    for (const width of [1440, 390]) {
      const page = await previewPage(browser, server.baseUrl, {width, height:844});
      await checkPage(page, server.baseUrl, width);
      await page.close();
    }
    console.log('Admin typography and gold button states passed in both themes at 1440px and 390px.');
  } finally {
    await browser?.close();
    await server.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
