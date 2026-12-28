'use strict';
const { genericFirst } = require('./generic-first.cjs');

// The truck cards' words, for the screen (client/src/pages/admin/TruckCardsSection.jsx) and the PDF (server/services/pdf/truck-cards-pdf.js).
// A sheet is { key, title, subtitle, blocks }. A block is { months }, { columns, rows } or { heading, tone, items }. A cell of a row, and an item,
// is a list of lines: { lead, text, strong, note, tone, badge }, where `lead` is a bold start and `badge` the tone of a stock word.

const SHEETS = [
  { key: 'all', label: 'All sheets' },
  { key: 'lawn', label: 'Lawn v13' },
  { key: 'spreader', label: 'Spreader' },
  { key: 'programs', label: 'Pest / Mosquito / Termite' },
  { key: 'tree_shrub', label: 'Tree & Shrub' },
  { key: 'inventory', label: 'Active Inventory' },
  { key: 'warnings', label: 'Quarantine & Warnings' },
];

const joined = (parts) => parts.filter(Boolean).join(' · ');
const strong = (text) => ({ text, strong: true });
const note = (text, tone = 'muted') => text && { text, note: true, tone };
const epa = (row) => note(row.epa && `EPA ${row.epa}`);
// The row's EPA number is the brand's, so it says so once the generic stands first.
function productLines(row) {
  const { name, tag, swapped } = genericFirst(row.product, row.generic);
  return [strong(name), note(tag.replace(/^ \((.*)\)$/, '$1')), swapped ? note(row.epa && `${row.product} EPA ${row.epa}`) : epa(row)];
}
const cell = (...lines) => lines.filter((line) => line && (line.text || line.lead));
const stock = ({ status, label }) => ({ text: label, badge: { low: 'warn', out: 'alert' }[status] || 'neutral' });

function lawnSheet({ lawnCalendar = [] }) {
  return { title: 'Lawn Program v13 — Monthly Calendar', subtitle: 'Follow the product label.', blocks: [{
    months: lawnCalendar.map(({ visit, month, kind, primary, secondaryLines }) => ({
      key: visit, month, kind, primary,
      spots: secondaryLines.length > 0 && `Spots: ${secondaryLines.slice(0, 3).map((line) => line.split(' — ')[0]).join(', ')}`,
    })),
  }] };
}

// `label` names an amount on a phone, where a row stacks. `size` is a column's share of the PDF's width.
const SPREADER_COLUMNS = [
  { title: 'Product', size: 25 }, { title: 'Rate', label: 'Rate', size: 11 }, { title: 'Bag lb', label: 'Bag', size: 8 },
  { title: 'LESCO Setting', label: 'LESCO setting', wide: true, size: 22 }, { title: 'Source / Calibration Note', size: 23 }, { title: 'Stock', label: 'Stock', size: 11 },
];

function spreaderSheet({ granulars = [], spreaderMeta = {} }) {
  return { title: `Granular Spreader Settings (${spreaderMeta.spreader || 'LESCO Rotary'})`, subtitle: spreaderMeta.firstUseRule, blocks: [{
    columns: SPREADER_COLUMNS,
    rows: granulars.map((g) => ({ key: g.id, cells: [
      cell(strong(g.name), epa(g), note(g.warning, 'warn')),
      cell({ text: g.rateText }),
      cell({ text: g.bagWeightLb ? `${g.bagWeightLb} lb` : '—' }),
      cell(strong(g.settingSummary), g.calibrated && note('Field tested', 'good')),
      cell(note(g.sourceNote)),
      cell(stock(g.stock)),
    ] })),
  }] };
}

const PROGRAM_COLUMNS = [
  { title: 'Program', size: 11 }, { title: 'Product', size: 22 }, { title: '1 gal', label: '1 gal', size: 14 },
  { title: '4 gal FlowZone', label: '4 gal', size: 13 }, { title: '100 gal', label: '100 gal', size: 14 }, { title: 'Use & Limits', size: 26 },
];

function programSheet({ programMixes: { pest = [], mosquito = [], termite = [] } = {} }) {
  return { title: 'Pest, Mosquito & Termite Mix Reference', subtitle: 'Follow label caps and re-entry times.', blocks: [{
    columns: PROGRAM_COLUMNS,
    rows: [...pest, ...mosquito, ...termite].map((r, i) => ({ key: `${r.program}-${r.product}-${i}`, cells: [
      cell({ text: r.program }),
      cell(...productLines(r)),
      cell(strong(r.perGal)),
      cell({ text: r.gal4 }),
      cell({ text: r.gal100 }),
      cell(note(joined([r.where, r.sprayVolume, r.limit]))),
    ] })),
  }] };
}

const PALM_AMOUNT = '8-0-12 / 0-0-16 lb per palm';
const TREE_COLUMNS = [{ title: 'Product', size: 20 }, { title: 'Kind', size: 12 }, { title: 'Rate', size: 34 }, { title: 'Targets & Limits', size: 34 }];

const treeRates = ({ mixRates = [], rates = [] }) => [
  ...mixRates.flatMap((m) => [{ lead: 'Waves operational:', text: joined([m.dose, m.note]), note: true }, note(m.limit, 'warn')]),
  ...rates.map(([rate, target]) => ({ lead: `${rate}:`, text: target, note: true, tone: 'muted' })),
];

function treeSheet({ treeShrub: { palmChart = [], products = [] } = {} }) {
  return { title: 'Tree & Shrub Field Guide & Palm Canopy Chart', subtitle: 'Arborjet trunk injections keep mL per label.', blocks: [
    { columns: [{ title: 'Canopy width', size: 20 }, ...palmChart.map(({ widthFt }) => ({ title: `${widthFt} ft`, label: `${widthFt} ft wide`, size: 8 }))],
      rows: [{ key: 'palms', cells: [cell(strong(PALM_AMOUNT)), ...palmChart.map(({ lbPerPalm }) => cell(strong(String(lbPerPalm))))] }] },
    { columns: TREE_COLUMNS,
      rows: products.map((p) => ({ key: p.name, cells: [
        cell(strong(p.name), note(p.source)),
        cell({ text: p.kind }),
        cell(strong(p.summary), ...treeRates(p)),
        cell(note(joined([p.targets, p.apply, p.limits]))),
      ] })) },
  ] };
}

const BASIS = {
  per_1000: 'per 1,000 sq ft', per_gallon: 'per gal', pct_tank_volume: '% of tank volume', per_100_bed: 'per 100 sq ft bed',
  per_dbh_in: 'per in DBH', per_shrub_ft: 'per ft height', direct: 'direct',
};

function basisText({ basis, carrierGalPer1000 }) {
  const text = BASIS[basis] || '';
  const carrier = Number(carrierGalPer1000);
  if (basis !== 'per_1000' || !(carrier > 0)) return text;
  return `${text} · ${carrier} gal/1k (100 gal covers ${Math.round(100000 / carrier).toLocaleString('en-US')} sq ft)`;
}

const INVENTORY_COLUMNS = [
  { title: 'Product', size: 22 }, { title: 'Use Site(s)', size: 26 }, { title: '1 gal', label: '1 gal', size: 12 }, { title: '4 gal', label: '4 gal', size: 10 },
  { title: '100 gal', label: '100 gal', size: 11 }, { title: 'Mix Order', label: 'Mix order', two: true, size: 10 }, { title: 'Stock', label: 'Stock', size: 9 },
];

// One row a use. A product with no use of its own on file is one row at its default rate.
function inventoryRows(r) {
  const uses = r.sites.length ? r.sites : [{ siteLabel: r.primarySiteLabel }];
  return uses.map((use, i) => {
    const tank = use.tank || r.tank || {};
    return { key: `${r.id}-${i}`, cells: [
      cell(strong(r.name), epa(r), note(r.warning, 'warn')),
      cell({ text: use.siteLabel, strong: true, note: true }, note(joined([use.rateLabel, basisText(use)])), note(use.note)),
      cell(strong(tank.gal1 || '—')),
      cell({ text: tank.gal4 || '—' }),
      cell({ text: tank.gal100 || '—' }),
      cell(note(r.mixingOrder ? r.mixingOrder.replace(/_/g, ' ') : '—')),
      cell(stock(r.stock)),
    ] };
  });
}

const mixRule = (rule) => ({ key: rule.id, tags: [
  { text: rule.verdict.toUpperCase(), tone: rule.verdict === 'never' ? 'alert' : 'warn' },
  ...(rule.jarTestRequired ? [{ text: 'JAR TEST FIRST', tone: 'warn' }] : []),
], lead: `${rule.productA} + ${rule.productB}`, text: `— ${rule.reason}` });

function inventorySheet({ inventoryMixes = [], mixSafetyRules = [] }) {
  return { title: 'Active Inventory Spray & Tank-Mix Reference', subtitle: 'Check multi-site products by target site.', blocks: [
    { columns: INVENTORY_COLUMNS, rows: inventoryMixes.flatMap(inventoryRows) },
    { heading: 'Tank-Mix Safety Rules (Never / Caution)', items: mixSafetyRules.map(mixRule) },
  ] };
}

const heldItem = (row) => ({ key: row.id || row.name, lead: row.name, text: `${row.epa ? `(EPA ${row.epa})` : ''}: ${row.reason}`.replace(/^:/, '—') });

function warningSheet({ warnings: { permanentQuarantines = [], officeOnly = [], siteAndBurnWarnings = [] } = {} }) {
  return { title: 'Quarantined, Office-Only & Burn-Risk Warnings', subtitle: 'Never load quarantined or office-only non-residential products onto residential route trucks.', blocks: [
    { heading: 'Permanent Quarantines & Office-Only (Hidden from Techs)', tone: 'alert', items: [...permanentQuarantines, ...officeOnly].map(heldItem) },
    { heading: siteAndBurnWarnings.length > 0 && `Burn-Risk & Site-Restriction Warnings (${siteAndBurnWarnings.length})`, tone: 'warn',
      columns: [{ title: 'Product', size: 30 }, { title: 'Stock', size: 14 }, { title: 'Warning', size: 56 }],
      rows: siteAndBurnWarnings.map((w) => ({ key: w.id, cells: [cell(strong(w.name), epa(w)), cell(stock(w.stock)), cell({ text: w.warning, note: true })] })) },
  ] };
}

const BUILD = { lawn: lawnSheet, spreader: spreaderSheet, programs: programSheet, tree_shrub: treeSheet, inventory: inventorySheet, warnings: warningSheet };
const onTruck = ({ stock: { status } }) => status === 'ok' || status === 'low';

/** The sheets of `data` (truck-cards-data.js), one or `all`. `inStockOnly` leaves out the products with none on hand. */
function truckCardSheets(data, { sheet = 'all', inStockOnly = false } = {}) {
  const shown = inStockOnly ? { ...data, granulars: (data.granulars || []).filter(onTruck), inventoryMixes: (data.inventoryMixes || []).filter(onTruck) } : data;
  return Object.entries(BUILD).filter(([key]) => sheet === 'all' || sheet === key).map(([key, build]) => {
    const { blocks, ...words } = build(shown);
    return { key, ...words, blocks: blocks.filter((block) => (block.items || block.rows || block.months).length > 0) };
  });
}

module.exports = { SHEETS, truckCardSheets };
