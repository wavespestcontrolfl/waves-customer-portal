'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser } = require('../browser');
const { adminLookProblems } = require('../admin-shell.cjs');
const { readOptions } = require('../admin-screenshot.cjs');

const LOOK = '<style>.admin-shell-v2{--waves-navy:#1b2c5b;font-family:Roboto,sans-serif}</style>';
const problems = async (page, html, options) => { await page.setContent(html); return adminLookProblems(page, options); };

test('a page without the admin frame, colors, font or theme is refused, and the real look passes', async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    // The homemade test page that sent the owner an old-looking picture: the screen, but no frame.
    assert.match((await problems(page, '<div id="root">Bids</div>')).join(), /frame is missing/);
    const unstyled = (await problems(page, '<html><div class="admin-shell-v2">Bids</div></html>')).join();
    for (const reason of [/not marked as admin/, /colors did not load/, /not Roboto/]) assert.match(unstyled, reason);
    const real = `<html class="admin-app">${LOOK}<div class="admin-shell-v2">Bids</div></html>`;
    assert.deepEqual(await problems(page, real), []);
    assert.match((await problems(page, real, { dark: true })).join(), /theme is not dark/);
  } finally { await browser.close(); }
});

test('the tool takes one admin address and never writes outside its folder', () => {
  assert.equal(readOptions(['/admin/bids?tab=builders']).name, 'admin-bids-tab-builders');
  assert.throws(() => readOptions(['/pay/abc']), /one \/admin address/);
  assert.throws(() => readOptions([]), /one \/admin address/);
  assert.throws(() => readOptions(['/admin/bids', '--name', '../x']), /letters, numbers and dashes/);
  assert.throws(() => readOptions(['/admin/bids', '--role', 'owner']), /admin or technician/);
});
