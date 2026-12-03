/**
 * Seed Hillsborough County FL sales tax rate (7.5% = 6% state + 1.5% surtax).
 * Source: Florida DOR Form DR-15DSS (surtax extended through 2032+).
 */
const COUNTY = 'Hillsborough';
const EFFECTIVE_DATE = '2026-01-01';
const SEED_NOTE = 'FL state 6% + Hillsborough County 1.5% surtax (DR-15DSS)';

exports.up = async function (knex) {
  const existing = await knex('tax_rates')
    .where({ county: COUNTY, effective_date: EFFECTIVE_DATE })
    .first();
  if (existing) return;

  await knex('tax_rates').insert({
    county: COUNTY,
    state: 'FL',
    state_rate: 0.06,
    county_surtax: 0.015,
    combined_rate: 0.075,
    effective_date: EFFECTIVE_DATE,
    service_zone: 'South Hillsborough (Parrish North)',
    notes: SEED_NOTE,
    active: true,
  });
};

exports.down = async function (knex) {
  await knex('tax_rates')
    .where({ county: COUNTY, effective_date: EFFECTIVE_DATE, notes: SEED_NOTE })
    .del();
};
