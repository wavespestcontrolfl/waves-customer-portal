'use strict';

/**
 * The quote a bid's Draft starts (owner 2026-12-30, "Yes." to the step that drafts a proposal from each RFP). It uses the
 * read that Draft already paid for (draft-reader.js `scope`) and calls no model.
 *
 * It leaves a commercial draft quote linked to the bid, with no totals and requiresCustomQuote, so it cannot be sent. Every
 * service is marked for review, so "Generate from estimate" gives a rough number and a person types the price. Nothing the
 * model wrote goes into a field a customer can see, except who and where, which staff check like any typed ones.
 */
const crypto = require('crypto');
const { endOfETDayAfterDays } = require('../../utils/datetime-et');

const DRAFT_DAYS = 30;
const OPEN = ['new', 'bid'];

// The services we sell on a commercial proposal: the row the pricing engine writes, its yearly visits (constants.js
// programVisits) and the one size the engine cannot price it without. Beds are never in an RFP as a number, so tree and
// shrub care always waits for a typed price. We do not mow, so mowing is not a service here.
const SERVICES = {
  lawn: { row: 'commercial_lawn', name: 'Commercial Turf Treatment Program', visits: 8, size: 'turf_sqft', ask: { lawn: { track: 'st_augustine' } } },
  tree_shrub: { row: 'commercial_tree_shrub', name: 'Commercial Tree & Shrub', visits: 6, size: null },
  pest: { row: 'commercial_pest', name: 'Commercial Pest Control', visits: 12, size: 'building_sqft', ask: { pest: {} } },
  mosquito: { row: 'commercial_mosquito', name: 'Commercial Mosquito', visits: 9, size: 'lot_sqft', ask: { mosquito: {} } },
  termite_bait_monitoring: { row: 'commercial_termite_bait', name: 'Commercial Termite Bait Monitoring', visits: 4, size: 'building_sqft', ask: { termite: {} } },
  rodent_bait_stations: { row: 'commercial_rodent_bait', name: 'Commercial Rodent Bait Stations', visits: 4, size: 'building_sqft', ask: { rodentBait: {} } },
};

const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);

function priceOf(row, services, { turf_sqft: turf, building_sqft: building, lot_sqft: lot }) {
  const { generateEstimate } = require('../pricing-engine');
  const { lineItems = [] } = generateEstimate({
    propertyType: 'commercial', isCommercial: true, stories: 1, services,
    ...(turf ? { measuredTurfSf: turf, lotSqFt: turf } : {}), ...(building ? { homeSqFt: building } : {}), ...(lot ? { lotSqFt: lot } : {}),
  });
  return lineItems.find((line) => line.service === row && positive(line.annual)) || null;
}

/**
 * One row per service the buyer asked for. The engine prices it only from a size the buyer wrote and at our usual visit
 * count; every row is marked for review, so no price here is ever filled in without a person.
 */
function serviceRows(scope) {
  const asked = new Map(scope.services.filter(({ service }) => SERVICES[service]).map((line) => [line.service, line]));
  return [...asked].map(([key, line]) => {
    const { row, name, visits, size, ask } = SERVICES[key];
    const stated = Math.round(positive(line.visits_per_year) || visits);
    const area = size && positive(scope[size]);
    const priced = area && stated === visits ? priceOf(row, ask, { [size]: area }) : null;
    return {
      ...(priced || {}), service: row, name, visitsPerYear: stated, annual: priced?.annual ?? null,
      requiresManualReview: true, manualReviewReasons: ['Sizes were read from the bid. Check them.'],
    };
  });
}

function estimateRow(bid, scope, rows) {
  return {
    estimate_data: JSON.stringify({
      requiresCustomQuote: true, // the send gate refuses until a person prices and saves the proposal
      bidRequest: { bidId: bid.id, readAt: new Date().toISOString() },
      result: { recurring: { services: rows } },
      commercialProspect: {
        propertyProfile: { units: positive(scope.homes), buildings: positive(scope.buildings), footprintSqft: positive(scope.building_sqft) },
        openQuestions: [
          ...(rows.some((row) => /_bait$/.test(row.service)) ? ['Station setup is a separate one-time price. Add it to the proposal.'] : []),
          ...(scope.other_work.length ? [`Also asked for. Add it by hand: ${scope.other_work.join('; ')}.`] : []),
          ...(scope.not_our_work.length ? [`They also ask for work we do not do: ${scope.not_our_work.join(', ')}.`] : []),
        ],
        researchedAt: new Date().toISOString(),
      },
    }),
    address: scope.property_address || null,
    customer_name: (scope.client_name || bid.project_title || 'New bid').slice(0, 100), customer_id: null,
    token: crypto.randomBytes(16).toString('hex'),
    expires_at: endOfETDayAfterDays(new Date(), DRAFT_DAYS),
    status: 'draft', source: 'bid_desk', category: 'COMMERCIAL',
    service_interest: rows.map((line) => line.name).join(', ').slice(0, 200),
  };
}

/** Starts the bid's quote from a saved read. Null when the bid is decided, already has one, or asks for none of our programs. */
async function startQuote(conn, bidId, scope) {
  if (!scope?.services.length) return null;
  return conn.transaction(async (trx) => {
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first();
    if (!bid || !OPEN.includes(bid.status) || bid.estimate_id) return null;
    const [{ id }] = await trx('estimates').insert(estimateRow(bid, scope, serviceRows(scope))).returning('id');
    await trx('bid_opportunities').where({ id: bidId }).update({ estimate_id: id, updated_at: trx.raw('clock_timestamp()') });
    return id;
  });
}

module.exports = { startQuote, serviceRows, SERVICE_KEYS: Object.keys(SERVICES) };
