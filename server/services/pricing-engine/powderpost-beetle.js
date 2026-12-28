'use strict';

/**
 * Powderpost beetle treatment (one-time). What is infested picks the treatment:
 *   bare floor, open wall framing    Bora-Care, sold as the existing `bora_care` line (borate needs bare wood)
 *   finished trim, raised wood floor heat, priced here and held for the owner's review
 *   furniture                        an outside chamber: its cost x 1.25
 *   floor on a slab, behind drywall  a quote after an inspection (a slab pulls the heat out of the wood)
 */
const { POWDERPOST_BEETLE } = require('./constants');

const LINE = { service: 'powderpost_beetle', catalogServiceKey: 'powderpost_beetle', warnings: [] };
// Its own library row, so a booked visit says whether it is heat at the home or furniture sent out.
const FURNITURE = { catalogServiceKey: 'powderpost_beetle_furniture' };
const BARE_WOOD = new Set(['bare_floor', 'open_walls']);
const HEAT_SCOPE = { finished_trim: 'finished trim or built-ins', finished_floor: 'raised wood floor' };
const REVIEW_REASON = 'beetle_heat_price_needs_review';

const positive = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

// The engine services a beetle selection asks for. Bare wood is a Bora-Care job, so it is priced, replayed and reported as one.
function beetleServicesFromOptions(o = {}) {
  if (!BARE_WOOD.has(o.beetleItem)) {
    return {
      powderpostBeetle: {
        item: o.beetleItem,
        floorBase: o.beetleFloorBase,
        areaSqFt: o.beetleAreaSqFt,
        subcontractCost: o.beetleSubcontractCost,
        priceReviewed: o.beetlePriceReviewed === true,
      },
    };
  }
  const walls = o.beetleItem === 'open_walls';
  return {
    boraCare: {
      surfaceLinearFt: walls ? o.beetleWallLinearFt : o.beetleAreaSqFt,
      surfaceHeightFt: walls ? (o.beetleWallHeightFt || 8) : 1,
      treatmentType: 'curative',
    },
  };
}

function quoteLine(reason, extra = {}) {
  return {
    ...LINE, price: null, quoteRequired: true, requiresCustomQuote: true, customQuoteReason: reason, ...extra,
  };
}

function priceFurniture(options) {
  const cost = options.operatorAdjustmentsAllowed === false ? null : positive(options.subcontractCost);
  if (!cost) return quoteLine('Furniture is treated at an outside chamber. Enter their cost to price it.', FURNITURE);
  return {
    ...LINE, ...FURNITURE, treatment: 'CHAMBER',
    price: Math.ceil(cost * POWDERPOST_BEETLE.subcontractMarkup),
    onSiteMinutes: POWDERPOST_BEETLE.furnitureOnSiteMinutes,
    detail: 'Furniture treated at an outside chamber', quoteRequired: false,
  };
}

function priceHeat(options) {
  const { heat } = POWDERPOST_BEETLE;
  const area = positive(options.areaSqFt);
  if (!area) return quoteLine('Enter the room size to price the heat treatment.', { requiresMeasurement: true });
  if (area > heat.maxSqFt) return quoteLine(`Rooms over ${heat.maxSqFt} sq ft are quoted after an inspection.`, { areaSqFt: area });
  const reviewed = options.operatorAdjustmentsAllowed !== false && options.priceReviewed === true;
  return {
    ...LINE, treatment: 'HEAT', areaSqFt: area,
    price: heat.basePrice + Math.ceil(Math.max(0, area - heat.includedSqFt)) * heat.perExtraSqFt,
    onSiteMinutes: heat.onSiteMinutes,
    detail: `Heat treatment of ${HEAT_SCOPE[options.item]}, ${area.toLocaleString('en-US')} sq ft`,
    quoteRequired: false,
    // The hold: an estimate with an unresolved approval cannot be sent or accepted (estimate-delivery-options.js).
    requiresManagerApproval: !reviewed,
    managerApproved: reviewed,
    managerApprovalReason: REVIEW_REASON,
    requiresManualReview: !reviewed,
    manualReviewReasons: reviewed ? [] : [REVIEW_REASON],
  };
}

function pricePowderpostBeetle(options = {}) {
  if (options.item === 'furniture') return priceFurniture(options);
  if (options.item === 'finished_trim') return priceHeat(options);
  if (options.item === 'finished_floor' && options.floorBase === 'raised') return priceHeat(options);
  if (options.item === 'finished_floor' && options.floorBase === 'slab') {
    return quoteLine('A wood floor on a concrete slab is quoted after an inspection.');
  }
  if (options.item === 'finished_floor') return quoteLine('Choose a raised floor or a concrete slab to price it.');
  if (options.item === 'concealed') return quoteLine('Wood behind drywall and thick beams are quoted after an inspection.');
  return quoteLine('Choose what the beetles are in to price it.');
}

// Two borate jobs would be two lines for one treatment, so the second is refused rather than dropped.
function addBeetleServices(services, o) {
  const added = beetleServicesFromOptions(o);
  if (added.boraCare && services.boraCare) {
    throw Object.assign(new Error('Bare wood beetle work is Bora-Care, and Bora-Care is already on this estimate. Keep one of them.'), {
      statusCode: 400, code: 'BEETLE_BORACARE_DUPLICATE',
    });
  }
  Object.assign(services, added);
}

module.exports = { addBeetleServices, pricePowderpostBeetle };
