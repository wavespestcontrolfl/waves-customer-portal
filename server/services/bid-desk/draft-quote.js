'use strict';

/**
 * The quote a bid's Draft starts (owner 2026-12-30, "Yes." to the step that drafts a proposal from each RFP). It uses the
 * read that Draft already paid for (draft-reader.js `scope`) and calls no model.
 *
 * It leaves a commercial draft quote linked to the bid, with no totals and requiresCustomQuote, so it cannot be sent. Every
 * line waits for review, so "Generate from estimate" gives a rough number at most and a person types the price. Each site
 * has its own lines, and one-time work has its own: the agency's own price lines when it has a price form for that work.
 * Nothing the model wrote goes into a field a customer can see, except who, where, the name of one-time work and the agency's price lines, which staff check like any typed ones.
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

// Tells apart two lines for one service at one site.
const OFTEN = { 1: 'yearly', 4: 'quarterly', 6: 'every 2 months', 12: 'monthly', 24: 'twice a month', 52: 'weekly' };
// What one-time work is for. It sets only whether the line is taxed.
const ONE_TIME_FAMILIES = ['lawn', 'tree_shrub', 'pest', 'mosquito', 'termite', 'rodent'];
// The most one-time lines a proposal holds (admin-estimates.js PUT).
const MAX_ONE_TIME = 24;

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
 * One row per service and visit count a site asked for. The engine prices it only from a size the buyer wrote and at our usual
 * visit count; every row is marked for review, so no price here is ever filled in without a person.
 */
function siteRows(site) {
  const asked = new Map();
  for (const { service, visits_per_year: wanted } of site.services.filter((line) => SERVICES[line.service])) {
    const stated = Math.round(positive(wanted) || SERVICES[service].visits);
    asked.set(`${service}:${stated}`, { ...SERVICES[service], stated });
  }
  const lines = [...asked.values()];
  return lines.map(({ row, name, visits, size, ask, stated }) => {
    const area = size && positive(site[size]);
    const priced = area && stated === visits ? priceOf(row, ask, { [size]: area }) : null;
    return {
      ...(priced || {}), service: row, visitsPerYear: stated, annual: priced?.annual ?? null,
      name: lines.filter((line) => line.row === row).length > 1 ? `${name}, ${OFTEN[stated] || `${stated} a year`}` : name,
      requiresManualReview: true, manualReviewReasons: ['Sizes were read from the bid. Check them.'],
    };
  });
}

// A read saved before sites had their own lines holds one property.
const sitesOf = (scope) => scope.sites || [{ ...scope, name: '', address: scope.property_address }];

/** Every site's rows. With more than one site each row says which it is for. */
function serviceRows(scope) {
  const sites = sitesOf(scope);
  if (sites.length < 2) return sites.flatMap(siteRows);
  return sites.flatMap((site, index) => siteRows(site).map((row) => ({ ...row, site: { name: site.name || `Site ${index + 1}`, address: site.address || null } })));
}

// The proposal refuses a longer one. The site stays whole: it tells two lines of the same work apart.
const MAX_LABEL = 160;
const workLabel = ({ work, site }) => (site ? `${work.slice(0, MAX_LABEL - 2 - site.length).trim()}, ${site}` : work);

function estimateRow(bid, scope, rows) {
  const sites = sitesOf(scope);
  const only = sites.length === 1 ? sites[0] : {};
  const oneTime = scope.one_time || [];
  // The agency prices one-time work its own way, so its lines stand in for ours and the work they cover is a staff note.
  const form = scope.price_form || [];
  const byHand = form.length ? scope.other_work : [...oneTime.slice(MAX_ONE_TIME).map(workLabel), ...scope.other_work];
  return {
    estimate_data: JSON.stringify({
      requiresCustomQuote: true, // the send gate refuses until a person prices and saves the proposal
      bidRequest: {
        bidId: bid.id, readAt: new Date().toISOString(),
        formLines: form, ...(sites.length > 1 ? { formSite: 'One-time work' } : {}),
        oneTime: form.length ? [] : oneTime.slice(0, MAX_ONE_TIME).map((line) => ({ family: line.family, label: workLabel(line) })),
      },
      result: { recurring: { services: rows } },
      commercialProspect: {
        bidId: bid.id, // the builder fills the lines in when it opens a quote that has it
        propertyProfile: { units: positive(only.homes), buildings: positive(only.buildings), footprintSqft: positive(only.building_sqft) },
        openQuestions: [
          ...(rows.some((row) => /_bait$/.test(row.service)) ? ['Station setup is a separate one-time price. Add it to the proposal.'] : []),
          ...(form.length && oneTime.length ? [`One-time work asked for. Check that the agency’s price lines cover it: ${oneTime.map(workLabel).join('; ')}.`] : []),
          ...(byHand.length ? [`Also asked for. Add it by hand: ${byHand.join('; ')}.`] : []),
          ...(scope.not_our_work.length ? [`They also ask for work we do not do: ${scope.not_our_work.join(', ')}.`] : []),
        ],
        researchedAt: new Date().toISOString(),
      },
    }),
    address: only.address || null,
    customer_name: (scope.client_name || bid.project_title || 'New bid').slice(0, 100), customer_id: null,
    token: crypto.randomBytes(16).toString('hex'),
    expires_at: endOfETDayAfterDays(new Date(), DRAFT_DAYS),
    status: 'draft', source: 'bid_desk', category: 'COMMERCIAL',
    service_interest: [...new Set([...rows.map((line) => line.name), ...oneTime.map((line) => line.work)])].join(', ').slice(0, 200),
  };
}

/** Starts the bid's quote from a saved read. Null when the bid is decided, already has one, or asks for none of our work. */
async function startQuote(conn, bidId, scope) {
  if (!scope || !(scope.one_time?.length || scope.price_form?.length || sitesOf(scope).some((site) => site.services.length))) return null;
  return conn.transaction(async (trx) => {
    const bid = await trx('bid_opportunities').where({ id: bidId }).forUpdate().first();
    if (!bid || !OPEN.includes(bid.status) || bid.estimate_id) return null;
    const [{ id }] = await trx('estimates').insert(estimateRow(bid, scope, serviceRows(scope))).returning('id');
    await trx('bid_opportunities').where({ id: bidId }).update({ estimate_id: id, updated_at: trx.raw('clock_timestamp()') });
    return id;
  });
}

module.exports = { startQuote, serviceRows, SERVICE_KEYS: Object.keys(SERVICES), ONE_TIME_FAMILIES };
