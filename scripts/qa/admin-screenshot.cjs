'use strict';
// Pictures of one admin screen inside the real admin app: phone and desktop, light and dark. Made-up data only.
// If the current admin look is not on the page, there is no picture. How to use it: .claude/skills/ui-verify/SKILL.md
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { previewServer, launchBrowser, waitForFonts } = require('./browser');
const { openAdminPage, adminLookProblems } = require('./admin-shell.cjs');

const root = path.resolve(__dirname, '../..');
const USAGE = 'npm run qa:admin-shot -- "/admin/bids?tab=builders" [--data answers.json] [--wait "text on the page"] [--click "button name"]... [--role technician] [--name bids] [--full]';
const SCREENS = [
  { name: 'phone', viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
];

function readOptions(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    data: { type: 'string' }, wait: { type: 'string' }, click: { type: 'string', multiple: true, default: [] },
    role: { type: 'string', default: 'admin' }, name: { type: 'string' }, full: { type: 'boolean', default: false },
  } });
  const [address] = positionals;
  if (positionals.length !== 1 || !/^\/admin(\/|$)/.test(address)) throw new Error(`Give one /admin address.\n${USAGE}`);
  if (!['admin', 'technician'].includes(values.role)) throw new Error('--role is admin or technician.');
  const name = values.name || address.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) throw new Error('--name takes letters, numbers and dashes.');
  return { ...values, address, name, answers: values.data ? JSON.parse(fs.readFileSync(values.data, 'utf8')) : {} };
}

async function takePicture(browser, baseUrl, options, screen, dark) {
  const errors = [];
  const missing = new Set();
  const { name: size, ...device } = screen;
  const page = await openAdminPage(browser, baseUrl, {
    ...device, dark, role: options.role, answers: options.answers,
    onPageError: (message) => errors.push(`the page crashed: ${message}`), onUnmatched: (api) => missing.add(api),
  });
  try {
    await page.goto(baseUrl + options.address);
    await page.locator('#admin-main').waitFor();
    if (options.wait) await page.getByText(options.wait).filter({ visible: true }).first().waitFor();
    await page.waitForLoadState('networkidle');
    for (const button of options.click) await page.getByRole('button', { name: button, exact: true }).filter({ visible: true }).first().click();
    if (options.click.length) await page.waitForLoadState('networkidle');
    await waitForFonts(page);
    const landed = new URL(page.url()).pathname;
    const asked = new URL(options.address, baseUrl).pathname;
    if (landed !== asked) errors.push(`${asked} sent the ${options.role} to ${landed}`);
    errors.push(...await adminLookProblems(page, { dark }));
    if (errors.length) throw new Error(`No picture: ${errors.join('; ')}.`);
    const file = path.join(options.output, `${size}-${dark ? 'dark' : 'light'}.png`);
    await page.screenshot({ path: file, animations: 'disabled', fullPage: options.full });
    return { file, missing };
  } finally { await page.close(); }
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  options.output = path.join(root, '.tmp/admin-shots', options.name);
  // An older picture must never pass for this one.
  fs.rmSync(options.output, { recursive: true, force: true });
  fs.mkdirSync(options.output, { recursive: true });
  let server;
  let browser;
  try {
    server = await previewServer(root);
    browser = await launchBrowser();
    const missing = new Set();
    for (const screen of SCREENS) {
      for (const dark of [false, true]) {
        const shot = await takePicture(browser, server.baseUrl, options, screen, dark);
        shot.missing.forEach((api) => missing.add(api));
        process.stdout.write(`${shot.file}\n`);
      }
    }
    if (missing.size) process.stdout.write(`These had no made-up answer, so they show as failed loads. Add them to --data: ${[...missing].join(', ')}\n`);
  } catch (error) {
    fs.rmSync(options.output, { recursive: true, force: true });
    throw error;
  } finally {
    await browser?.close();
    await server?.close();
  }
}

if (require.main === module) main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });

module.exports = { readOptions };
