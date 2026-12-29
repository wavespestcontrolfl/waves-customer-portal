'use strict';

// What goes down, by service and month (owner 2026-12-29): the Program tab of Schedule, to answer a customer's or a technician's "what are
// we putting down?". READ ONLY and the same for everyone: no home, no price. Every product, rate and limit is read from the same program
// lines as the step cards (lawn-card.js, tree-shrub-card.js, protocols.json), so it cannot differ from an SOP.
const { productThumb } = require('./product-thumbs');
const { monthProducts } = require('./lawn-card');
const { monthPlan } = require('./tree-shrub-card');
const { lawnProtocols } = require('./lawn-program');
const { northPortNpBanMonth } = require('./waveguard-plan-engine');
const { lawnV13Live } = require('../config/feature-gates');
const { FAMILY, PRODUCT_CLASS_ENTRIES } = require('../config/lawn-expectations');
const protocols = require('../config/protocols.json');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const GRASS_NAMES = { st_augustine: 'St. Augustine', bermuda: 'bermuda', zoysia: 'zoysia' };
const NO_RATE = 'Check label';

const linesOf = (text) => (text || '').split('\n').filter(Boolean);
// One rule to a line: the program writes several in one sentence. A choice ("; or 2 at ...") stays with its rule.
const rulesOf = (...texts) => texts.filter(Boolean).flatMap((text) => text.split(/;\s+(?!or\b|[^(]*\))|(?<=[\w)])\.\s+(?=[A-Z0-9])/))
  .map((rule) => rule.trim().replace(/\.$/, '')).filter(Boolean).map((rule) => rule[0].toUpperCase() + rule.slice(1));
const range = (low, high, unit) => `${high > low ? `${low} to ${high}` : low} ${unit}`;
const filled = (sections) => sections.filter(({ rows }) => rows.length);

// Lawn.
const familiesOf = (name) => {
  const [, family, { alsoFamilies = [] } = {}] = PRODUCT_CLASS_ENTRIES.find(([product]) => product === name) || [];
  return [family, ...alsoFamilies];
};
// A pre-emergent is never for every lawn: the program skips first-year sod and thin or recovering turf (owner 2026-12-29).
function wholeNote(name, month) {
  const families = familiesOf(name);
  const feeds = families.includes(FAMILY.GRANULAR_N);
  const kind = [feeds && 'Fertilizer', families.includes(FAMILY.PRE_EMERGENT) && 'Pre-emergent', /micronutrient/i.test(name) && 'Color'].filter(Boolean).join(' and ');
  return [kind.replace(' and Pre', ' and pre'), families.includes(FAMILY.PRE_EMERGENT) && 'Mature, dense lawns only',
    feeds && northPortNpBanMonth(MONTHS.indexOf(month) + 1) && 'Not in North Port'].filter(Boolean).join('. ') || null;
}
const lawnValue = (rate) => {
  if (rate?.percent) return `${rate.percent}% of the spray`;
  return rate?.low ? range(rate.low, rate.high, rate.unit) : NO_RATE;
};
const spotRow = (see, use) => ({ name: use.product, note: see, value: lawnValue(use.rate), when: use.when, how: use.how, stop: use.stop, tell: use.tell });

// One use on every grass, or the grasses it is for: the program is one for every lawn, and a few of its uses are not.
function spotRows(byGrass) {
  const uses = new Map();
  const all = byGrass.flatMap(([grass, { spots }]) => spots.flatMap(({ see, uses: mine }) => mine.map((use) => ({ grass, see, use }))));
  for (const { grass, see, use } of all) {
    const key = `${see}|${use.product}`;
    if (!uses.has(key)) uses.set(key, { see, use, grasses: [] });
    uses.get(key).grasses.push(GRASS_NAMES[grass]);
  }
  return [...uses.values()].map(({ see, use, grasses }) => spotRow(grasses.length < byGrass.length ? `${see}, ${grasses.join(' and ')}` : see, use));
}

function weedRows(weeds) {
  if (!weeds) return [];
  const row = ({ name, rate }, note, how) => ({ name, note, value: lawnValue(rate), how });
  return [...weeds.mix.map((each) => row(each, 'Weeds', weeds.how)),
    ...(weeds.blindside ? [row(weeds.blindside, 'Weeds, once Celsius is used up this year', ['By itself', 'Once a year'])] : [])];
}

function lawnMonth(month) {
  const byGrass = Object.entries(lawnProtocols()).filter(([grass]) => GRASS_NAMES[grass]).map(([grass, { visits }]) => {
    const { primary, secondary } = visits.find((visit) => visit.month === month);
    return [grass, monthProducts({ grass, month, primary: linesOf(primary), secondary: linesOf(secondary) })];
  });
  const [[, { whole, weeds }]] = byGrass;
  return { key: month, sections: filled([
    { title: 'Whole lawn, per 1,000 sq ft', rows: whole.map(({ name, rate }) => ({ name, note: wholeNote(name, month), value: lawnValue(rate) })) },
    { title: 'If found, per 1,000 sq ft', rows: [...weedRows(weeds), ...spotRows(byGrass)] },
  ]) };
}

// Trees and shrubs. A dose by the size of the plant has no one amount: its own words are inside.
const BY_AREA = /^([\d.]+)(?:, [\d.]+)* or ([\d.]+) lb per 1,000 sq ft/;
function treeRow({ name, picture, note, rates, how, stop, limits }) {
  const spray = rates.find(({ perGallon }) => perGallon)?.perGallon;
  const doses = rates.map(({ dose }) => dose).filter(Boolean);
  const [, low, high] = doses[0]?.match(BY_AREA) || [];
  const value = spray ? range(Number(spray.amount.toPrecision(2)), spray.amountMax && Number(spray.amountMax.toPrecision(2)), spray.unit) : low && range(low, high, 'lb');
  return { name, picture, note: low ? `${note}, per 1,000 sq ft` : note, value: value || 'By size', amount: rulesOf(...doses), how, stop, limits };
}
function treeMonth(step) {
  const { spread, finds } = monthPlan(step);
  return { key: step.month, sections: filled([
    { title: 'If due', rows: spread.map((row) => treeRow({ ...row, limits: rulesOf(...row.rates.map(({ limit }) => limit)) })) },
    { title: 'If found, per gallon', rows: finds.filter(({ rates }) => rates.some(({ perGallon }) => perGallon)).map(treeRow) },
    { title: 'If found, by size', rows: finds.filter(({ rates }) => !rates.some(({ perGallon }) => perGallon)).map(treeRow) },
  ]) };
}

// Pest and mosquito go by the kind of visit: their program steps have no month.
const PEST = [['Regular', 1], ['Ants', 3], ['Ticks', 4], ['Fire ants', 5]];
function mixRow({ product, where, dose, perGallon, limit, note }) {
  const amount = dose?.split(/, | \(|; /)[0];
  const [place, ...more] = where.split(/\. | \(|; /);
  return { name: product, note: place, value: perGallon ? range(perGallon.amount, perGallon.amountMax, perGallon.unit) : amount,
    how: rulesOf(more.join('. ').replace(/\)$/, ''), amount !== dose && dose), limits: rulesOf(limit, note) };
}
const stepOf = (program, number) => protocols[program].visits.find(({ visit }) => visit === number).mixRates;
const mixed = (rates, title = 'Per gallon') => ({ title, rows: rates.filter(({ perGallon }) => perGallon).map(mixRow) });
const unmixed = (rates) => ({ title: 'Nothing to mix', rows: rates.filter(({ perGallon }) => !perGallon).map(mixRow) });

// A plan's first visit is the barrier step, then bifenthrin and PolyZone take turns (mosquito-rotation.js).
function mosquitoVisits() {
  const first = stepOf('mosquito', 1);
  const event = stepOf('mosquito', 3);
  const water = stepOf('mosquito', 5) || [];
  const turns = [6, 7].flatMap((visit) => stepOf('mosquito', visit)).filter(({ perGallon }) => perGallon);
  return [
    { key: 'Barrier', sections: filled([mixed(first, 'First visit, per gallon'), mixed(turns, 'Then in turns, per gallon'), unmixed(first)]) },
    { key: 'Event', sections: filled([mixed(event), unmixed(event)]) },
    { key: 'Stations', sections: filled([{ title: 'Each station', rows: [{ name: 'In2Care In2Mix Refill Sachets', note: 'Fresh water and a new insert', value: '1 sachet' }] }, unmixed(water)]) },
  ];
}

const PICTURES = { 'Zylam Insecticide': 'Zylam Liquid' };
/** { services: [{ key, visits: [{ key, sections: [{ title, rows }] }] }], pictures: { product: small picture } }. Each picture is sent once. */
function programByMonth() {
  const services = [
    { key: 'lawn', visits: lawnV13Live() ? MONTHS.map(lawnMonth) : [] },
    { key: 'trees', visits: protocols.tree_shrub.visits.filter(({ fieldGuide }) => fieldGuide).map(treeMonth) },
    { key: 'pest', visits: PEST.map(([key, visit]) => ({ key, sections: filled([mixed(stepOf('pest', visit)), unmixed(stepOf('pest', visit))]) })) },
    { key: 'mosquito', visits: mosquitoVisits() },
  ].filter(({ visits }) => visits.length);
  const pictures = {};
  for (const row of services.flatMap(({ visits }) => visits.flatMap(({ sections }) => sections.flatMap(({ rows }) => rows)))) {
    pictures[row.name] ||= row.picture || productThumb(PICTURES[row.name] || row.name);
    delete row.picture;
  }
  return { services, pictures };
}

module.exports = { programByMonth };
