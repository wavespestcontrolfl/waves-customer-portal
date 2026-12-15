/**
 * Migration — seed Walmart Business vendor (code 26; .claude/vendor-codes.md)
 *
 * Seeds the Walmart Business vendor row for the weekly Price Match scan lane.
 * - `website` is `https://www.walmart.com` so weekly-scan `isOnHost()` accepts
 *   both `www.walmart.com` and `business.walmart.com` curated `/ip/<id>` URLs
 *   while rejecting lookalikes (`walmart.com.mx`, `walmart.ca`, `notwalmart.com`).
 * - `price_scraping_enabled` starts `false`: keeps production scans untouched
 *   until Railway egress is verified and curated `/ip/<id>` URLs are attached
 *   (and serves as a zero-restart kill switch).
 * - `vendor_email_domains` is intentionally omitted here and deferred to the
 *   Delivered-receipt parser PR once the first real Walmart Business Delivered
 *   email sender/template is inspected.
 *
 * down(): DOCUMENTED NO-OP (preserves any admin-edited vendor row or
 * referencing vendor_pricing rows).
 */
const WALMART_BUSINESS = {
  name: 'Walmart Business',
  code: 26,
  type: 'online',
  website: 'https://www.walmart.com',
  price_scraping_enabled: false,
  scraping_priority: 'high',
  active: true,
  notes: 'Walmart Business account (curated /ip/<id> price-match scan; seeded inactive until Railway egress is verified).',
};

const isWalmartRow = (row) => {
  const name = String((row && row.name) || '').trim().toLowerCase();
  const website = String((row && row.website) || '').trim().toLowerCase();
  if (name === 'walmart business' || name === 'walmart') return true;
  try {
    const host = new URL(website.includes('://') ? website : `https://${website}`).hostname.toLowerCase();
    return host === 'walmart.com' || host.endsWith('.walmart.com');
  } catch {
    return false;
  }
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('vendors'))) return;

  const hasCode = await knex.schema.hasColumn('vendors', 'code');
  const hasScrapingEnabled = await knex.schema.hasColumn('vendors', 'price_scraping_enabled');
  const hasScrapingPriority = await knex.schema.hasColumn('vendors', 'scraping_priority');
  const hasActive = await knex.schema.hasColumn('vendors', 'active');
  const hasNotes = await knex.schema.hasColumn('vendors', 'notes');

  let vendor = hasCode ? await knex('vendors').where({ code: WALMART_BUSINESS.code }).first() : null;
  if (vendor && !isWalmartRow(vendor)) {
    throw new Error(
      `vendors row "${vendor.name}" (${vendor.id}) already holds code ${WALMART_BUSINESS.code}, which Walmart Business owns — move it to a free code (.claude/vendor-codes.md) before applying`,
    );
  }

  if (!vendor) {
    vendor = await knex('vendors')
      .whereRaw("LOWER(name) IN ('walmart business', 'walmart')")
      .first();
  }

  if (!vendor) {
    const row = {
      name: WALMART_BUSINESS.name,
      type: WALMART_BUSINESS.type,
      website: WALMART_BUSINESS.website,
    };
    if (hasCode) row.code = WALMART_BUSINESS.code;
    if (hasScrapingEnabled) row.price_scraping_enabled = WALMART_BUSINESS.price_scraping_enabled;
    if (hasScrapingPriority) row.scraping_priority = WALMART_BUSINESS.scraping_priority;
    if (hasActive) row.active = WALMART_BUSINESS.active;
    if (hasNotes) row.notes = WALMART_BUSINESS.notes;
    await knex('vendors').insert(row);
    return;
  }

  if (hasCode) {
    if (vendor.code == null) {
      await knex('vendors').where({ id: vendor.id }).update({ code: WALMART_BUSINESS.code });
    } else if (Number(vendor.code) !== WALMART_BUSINESS.code) {
      throw new Error(
        `vendors row "${vendor.name}" has code ${vendor.code}; expected ${WALMART_BUSINESS.code} (.claude/vendor-codes.md)`,
      );
    }
  }
};

exports.down = async function down() {
  // Documented no-op: leaves the Walmart Business vendor row in place so admin
  // edits or referencing vendor_pricing rows are never silently dropped.
};
