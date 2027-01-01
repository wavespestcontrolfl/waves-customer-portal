'use strict';

// The technician's general pest card (owner 2026-12-28): Bring, Check, Outside, Inside and Finish, on a visit's Brief, its SOP and in the
// library. This gives it the home's size, the yearly Navigator count, the mix rows, the pictures and what to do for each pest found inside; client
// PestCard.jsx lays it out. READ ONLY. Every rate and step comes from protocols.json, so the card cannot differ from the protocol.
const logger = require('./logger');
const protocols = require('../config/protocols.json');
const { productThumb } = require('./product-thumbs');
const { asInstruction } = require('../config/protocol-step-instructions');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');
const { bandMixRow } = require('./pest-band-sprayer');

const PICTURES = {
  flowzone: 'FlowZone Typhoon 2.5', bg: 'B&G 1 gal sprayer N124-S', battery: 'FlowZone 18V battery', taurus: 'Navigator SC', crosscheck: 'LESCO Crosscheck Plus',
  surfactant: 'Surf-AC 910', antapex: 'Atticus Antapex WSG', gentrol: 'Gentrol IGR', cup: 'antapex-measuring-cup', duster: 'Vitever cobweb duster head twist-on',
  pole: 'JT Eaton Pro Line aluminum extension pole 20 ft', flashlight: 'Outlite flashlight #1', glueBoards: 'Catchmaster 288i', gloves: 'Vulcan blue nitrile gloves', glasses: 'safety-goggles',
};
// The gear that is on the card, so the Brief's own equipment list leaves it out (visit-gear.js).
const PEST_CARD_GEAR = ['bg_sprayer', 'backpack_sprayer', 'gloves'];

const isGeneralPest = ({ programKey, visitNumber }) => programKey === 'pest' && String(visitNumber) === '1';
const stepOf = (program, visit) => protocols[program].visits.find((step) => step.visit === visit);
const linesOf = (text) => (text || '').split('\n').filter(Boolean).map(asInstruction);
// A re-service card's note opens on what the customer reported, which is not so here.
const sentencesOf = (text) => (text || '').split(/(?<=\.)\s+(?=[A-Z])/).filter((line) => line && !line.startsWith('The customer reported'));

const STRENGTHS = ['Low', 'Medium', 'High'];
const perGallonText = ({ amount, amountMax, unit }) => `${amountMax > amount ? `${amount} to ${amountMax}` : amount} ${unit}`;
// "0.5 g per spot; 1 to 3 spots per 10 linear ft" -> what goes on each spot, and how many.
const SPOT_DOSE = /^(\S+(?: to \S+)? g) per spot(?:; (.+))?$/;

/** One product of a mix as a row: what goes in each gallon or on each spot, then where and its limits. */
function rowOf(mix, whereToo) {
  const [, spot, spots] = (mix.dose || '').match(SPOT_DOSE) || [];
  const start = mix.tankSteps?.[1]?.[STRENGTHS.indexOf(mix.startAt)];
  const note = [spot ? ['Each spot', spots].filter(Boolean).join('; ') : mix.dose, whereToo && mix.where,
    start && `Start at ${start} ${mix.perGallon.unit}`, mix.highNote && `High: ${mix.highNote.replace(/\.$/, '')}`, whereToo && mix.limit, mix.note].filter(Boolean).join('. ');
  return { name: mix.product, picture: productThumb(mix.product), value: spot || (mix.perGallon && perGallonText(mix.perGallon)) || null, note: note || null };
}
const WATER = { name: 'Water', note: 'B&G', value: '1 gal' };

// The steps we already have for another pest, whole: its products for each gallon, steps, if needed and notes. Crosscheck on the outside
// band is at the tested sprayer's strength, as on the visit's own mix (bandMixRow).
function stepParts(title, step, band, lines = linesOf(step.primary)) {
  return [
    { title, rows: [...step.mixRates.map((mix) => rowOf(bandMixRow(mix, band), true)), { name: 'Water', value: '1 gal' }] },
    { title: `${title}: steps`, lines, ordered: true },
    { title: `${title}: if needed`, lines: linesOf(step.secondary) },
    { title: `${title}: notes`, lines: sentencesOf(step.notes) },
  ];
}

// The one tank for inside, each product at its rate for a gallon.
const insideTank = () => [...stepOf('pest', 1).mixRates.filter(({ where }) => where.startsWith('Inside')).map((mix) => rowOf(mix, true)), WATER];

function antParts() {
  const antapex = stepOf('pest', 1).mixRates.find(({ product }) => /antapex/i.test(product));
  const gel = stepOf('pest', 3).mixRates.find(({ product }) => /gel/i.test(product));
  return [
    { title: 'Ants', rows: [rowOf(antapex), WATER, rowOf(gel)] },
    { title: 'How', ordered: true, lines: ['Identify the ant first', 'Antapex in cracks and crevices where ants are active', 'Gel along the active trails'] },
    { title: 'Do not', lines: ['Use Antapex on Pharaoh ants', 'Use Antapex again within 3 days', 'Spray Crosscheck on a trail or inside', 'Spray food or dishes'] },
  ];
}

// A roach step opens with its own name, which is the title here.
const roachParts = (title, visit, band) => { const step = stepOf('cockroach', visit); return stepParts(title, step, band, linesOf(step.primary).slice(1)); };

const findsAt = (band) => [
  { see: 'Ants', note: 'Antapex and ant gel', picture: 'Atticus Antapex WSG', parts: antParts() },
  { see: 'Roaches', note: 'Cockroach steps', picture: 'Advion Evolution Cockroach Gel Bait',
    parts: [{ title: 'Safety', lines: protocols.cockroach.safety_rules }, ...roachParts('German roaches', 1, band), ...roachParts('Native roaches', 2, band)] },
  { see: 'Spiders', note: 'Spider steps', parts: [{ title: 'Safety', lines: stepOf('pest', 7).safety }, ...stepParts('Spiders', stepOf('pest', 7), band)] },
];

/** Whether the customer has termite bait stations in the ground: true, false, or null when that was not read. */
async function hasTermiteStations(conn, visitId) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first('customer_id');
    return Boolean(await conn('termite_stations').where({ customer_id: visit.customer_id, is_active: true, program: 'termite' }).first('id'));
  } catch (err) {
    logger.warn(`[pest-card] stations not read for ${visitId}: ${err.message}`);
    return null;
  }
}

const ownRow = ({ product, generic, productId = null, perGallon, sprayVolume, note }) => ({ product, generic, productId, perGallon, sprayVolume, note });

/** The card. With no visit (the library) it has the rates and no amounts for a home. */
function pestCard({ visitId = null, mixRates = stepOf('pest', 1).mixRates, sizing = null, stations = null } = {}) {
  const finds = findsAt(sizing?.pestBand);
  return {
    // What "This step is wrong" can name (sop-step-reports.js).
    parts: ['Bring', 'Check', 'Outside: sweep', 'Outside: foundation', 'Outside: change over', 'Outside: band', 'Outside: keep off', 'Inside: tank', ...finds.map(({ see }) => `Inside: ${see.toLowerCase()}`), 'Finish'],
    visitId,
    sizing: visitId ? sizing || {} : null,
    stations,
    mixRates: mixRates.map(ownRow),
    insideTank: insideTank(),
    finds: finds.map((find) => ({ ...find, picture: find.picture ? productThumb(find.picture) : null })),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
    // How to run its sprayers, by the picture's key.
    steps: { flowzone: EQUIPMENT_STEPS.backpack_sprayer, bg: EQUIPMENT_STEPS.bg_sprayer },
  };
}

/** Puts the card on a stop's own general pest procedures. `sizing` and the mix rows are the job card's, so both show one amount. */
async function attachPestCards(procedures, { visitId, sizing }, conn) {
  const mine = procedures.filter((procedure) => procedure && isGeneralPest(procedure));
  if (!mine.length) return;
  const stations = await hasTermiteStations(conn, visitId);
  mine.forEach((procedure) => { procedure.pestCard = pestCard({ visitId, sizing, stations, mixRates: procedure.mixRates }); });
}

// The mix rows as the job card has them: at the tested sprayer's strength, each with its catalog product.
async function visitMixRates(conn, band) {
  const catalog = await conn('products_catalog').where({ active: true }).select('id', 'name', 'epa_reg_number', 'inventory_on_hand').catch((err) => {
    logger.warn(`[pest-card] catalog not read: ${err.message}`);
    return [];
  });
  const { matchMixRateProduct } = require('./job-card');
  const { withNavigatorInStock } = require('./pest-tank-sizing');
  return withNavigatorInStock(stepOf('pest', 1), catalog).mixRates.map((row) => ({ ...bandMixRow(row, band), productId: matchMixRateProduct(row, catalog)?.id || null }));
}

/** An SOP with the card in place of its steps: the visit's own amounts, or the rates in the library. */
async function withPestCard(sop, conn, visitId = null) {
  if (!sop?.available || !isGeneralPest(sop.service)) return sop;
  if (!visitId) return { ...sop, pestCard: pestCard() };
  const [{ pestSizing: sizing }, stations] = await Promise.all([
    require('./pest-tank-sizing').pestSizingForCard({ serviceId: visitId, serviceLine: 'pest' }, conn), hasTermiteStations(conn, visitId),
  ]);
  return { ...sop, pestCard: pestCard({ visitId, sizing, stations, mixRates: await visitMixRates(conn, sizing?.pestBand) }) };
}

module.exports = { attachPestCards, withPestCard, pestCard, isGeneralPest, PEST_CARD_GEAR };
