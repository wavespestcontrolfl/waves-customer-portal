'use strict';
/* global document, innerWidth, getComputedStyle */
// Exercise the shared header with real primitives and synthetic actions only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { previewServer, launchBrowser, evidence, waitForFonts } = require('./browser');
const root = path.resolve(__dirname, '../..');
const output = path.join(root, '.tmp/admin-header-actions');
const html = `<!doctype html><html class="admin-app"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/src/index.css"><link rel="stylesheet" href="/src/styles/brand-tokens.css"></head><body><main id="root" class="admin-shell-v2" style="padding:16px"></main><script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;
const React=(await import('/node_modules/.vite/deps/react.js')).default;
const {createRoot}=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
const {default:Header}=await import('/src/components/admin/AdminCommandHeader.jsx');
const {UiSurface}=await import('/src/components/ui/UiSurface.jsx');
const {CalendarPlus,Plus,Users}=await import('/node_modules/.vite/deps/lucide-react.js');
const rows=[
 ['Schedule','Add Appointment','legacy','framed'],
 ['Customers','Add Customer','comfortable','workspace'],
 ['Pipeline','New lead','comfortable','workspace','Create estimate'],
 ['Contracts','New template','comfortable','workspace'],
 ['Inventory','Add Product','comfortable','workspace'],
 ['Equipment','Add Equipment','comfortable','workspace'],
 ['Invoices','Create invoice','comfortable','workspace'],
 ['Newsletter','New Campaign','comfortable','workspace'],
 ['Payers','New payer','comfortable','workspace','AR aging'],
 ['Services','Add Service','comfortable','workspace'],
 ['Assessments','Add Assessment','comfortable','workspace'],
 ['Long workspace heading for mobile','Create a longer example record','comfortable','workspace','Supporting action'],
];
const short = ['Open', 'Closed'].map(label => ({key:label,label}));
const long = ['Appointments','Protocols','Work orders','Inventory','Coverage','Assessments','Documents','Templates'].map(label => ({key:label,label}));
function SliderCase({items}) {
  const [active,setActive]=React.useState(items.at(-1).key);
  const [sub,setSub]=React.useState(items.at(-1).key);
  return React.createElement(UiSurface,{density:'comfortable','data-slider':items===long?'long':'short'},
    React.createElement(Header,{title:'Office',icon:Users,sticky:false,
      sections:items,activeKey:active,onSectionChange:setActive,
      secondarySections:items,secondaryActiveKey:sub,onSecondaryChange:setSub,
      actions:items===long?['Message customer','Send consultation link','Create new estimate'].map(label=>({label})):[]}));
}
function App(){const [message,setMessage]=React.useState('');return React.createElement(React.Fragment,null,
 rows.map(([title,label,density,variant,secondary],index)=>React.createElement(UiSurface,{key:title,density,'data-case':title},React.createElement(Header,{title,variant,icon:Users,sticky:false,actions:[...(secondary?[{label:secondary,variant:'ghost',onClick:()=>setMessage(secondary)}]:[]),{label,icon:index===0?CalendarPlus:Plus,onClick:()=>setMessage(label)}],sections:[{key:'all',label:'All'},{key:'history',label:'History'}],activeKey:'all'}))),React.createElement('output',{'aria-label':'Action result'},message),
 React.createElement(SliderCase,{items:short}),React.createElement(SliderCase,{items:long}));}
createRoot(document.getElementById('root')).render(React.createElement(App));
</script></body></html>`;
// Run after the base primitive checks. Production also loads the admin styles.
async function checkWaves(page, width, report) {
  // Measure the end state, even when the theme changes mid-transition.
  await page.addStyleTag({ content: '* { transition: none !important; }' });
  for (const file of ['admin-dark', 'admin-waves']) {
    await page.addStyleTag({ url: `/src/styles/${file}.css` });
  }
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.adminTheme = value; }, theme);
    await page.mouse.move(0, 0);
    const colors = await page.locator('[data-slider="long"] .ui-command-action').evaluateAll(buttons =>
      buttons.map(button => [getComputedStyle(button).backgroundColor, getComputedStyle(button).color]));
    assert.deepEqual(colors, Array(3).fill(['rgb(255, 215, 0)', 'rgb(4, 57, 94)']));
    const short = page.locator('[data-slider="short"]');
    const rows = await short.locator('nav').evaluateAll(navs => navs.map(nav => {
      const active = getComputedStyle(nav.querySelector('[aria-current="page"]'));
      const bounds = nav.getBoundingClientRect();
      const start = nav.firstElementChild.getBoundingClientRect().left - bounds.left;
      const end = bounds.right - nav.lastElementChild.getBoundingClientRect().right;
      return { start, end, font: active.fontSize, shadow: active.boxShadow, fill: active.backgroundColor };
    }));
    const [main, sub] = rows;
    assert.equal(main.font, width < 768 ? '16px' : '14px');
    assert.equal(sub.font, '14px');
    assert.match(sub.shadow, / -2px /);
    assert.equal(sub.fill, 'rgba(0, 0, 0, 0)');
    assert.ok(sub.start > 8 && Math.abs(sub.start - sub.end) < 2, JSON.stringify(sub));
    if (width < 768) {
      assert.match(main.shadow, / -3px /);
      assert.equal(main.fill, 'rgba(0, 0, 0, 0)');
      assert.ok(main.start <= 2 && main.end <= 2, JSON.stringify(main));
      await checkPhoneRows(page);
    }
    await checkActionRows(page, width);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: path.join(output, `waves-${width}-${theme}.png`), fullPage: true });
    report.scenarios.push({ width, theme, main, sub });
  }
}

async function checkActionRows(page, width) {
  for (const title of ['Payers', 'Long workspace heading for mobile']) {
    const visible = await page.locator(`[data-case="${title}"] .ui-command-actions`).evaluate(row => {
      const [a, b] = [...row.children].map(button => button.getBoundingClientRect());
      return Math.abs(a.top - b.top) < 2 && (a.right <= b.left || b.right <= a.left)
        && row.scrollWidth <= row.clientWidth + 1;
    });
    assert.ok(visible, `${width}: ${title} actions must fit side by side`);
  }
  const host = page.locator('[data-slider="long"]');
  for (const maxWidth of width < 768 ? [''] : ['', '360px']) {
    await host.evaluate((el, limit) => { el.style.maxWidth = limit; }, maxWidth);
    const row = host.locator('.ui-command-actions');
    const metrics = await row.evaluate(el => {
      const buttons = [...el.children];
      return {
        intact: buttons.length === 3 && buttons.every(b => b.offsetHeight >= 44 && b.offsetTop === buttons[0].offsetTop &&
          getComputedStyle(b).whiteSpace === 'nowrap' && b.scrollWidth <= b.clientWidth + 1),
        overflow: el.scrollWidth > el.clientWidth + 1,
        scroll: getComputedStyle(el).overflowX,
      };
    });
    assert.ok(metrics.intact, `${width}: buttons and labels stay on one line`);
    assert.equal(metrics.overflow, width < 768 || !!maxWidth, `${width}: only tight rows overflow`);
    if (!metrics.overflow) continue;
    assert.equal(metrics.scroll, 'auto');
    const buttons = row.locator('button');
    await buttons.first().focus();
    for (const [key, index] of [['Tab', 1], ['Tab', 2], ['Shift+Tab', 1], ['Shift+Tab', 0]]) {
      await page.keyboard.press(key);
      assert.ok(await buttons.nth(index).evaluate(el => {
        const box = el.getBoundingClientRect();
        const group = el.parentElement.getBoundingClientRect();
        return document.activeElement === el && box.left >= group.left - 1 && box.right <= group.right + 1;
      }), `${width}: ${key} reveals action ${index + 1}`);
    }
  }
  await host.evaluate(el => { el.style.maxWidth = ''; });
}

async function checkPhoneRows(page) {
  for (const title of ['Contracts', 'Payers', 'Long workspace heading for mobile']) {
    const group = page.locator(`[data-case="${title}"] .ui-command-actions`);
    const { widths, available } = await group.evaluate(el => ({
      widths: [...el.children].map(button => button.getBoundingClientRect().width),
      available: el.closest('.ui-workspace-command').getBoundingClientRect().width,
    }));
    assert.equal(widths.length, title === 'Contracts' ? 1 : 2);
    const expected = widths.length === 1 ? available : (available - 8) / 2;
    assert.ok(widths.every(w => Math.abs(w - expected) < 0.5), `${title}: expected ${expected}px, got ${widths}`);
  }
  const long = page.locator('[data-slider="long"]');
  const strips = long.locator('.ui-command-actions, nav');
  assert.equal(await strips.count(), 3);
  for (const row of await strips.all()) {
    const scrollable = await row.evaluate(el => getComputedStyle(el).overflowX === 'auto'
      && el.scrollWidth > el.clientWidth
      && [...el.children].every(item => item.offsetTop === el.firstElementChild.offsetTop));
    assert.ok(scrollable, 'long labels must slide within their own row');
  }
  const navs = await long.locator('nav').all();
  for (const [index, row] of navs.entries()) {
    const other = navs[1 - index];
    const initial = await other.evaluate(el => el.scrollLeft);
    for (const end of ['first', 'last']) {
      const button = row.locator('button')[end]();
      // Activate without Playwright auto-scrolling the target into view.
      await button.evaluate(el => el.click());
      await button.and(row.locator('[aria-current="page"]')).waitFor({ state: 'attached', timeout: 3000 });
      assert.equal(await other.evaluate(el => el.scrollLeft), initial);
      assert.ok(await button.evaluate(el => {
        const box = el.getBoundingClientRect();
        const nav = el.parentElement.getBoundingClientRect();
        return box.left >= nav.left - 1 && box.right <= nav.right + 1;
      }), `selected ${end} section must be visible`);
    }
  }
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), passed: false, scenarios: [], errors: [] };
  const server = await previewServer(root);
  let browser;
  try {
    browser = await launchBrowser();
    for (const width of [320, 390, 430, 768, 820, 1024, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(60000);
      page.on('pageerror', error => report.errors.push(error.message));
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== server.baseUrl || url.pathname.startsWith('/api/')) return route.abort();
        if (url.pathname === '/qa-header-actions') return route.fulfill({ contentType: 'text/html', body: html });
        return route.continue();
      });
      await page.goto(`${server.baseUrl}/qa-header-actions`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Add Appointment', exact: true }).waitFor();
      await waitForFonts(page);
      const metrics = await page.locator('[data-case]').evaluateAll(cases => cases.map(el => {
        const heading = el.querySelector('h1').getBoundingClientRect();
        const group = el.querySelector('.ui-command-heading').getBoundingClientRect();
        const groupStyle = getComputedStyle(el.querySelector('.ui-command-heading'));
        const buttons = [...el.querySelectorAll('.ui-command-action')];
        const primary = buttons[0].getBoundingClientRect();
        return { title: el.dataset.case, headingWidth: heading.width, headingHeight: heading.height, headingTop: heading.top, headingBottom: heading.bottom, headingRight: heading.right, groupRight: group.right - parseFloat(groupStyle.paddingRight),
          primaryLeft: primary.left, primaryRight: primary.right, primaryTop: primary.top, primaryBottom: primary.bottom,
          secondaryTop: buttons[1]?.getBoundingClientRect().top,
          isWorkspacePair: Boolean(el.querySelector('.ui-workspace-command')) && buttons.length === 2,
          styles: buttons.map(button => { const style = getComputedStyle(button); return { height: button.getBoundingClientRect().height, font: style.fontSize, transform: style.textTransform, radius: style.borderRadius }; }) };
      }));
      for (const row of metrics) {
        assert.ok(row.headingWidth > 24 && row.headingHeight > 0, `${width}: ${row.title} title stays visible and is not sized as an icon`);
        assert.ok(row.styles.every(style => style.height >= 44 && style.font === '14px' && style.transform === 'none' && style.radius === '4px'), JSON.stringify(row));
        if (row.isWorkspacePair) {
          assert.ok(Math.abs(row.secondaryTop - row.primaryTop) < 2, `${width}: ${row.title} pair stays side by side`);
          if (width < 768) continue;
        }
        assert.ok(Math.abs(row.groupRight - row.primaryRight) < 2, `${width}: ${row.title} primary must align right`);
        if (width < 1024) {
          assert.ok(Math.abs((row.primaryTop + row.primaryBottom) - (row.headingTop + row.headingBottom)) < 2, `${row.title} primary must align with the title center`);
          assert.ok(row.headingRight <= row.primaryLeft, `${row.title} title stays left`);
          if (row.secondaryTop && !row.isWorkspacePair) assert.ok(row.secondaryTop >= row.primaryBottom, `${row.title} secondary follows primary`);
        }
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${width}: no page overflow`);
      await page.getByRole('button', { name: 'Add Customer', exact: true }).click();
      assert.equal(await page.getByLabel('Action result').textContent(), 'Add Customer');
      await page.getByRole('button', { name: 'Create estimate', exact: true }).click();
      assert.equal(await page.getByLabel('Action result').textContent(), 'Create estimate');
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(output, `headers-${width}.png`), fullPage: true });
      await page.screenshot({ path: path.join(output, `viewport-${width}.png`) });
      report.scenarios.push({ width, headers: metrics.length });
      if ([390, 768, 820, 1440].includes(width)) await checkWaves(page, width, report);
      await page.close();
    }
    assert.deepEqual(report.errors, []);
    report.passed = true;
  } finally {
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    await browser?.close();
    await server.close();
  }
  console.log('Headers passed at seven widths. Waves sliders passed in light and dark at 390, 768, 820 and 1440px.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
