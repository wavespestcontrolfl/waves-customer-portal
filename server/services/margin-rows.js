/**
 * Pricing > Margins: which row a visit is on. One row a service, named by what it was booked as (owner 2027-01-01: "have every service").
 *
 * The rows come from the live service list and the booked names. A new service needs no change here: it has a row of its own, under its own
 * name, with no goal. Only what is typed below joins two names, so every join is in SAME, ROWS, CADENCE or VERSION.
 */
const { isAlwaysFreeServiceType, isConsultationServiceType } = require('./no-cost-visit-types');
const { retiredSaleServiceKeys } = require('./pricing-engine/retired-sale-catalog');

/** An older name of the very same work, and its name on the service list. Renames since 2026 are in service-name-aliases.js. */
const SAME = {
  'General Pest Control': 'Pest Control',
  'General Pest Control (Quarterly)': 'Quarterly Pest Control',
  'General Pest Control (Bi-Monthly)': 'Bi-Monthly Pest Control',
  'General Pest Control (Semiannual)': 'Semiannual Pest Control',
  'Lawn Care Visit': 'Lawn Care',
  'Lawn Care Program': 'Lawn Care',
  'Cockroach Control': 'Cockroach Treatment',
  'Pre-Slab Termidor': 'Slab Pre-Treat Termite',
  'Rodent Exclusion & Trapping': 'Rodent Trapping & Exclusion',
};

/** The plain name of a row, and the work that is part of it: its setup, its follow-up, an extra check, or a plan booked with no schedule. */
const ROWS = Object.fromEntries(Object.entries({
  'Recurring pest': ['Pest Control'],
  'One-time pest': ['One-Time Pest Control'],
  'Recurring lawn': ['Lawn Care'],
  'One-time lawn': ['One-Time Lawn Care', 'One-Time Lawn Weed Control', 'One-Time Lawn Fertilization', 'One-Time Lawn Pest Control', 'One-Time Lawn Fungus Control'],
  'Recurring tree and shrub': ['Tree & Shrub Care'],
  'Recurring bed weed control': ['Bed Weed Control'],
  'Recurring mosquito': ['Mosquito Control', 'WaveGuard Mosquito Treatment', 'Mosquito Barrier Treatment'],
  'One-time mosquito': ['One-Time Mosquito Control'],
  Cockroach: ['Cockroach Treatment', 'Initial Native Roach Knockdown'],
  'Cockroach, vehicle': ['Cockroach Treatment (Vehicle)'],
  'German roach cleanout': ['German Roach Cleanout', 'German Roach Initial (3-Visit)', 'Initial German Roach Knockdown'],
  Flea: ['Flea Control'],
  Tick: ['Tick Control'],
  'Bed bug': ['Bed Bug Treatment'],
  'Bee and wasp': ['Bee / Wasp Nest Removal'],
  'Rodent bait stations': ['Rodent Bait Station', 'Rodent Bait Station Setup Fee'],
  'Rodent trapping': ['Rodent Trapping', 'Rodent Trapping Follow-Up Visit', 'Rodent Trap Check - Additional'],
  'Rodent trap-only retainer': ['Trap-Only Retainer'],
  'Termite bait stations': ['Termite Active Bait Station', 'Termite Bait Station', 'Termite Installation Setup'],
  'Rodent carcass removal': ['Dead Rodent Removal'],
  'Rodent carcass removal and sanitation': ['Dead Rodent Removal & Sanitation'],
  'Termite slab pre-treat': ['Slab Pre-Treat Termite'],
  'Termite trenching': ['Termite Trenching'],
  'Bora-Care': ['Bora-Care Wood Treatment'],
}).flatMap(([row, names]) => names.map((name) => [name, row])));

/** What staff call a kind of work on the Margins screens: "Recurring pest" is its plans. Keys are the ones of an estimate (estimate-service-lines.js). */
const KINDS = { pest: 'Pest', lawn: 'Lawn', mosquito: 'Mosquito', tree_shrub: 'Tree and shrub', palm_injection: 'Palm injection', termite: 'Termite', rodent: 'Rodent' };

/** Plans, terms and sizes of one service are lines of its row. */
const CADENCE = /^(Every 6 Weeks|Bi-Monthly|Semiannual|Quarterly|Monthly|Seasonal|Annual|Standard|Plus) /;
const VERSION = / (?:\((\d+-Year) Term\)|— (Light|Heavy))$/;

/** "Mud Dauber Nest Removal" as "Mud dauber nest removal". A word like WDO, WaveGuard or German keeps its letters. */
function plain(name) {
  const words = name.replace(/ & /g, ' and ').replace(/ \/ /g, ' and ').split(' ').map((word) => (/^(?!German$|Bora-Care$)(?:\d+-)?[A-Z][a-z]+(?:-[A-Za-z][a-z]*)*,?$/.test(word) ? word.toLowerCase() : word)).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The one name of the work, however it was booked. */
function workOf(booked) {
  const name = booked.replace(/ Service(?= [(—]| Service$|$)/g, '').trim();
  return SAME[name] || name;
}

/** The row of a booked name, and its name as a line of that row. */
function lineOf(booked) {
  const work = workOf(booked);
  const version = work.match(VERSION);
  const cadence = work.match(CADENCE);
  const service = work.replace(VERSION, '').replace(CADENCE, '');
  const of = ROWS[service] || (cadence ? `Recurring ${plain(service).replace(/^./, (first) => first.toLowerCase())}` : plain(service));
  return { work, of, name: plain(cadence?.[1] || version?.[1] || version?.[2] || service) };
}

const round = (value) => Math.round(value * 100) / 100;

/** What the average visit made, those billed $0 included, at the buyer's rate as in the rest of the screen (real-margins.js `byName`). A free
 * return is no visit here: its cost is spread over the visits that caused it. */
function madeOf({ visits, returns, unbilled, noProducts, noTime, estimatedTime, feesUnknown, billed, products, other, fees, onJobMinutes, driveMinutes, buyer }) {
  const each = (total) => round(total / visits);
  return {
    visits, returns, unbilled, noProducts, noTime, estimatedTime, feesUnknown, price: each(billed), minutes: each(onJobMinutes), labor: each(buyer.labor), driveMinutes: each(driveMinutes), drive: each(buyer.drive),
    products: each(products), other: each(other), fees: each(fees), returnsCost: each(buyer.returns), kept: each(buyer.kept), marginPct: billed > 0 ? round((buyer.kept / billed) * 100) : null,
  };
}

const COUNTED = ['visits', 'returns', 'unbilled', 'noProducts', 'noTime', 'estimatedTime', 'feesUnknown', 'billed', 'products', 'other', 'fees', 'onJobMinutes', 'driveMinutes'];
const added = (one, two) => ({
  ...Object.fromEntries(COUNTED.map((part) => [part, one[part] + two[part]])),
  buyer: Object.fromEntries(['labor', 'drive', 'returns', 'kept'].map((part) => [part, one.buyer[part] + two.buyer[part]])),
  visitIds: [...one.visitIds, ...two.visitIds],
});

/** The heading of a row: how its service is billed on the service list, else what its own name says. "Other", last, is work neither of them tells. */
const headingOf = (of, headings) => headings.get(of) || of.match(/^(Recurring|One-time) /)?.[1] || 'Other';

/** The lines of the screen: every goal beside its own visits, then the visits with no goal, then the services nobody had. Each visit is on one line. */
function marginLines(planned, byName, { names, headings }) {
  const made = new Map();
  for (const [booked, own] of Object.entries(byName)) {
    const { work } = lineOf(booked);
    made.set(work, made.has(work) ? added(made.get(work), own) : own);
  }
  const placed = new Set();
  const lines = planned.map(({ booked, ...line }) => {
    const works = booked.map(workOf).filter((work) => made.has(work) && !placed.has(work));
    works.forEach((work) => placed.add(work));
    const own = works.map((work) => made.get(work));
    return { ...line, visitIds: own.flatMap(({ visitIds }) => visitIds), made: own.length ? madeOf(own.reduce(added)) : null };
  });
  for (const [booked, own] of made) if (!placed.has(booked)) lines.push({ key: booked, ...lineOf(booked), noPlan: true, made: madeOf(own) });
  const rows = new Set(lines.map(({ of }) => of));
  const idle = new Map(names.map(lineOf).filter(({ of }) => !rows.has(of)).map(({ of }) => [of, { key: of, of, name: of, noPlan: true, made: null }]));
  return [...lines, ...idle.values()].map((line) => ({ ...line, heading: headingOf(line.of, headings) }));
}

/** `names`: the services sold today. One that is retired shows only with visits. Free returns, looks and appointments have rows of their own.
 * `headings`: each row of the service list, past ones too, and whether it is billed as recurring. One recurring service makes its row so: a setup is in the row of its plan. */
async function offeredServices(db) {
  const services = await db('services').orderBy('name').select('name', 'service_key', 'billing_type', 'is_active', 'is_archived');
  const retired = new Set(retiredSaleServiceKeys());
  const headings = new Map();
  for (const { name, billing_type: billed } of services) {
    const { of } = lineOf(name);
    if (billed === 'recurring') headings.set(of, 'Recurring');
    else if (billed === 'one_time' && !headings.has(of)) headings.set(of, 'One-time');
  }
  const names = services.filter((one) => one.is_active && !one.is_archived && !retired.has(one.service_key)).map(({ name }) => name);
  return { names: names.filter((name) => !isAlwaysFreeServiceType(name) && !isConsultationServiceType(name)), headings };
}

module.exports = { KINDS, plain, lineOf, madeOf, marginLines, offeredServices };
