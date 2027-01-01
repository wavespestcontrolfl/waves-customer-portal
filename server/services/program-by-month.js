'use strict';

// What goes down, by service and month (owner 2026-12-29): the Program tab of Schedule, to answer a customer's or a technician's "what are
// we putting down?". READ ONLY and the same for everyone: no home, no price. Every product, rate and limit is read from the same program
// lines as the step cards (lawn-card.js, tree-shrub-card.js, protocols.json), so it cannot differ from an SOP.
const db = require('../models/db');
const mixRules = require('./product-mix-rules');
const { productThumb } = require('./product-thumbs');
const { monthProducts } = require('./lawn-card');
const { monthPlan } = require('./tree-shrub-card');
const { lawnProtocols } = require('./lawn-program');
const { northPortNpBanMonth } = require('./waveguard-plan-engine');
const { lawnV13Live } = require('../config/feature-gates');
const { FAMILY, PRODUCT_CLASS_ENTRIES } = require('../config/lawn-expectations');
const { labelFacts, labelByName, labelNumber } = require('../config/product-label-facts');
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
const spotRow = (see, use) => ({ name: use.product, note: see, value: use.mound ? `${use.mound.flOz} fl oz in ${use.mound.gal} gal` : lawnValue(use.rate), when: use.when, how: use.how, stop: use.stop, tell: use.tell });

// One use on every grass, or the grasses it is for: the program is one for every lawn, and a few of its uses are not.
// A mound has its own amount for each size.
function spotRows(byGrass) {
  const uses = new Map();
  const all = byGrass.flatMap(([grass, { spots }]) => spots.flatMap(({ see, uses: mine }) => mine.map((use) => ({ grass, see: use.mound ? `${see}, ${use.when.toLowerCase()}` : see, use }))));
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
// The amount is the guide's own, never rounded up past the most a label allows. A third of an ounce is cut to two places.
const exact = (amount) => (Number(amount?.toFixed(4)) === amount ? amount : Math.floor(amount * 100) / 100);
const BY_AREA = /^([\d.]+)(?:, [\d.]+)* or ([\d.]+) lb per 1,000 sq ft/;
// Two doses for two kinds of plant (DiPel): each says which.
const forPlants = (rates, linesFor) => rates.flatMap((rate) => linesFor(rate).map((line) => (rates.length > 1 ? `${rate.where}: ${line}` : line)));
function treeRow({ name, picture, note, rates, how, stop, limits }) {
  const spray = rates.find(({ perGallon }) => perGallon);
  const amount = forPlants(rates, ({ dose }) => rulesOf(dose));
  const [, low, high] = rates.find(({ dose }) => dose)?.dose.match(BY_AREA) || [];
  const { perGallon } = spray || {};
  const value = perGallon ? range(exact(perGallon.amount), perGallon.amountMax && exact(perGallon.amountMax), perGallon.unit) : low && range(low, high, 'lb');
  const plants = spray && rates.length > 1 ? spray.where : null;
  return { name, picture, note: [note, low && 'per 1,000 sq ft', plants?.toLowerCase()].filter(Boolean).join(', '), value: value || 'By size', plants, amount, how, stop, limits };
}
// The ceilings first; a label line that gives the same number is not said twice.
const treeLimits = ({ most, limits }) => [
  ...most.map(([what, amount, also]) => `${what}: ${amount} at most${also ? `. ${also}` : ''}`),
  ...forPlants(limits, ({ limit }) => rulesOf(limit).filter((rule) => !most.some(([, amount]) => rule.includes(amount)))),
];
function treeMonth(step) {
  const { spread, finds: found } = monthPlan(step);
  const finds = found.map((find) => ({ ...find, limits: treeLimits(find) }));
  return { key: step.month, sections: filled([
    { title: 'If due', rows: spread.map((row) => treeRow({ ...row, limits: rulesOf(...row.rates.map(({ limit }) => limit)) })) },
    { title: 'If found, per gallon', rows: finds.filter(({ rates }) => rates.some(({ perGallon }) => perGallon)).map(treeRow) },
    { title: 'If found, by size', rows: finds.filter(({ rates }) => !rates.some(({ perGallon }) => perGallon)).map(treeRow) },
  ]) };
}

// Pest and mosquito go by the kind of visit: their program steps have no month.
const PEST = [['Regular', 1], ['Ants', 3], ['Ticks', 4], ['Fire ants', 5]];
function mixRow({ product, where, dose, perGallon, sprayVolume, limit, note }) {
  const amount = dose?.split(/, | \(|; /)[0];
  const [place, ...more] = where.split(/\. | \(|; /);
  return { name: product, note: place, value: perGallon ? range(perGallon.amount, perGallon.amountMax, perGallon.unit) : amount,
    // How much of the mix goes down. The surfactant's is an amount in the tank.
    amount: rulesOf(/ in the /.test(sprayVolume) ? sprayVolume : sprayVolume && `Spray ${sprayVolume}`),
    how: rulesOf(more.join('. ').replace(/\)$/, ''), amount !== dose && dose), limits: rulesOf(limit, note) };
}
const stepOf = (program, number) => protocols[program].visits.find(({ visit }) => visit === number).mixRates;
const mixed = (rates, title = 'Per gallon') => ({ title, rows: rates.filter(({ perGallon }) => perGallon).map(mixRow) });
const unmixed = (rates) => ({ title: 'Nothing to mix', rows: rates.filter(({ perGallon }) => !perGallon).map(mixRow) });

// A plan's first visit is the barrier step, then bifenthrin, or Adjourn too soon after it (mosquito-rotation.js).
function mosquitoVisits() {
  const first = stepOf('mosquito', 1);
  const event = stepOf('mosquito', 3);
  const water = stepOf('mosquito', 5) || [];
  const turns = [6, 7].flatMap((visit) => stepOf('mosquito', visit)).filter(({ perGallon }) => perGallon);
  return [
    { key: 'Barrier', sections: filled([mixed(first, 'First visit, per gallon'), mixed(turns, 'Then, per gallon'), unmixed(first)]) },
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

// What a product of the program works on, and what else of that visit may share its tank (owner 2026-12-30). Read when it is opened.
const CATALOG_NAMES = { 'LESCO 8-0-12 #511542': 'LESCO 8-0-12', 'LESCO 0-0-16 #510513': 'LESCO 0-0-16 Palm' };
// The program's name, else the one product whose name starts with it, else the one with its EPA number.
function inCatalog(name, products) {
  const start = (CATALOG_NAMES[name] || name).toLowerCase();
  const [epaNumber] = labelByName(name);
  const tries = [(product) => product.name === name, (product) => product.name.toLowerCase().startsWith(start),
    (product) => epaNumber && labelNumber(product.epa_reg_number) === epaNumber];
  return tries.map((test) => products.filter(test)).find(({ length }) => length === 1)?.[0] || null;
}
const worksOn = (name, product) => {
  if (product?.target_pests?.length) return product.target_pests;
  return [labelFacts(product?.epa_reg_number), labelByName(name)[1]].map((facts) => facts?.worksOn).find(Boolean) || [];
};

/** null: not a product of that visit. `sprayed`: it goes in a tank, so any product can be checked with it; a bait or a granule does not. `pairs`
 *  are checkMix's for the rest of the visit, the opened product first. */
async function programProduct({ service, visit, name }) {
  const sections = programByMonth().services.find(({ key }) => key === service)?.visits.find(({ key }) => key === visit)?.sections || [];
  const namesIn = (some) => [...new Set(some.flatMap(({ rows }) => rows.map((row) => row.name)))];
  if (!namesIn(sections).includes(name)) return null;
  // On trees, only what is mixed by the gallon is a spray: the rest goes on the soil or the trunk.
  const names = namesIn(sections.filter(({ title }) => service !== 'trees' || /per gallon/.test(title)));
  const products = await db('products_catalog').where({ active: true }).select(...mixRules.PRODUCT_COLUMNS, 'target_pests');
  const product = inCatalog(name, products);
  const sprayed = Boolean(product) && names.includes(name) && mixRules.isSprayed(product);
  const answer = { id: product?.id || null, worksOn: worksOn(name, product), sprayed, pairs: [] };
  if (!sprayed) return answer;
  const others = names.map((other) => inCatalog(other, products)).filter((other) => other && other.id !== product.id && mixRules.isSprayed(other));
  if (!others.length) return answer;
  const { pairs } = await mixRules.checkMix([product.id, ...others.map(({ id }) => id)], { max: others.length + 1 });
  return { ...answer, pairs: pairs.slice(0, others.length) };
}

module.exports = { programByMonth, programProduct };
