'use strict';

/**
 * The stored price of a new home (mail_prospects), as the home's page, its text-to-book and the mailed record show it.
 * The engine digest stays in the table.
 */

// pg numeric comes back as text.
const num = (value) => (value == null ? null : Number(value));
const iso = (value) => (value == null ? null : new Date(value).toISOString());

function toPrice(row) {
  const annual = num(row.price_annual);
  return {
    status: row.price_status || 'untried',
    reason: row.price_reason || null,
    annual,
    // The plan is billed monthly: the card and the home's page show the monthly price.
    // From whole cents: a float division can sit just under a half cent (1250.10 / 12 * 100 = 10417.4999...).
    monthly: annual == null ? null : Math.round(Math.round(annual * 100) / 12) / 100,
    setupFee: num(row.price_setup_fee),
    homeSqft: num(row.home_sqft),
    sizeSource: row.home_sqft_source || null,
    stories: num(row.home_stories),
    lotSqft: num(row.lot_sqft),
    pricedAt: iso(row.priced_at),
    checkedAt: iso(row.price_checked_at),
  };
}

module.exports = { toPrice };
