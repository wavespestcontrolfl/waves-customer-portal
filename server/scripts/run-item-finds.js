#!/usr/bin/env node
/**
 * Answers the waiting "Find the rest" requests (services/item-lookup-finds.js), then exits. Run on the office Mac:
 *
 *   railway run --service Postgres -- bash -c 'DATABASE_URL=$DATABASE_PUBLIC_URL node server/scripts/run-item-finds.js'
 *
 * It uses the Claude plan (never a paid key) and reads public store pages. It writes item_lookups and nothing else. Stores that
 * need a sign-in or a paid lookup are left out.
 */
const db = require('../models/db');
const { runWaiting } = require('../services/item-lookup-finds');
const { findOnWeb } = require('../services/item-web-finder');
const { searchStores } = require('../services/price-scan/item-search');
const { selectAdapterKey } = require('../services/price-scan/adapters/registry');
const { scrapableVendors } = require('../services/price-scan/weekly-scan');

const PUBLIC_STORES = new Set(['domyown', 'solutions', 'keystone', 'shopify', 'diypest', 'forestry']);

async function main() {
  const vendors = (await scrapableVendors(db))
    .filter((vendor) => PUBLIC_STORES.has(selectAdapterKey({ name: vendor.name, url: vendor.website })))
    .map((vendor) => ({ vendor_id: vendor.id, name: vendor.name, website: vendor.website }));
  const { done, failed } = await runWaiting({ findOnWeb, searchStores, vendors });
  console.log(`item finds: ${done} answered, ${failed} failed`);
}

main().then(() => db.destroy()).catch(async (err) => {
  console.error(`item finds: ${err.message}`);
  await db.destroy();
  process.exitCode = 1;
});
