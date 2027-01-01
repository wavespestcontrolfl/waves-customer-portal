'use strict';

// The service lines the Complete sheet's searches follow (owner 2026-12-31, product by product: "all good on the products"). Palm feeds,
// palm injections and plant products move to the service that uses them; palm feeds and injections leave the lawn. Each label was
// read for its new use. A row the office already changed is left alone. down() is a no-op: Inventory can edit these since.
const LAWN = ['lawn'];
const TREES = ['tree_shrub'];
const PALM = ['palm'];
const BOTH = ['lawn', 'tree_shrub'];

const MOVES = [
  ['LESCO 8-2-12 100% Poly Plus OPTI Kieserite 4% Mg 9.26% S 0.15% B 0.05% Cu 0.15% Fe 2% Mn 0.15% Zn Palm & Tropical Ornamental Granular Fertilizer', LAWN, TREES],
  ['LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)', LAWN, TREES],
  ['LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', LAWN, TREES],
  ['LESCO 8-0-10 50% PolyPlus OPTI45 Spar-TECH 1% Fe 1% Mg 1% Mn 0.1% B KMAG Palm & Tropical Ornamental Granular Fertilizer', LAWN, TREES],
  ['LESCO Nutra-TECH T&O Micronutrient Package', LAWN, BOTH],
  ['Quali-Pro Imidacloprid 2F T&O', LAWN, BOTH],
  ['LESCO 13-0-13 60% PolyPlus Landscape', LAWN, BOTH],
  ['Arborjet NUTRIROOT 1 gal', LAWN, BOTH],
  ['Arborjet Palm-Jet Palm Nutrition', LAWN, PALM],
  ['ArborJet Mn-Jet Fe Micros', LAWN, PALM],
  ['Arborjet PHOSPHO-Jet Systemic Fungicide', LAWN, PALM],
  ['Arborjet Propizol Injectable Fungicide', LAWN, PALM],
  ['Arborjet Arbor OTC Fungicide 1 oz', TREES, PALM],
  ['Arborjet Arbor OTC Fungicide 5 oz', TREES, PALM],
  ['Arborjet Ima-Jet 10', TREES, PALM],
  ['Arborjet Ima-Jet Systemic Insecticide', TREES, PALM],
  ['Arborjet Tree-Age G-4 Injectable Insecticide', TREES, PALM],
  ['ArborJet Tree-Age R10 Insecticide', TREES, PALM],
  ['Suspend Polyzone', ['pest'], ['pest', 'mosquito']],
  ['Advance Termite Inspection Cartridge (TIC)', [], ['termite']],
];

// A label rate with no use of its own on file is read only while a product has one line (server/services/product-use-rates.js).
// NutriRoot gains a second, so its rate is written down for the lawn it was for: a tree and shrub visit still gets none.
const NUTRIROOT = 'Arborjet NUTRIROOT 1 gal';
const nutriRootRate = (row) => {
  const [rateMin, rateMax = rateMin] = String(row.default_rate || '').split('-').map(Number);
  const known = row.label_verified_at && row.default_unit === 'fl_oz/gal' && rateMin > 0 && rateMax >= rateMin;
  if (!known || (row.use_site_rates || []).length) return {};
  return { use_site_rates: JSON.stringify([{ site: 'catalog_default', siteLabel: 'Verified label rate', serviceLines: LAWN, basis: 'per_gallon', rateMin, rateMax, defaultRate: rateMin, unit: 'fl oz', note: null }]) };
};

const sameLines = (row, lines) => JSON.stringify(row.service_lines || []) === JSON.stringify(lines);

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'service_lines'))) return;
  for (const [name, before, after] of MOVES) {
    const row = await knex('products_catalog').where({ name }).forUpdate().first();
    if (!row || !sameLines(row, before)) continue;
    await knex('products_catalog').where({ id: row.id })
      .update({ service_lines: JSON.stringify(after), ...(name === NUTRIROOT && nutriRootRate(row)), updated_at: knex.fn.now() });
  }
};

exports.down = async function down() {};
