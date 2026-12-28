'use strict';

/**
 * Product findings of a finished visit that only the office hears of (owner 2026-12-26: "i just want an admin notification, thats
 * it"): a yearly amount over its maximum, the bermuda removal product over its yearly label rate, a product recorded during a local
 * ban or on blooms with bees active, one over its label rate, and the lawn's yearly nitrogen. complete-scheduled-service.js notifyOfficeOfLimitFindings raises them with the count and
 * interval findings; the words for each kind are here. Over a limit only: an amount AT its maximum is allowed.
 */
const YEARLY_SUM_TYPE = 'yearly_chemical_sum';
const BERMUDA_RATE_TYPE = 'bermuda_yearly_rate';
const BAN_TYPE = 'product_ban';
const NITROGEN_TYPE = 'yearly_nitrogen';
const UNCOUNTED_NITROGEN_TYPE = 'uncounted_nitrogen';
const BEES_TYPE = 'bees_active';
const HIGH_RATE_TYPE = 'label_rate';
const IN_A_ROW_TYPE = 'label_in_a_row';
// completion-label-audit.js finds these three.
const FIPRONIL_TYPE = 'yearly_fipronil';
const NEONIC_TYPE = 'yearly_neonic';
const GRASS_TYPE = 'wrong_grass';

const visitOf = (svc) => `${svc.service_type || 'lawn'} visit`;

// `dedupeId`: the alert is the shared total's, so two products of one family on a visit ring once (see oneEach).
function yearlySumFindings(lines, productId) {
  return lines.filter((line) => line.over).map(({ code, message, family, productName }) => ({
    code, limitType: YEARLY_SUM_TYPE, productId, productName, dedupeId: family, message,
  }));
}

function bermudaRateFindings(warnings) {
  return warnings.filter(({ current, max }) => Number(Number(current).toFixed(4)) > Number(max)).map(({ message, current, max }) => ({
    code: 'application_limit_bermuda_annual_rate', limitType: BERMUDA_RATE_TYPE, productName: 'Recognition', message, current, max,
  }));
}

// A shared total that a product already ringing for its own yearly rate on this visit is part of does not ring again.
function notAlreadyRung(yearly, limitFindings) {
  const rung = new Set(limitFindings.filter((finding) => finding.limitType === 'annual_max_rate').map((finding) => finding.productId));
  const families = new Set(yearly.filter((finding) => rung.has(finding.productId)).map((finding) => finding.dedupeId));
  return yearly.filter((finding) => !families.has(finding.dedupeId));
}

const oneEach = (findings) => findings.filter((finding, index) => !finding.dedupeId
  || findings.findIndex((other) => other.dedupeId === finding.dedupeId) === index);

// From the records the completion saved. Only what was recorded as applied counts (never the plan's own lines), and an admin who
// approved it at the closeout already knows.
const savedBlocks = (saved, codes) => (saved?.advisory && Array.isArray(saved.blocks) ? saved.blocks : [])
  .filter((block) => codes.includes(block?.code));

const BAN_WORDS = {
  actual_nitrogen_blackout: (message) => `${message.split(';')[0]} on this date, and a product with nitrogen was recorded.`,
  actual_phosphorus_blackout: (message) => `${message.split(';')[0]} on this date, and a product with phosphorus was recorded.`,
  actual_north_port_product_window: (message) => `${message.split(' is recorded')[0]} was recorded, and North Port holds that product from June to September.`,
  tree_shrub_np_blackout: () => 'Nitrogen and phosphorus are banned on trees and shrubs here from June 1 through September 30, and a fertilizer was recorded.',
};

// The products an admin approved above their label rate at the closeout.
const approvedHighRates = (manager) => new Set(!manager || manager.advisory ? [] : (manager.blocks || [])
  .filter((block) => block?.code === 'high_rate_application').map((block) => String(block.productId)));

function savedRuleFindings({ blackout, nLimit, manager, treeShrub }) {
  const treeBlocks = { advisory: true, blocks: treeShrub };
  const bans = [...savedBlocks(blackout, Object.keys(BAN_WORDS)), ...savedBlocks(treeBlocks, Object.keys(BAN_WORDS))];
  const [nitrogen] = savedBlocks(nLimit, ['actual_annual_n_budget_exceeded']);
  const [uncounted] = savedBlocks(nLimit, ['unquantified_liquid_nitrogen']);
  return [
    bans.length && { code: 'product_ban_warning', limitType: BAN_TYPE, message: [...new Set(bans.map(({ code, message }) => BAN_WORDS[code](message)))].join(' ') },
    savedBlocks(treeBlocks, ['tree_shrub_pollinator_block']).length && { code: 'bees_active_warning', limitType: BEES_TYPE, message: 'An insect product was recorded on blooming plants with bees active.' },
    nitrogen && { code: 'yearly_nitrogen_warning', limitType: NITROGEN_TYPE, message: nitrogen.message, pounds: nitrogen.pounds || null },
    uncounted && { code: 'uncounted_nitrogen_warning', limitType: UNCOUNTED_NITROGEN_TYPE, message: uncounted.message, products: uncounted.message.split(' was applied in an amount')[0] },
    ...savedBlocks(manager, ['high_rate_application']).map(({ productId, productName, message }) => ({ code: 'high_rate_warning', limitType: HIGH_RATE_TYPE, productId, productName, message })),
    ...savedBlocks(manager, ['successive_application_limit']).map(({ productId, productName, message, evidence }) => ({ code: 'in_a_row_warning', limitType: IN_A_ROW_TYPE, productId, productName, message, max: evidence?.limit || null })),
  ].filter(Boolean);
}

// The yearly line without its screen words.
const plainSum = (message) => message.replace(/ — LIMIT REACHED/, '').replace(/ ?\(warning only\)/, '').replace(/ ?Warning only\.$/, '');

const WHY = {
  [YEARLY_SUM_TYPE]: (name) => `With ${name}, this property is over a yearly maximum.`,
  [BERMUDA_RATE_TYPE]: () => 'Recognition is over its yearly label maximum on this lawn.',
  [BAN_TYPE]: () => 'A product was recorded on a date when a local rule bans it.',
  [NITROGEN_TYPE]: () => 'This visit put the lawn over its nitrogen limit for the year.',
  [UNCOUNTED_NITROGEN_TYPE]: () => 'A nitrogen product was recorded in an amount that could not be counted for the year.',
  [BEES_TYPE]: () => 'An insect product was recorded on blooming plants with bees active.',
  [HIGH_RATE_TYPE]: (name) => `${name} was recorded above its label rate.`,
  [IN_A_ROW_TYPE]: (name) => `${name} was used more times in a row than its label allows.`,
  [FIPRONIL_TYPE]: () => 'This home has had more fipronil outside this year than the label allows.',
  [NEONIC_TYPE]: (name) => `With ${name}, these beds are over a yearly label maximum.`,
  [GRASS_TYPE]: (name, f) => `${name} was recorded on a ${f.grass} lawn, and it is not for that grass.`,
};
const ACTION = {
  [YEARLY_SUM_TYPE]: (name) => `review ${name} yearly amount`,
  [BERMUDA_RATE_TYPE]: () => 'review Recognition yearly amount',
  [BAN_TYPE]: () => 'review a product used during a ban',
  [NITROGEN_TYPE]: () => 'review yearly nitrogen on a lawn',
  [UNCOUNTED_NITROGEN_TYPE]: () => 'review nitrogen not counted on a lawn',
  [BEES_TYPE]: () => 'review an insect product used near bees',
  [HIGH_RATE_TYPE]: (name) => `review ${name} label rate`,
  [IN_A_ROW_TYPE]: (name) => `review ${name} uses in a row`,
  [FIPRONIL_TYPE]: () => 'review fipronil used at a home this year',
  [NEONIC_TYPE]: (name) => `review ${name} yearly amount`,
  [GRASS_TYPE]: (name) => `review ${name} on this grass`,
};
const DETAIL = {
  [YEARLY_SUM_TYPE]: (_name, f, svc) => `${plainSum(f.message)} Recorded on a ${visitOf(svc)}. Check the amounts entered, and fix any that are wrong.`,
  [BERMUDA_RATE_TYPE]: (_name, f, svc) => `Recognition adds up to ${Number(f.current).toFixed(3)} oz per 1,000 sq ft on this lawn this year. The label allows ${f.max}. Recorded on a ${visitOf(svc)}. Check the amounts entered, and fix any that are wrong.`,
  [BAN_TYPE]: (_name, f, svc) => `${f.message} Recorded on a ${visitOf(svc)}. Review it with the technician and report it if needed.`,
  [NITROGEN_TYPE]: (_name, { pounds }, svc) => `${pounds
    ? `This visit added ${pounds.added} lb of nitrogen per 1,000 sq ft, which makes ${pounds.total} for the year. The limit is ${pounds.limit}.`
    : 'This visit put the lawn over its nitrogen limit for the year.'} Recorded on a ${visitOf(svc)}. Check the amounts entered, and plan the next feeding around it.`,
  [UNCOUNTED_NITROGEN_TYPE]: (_name, { products }, svc) => `${products} was recorded in an amount that could not be turned into pounds of nitrogen, so the lawn's total for the year leaves it out. Recorded on a ${visitOf(svc)}. Check the amount entered, and count it by hand if the lawn is near its limit.`,
  [BEES_TYPE]: (_name, f, svc) => `${f.message} The label does not allow that. Recorded on a ${visitOf(svc)}. Review it with the technician.`,
  [HIGH_RATE_TYPE]: (_name, f, svc) => `${f.message.replace(/\/1k/g, ' per 1,000 sq ft').replace(/\/gal/g, ' a gallon').replace('exceeds label max', 'is over the label maximum of')} Recorded on a ${visitOf(svc)}. Check the amount entered, and fix it if it is wrong.`,
  [IN_A_ROW_TYPE]: (name, { max }, svc) => `${name} was recorded again on this lawn. Its label allows no more than ${max || 'a set number'} in a row before a fungicide of another group. Recorded on a ${visitOf(svc)}. Plan a different group next.`,
  [FIPRONIL_TYPE]: (_name, { high, low }, svc) => `Taurus, Termidor and Navigator count together. This home has had ${low} at 0.03% and ${high} at 0.06% this year, with this visit. The label allows 4 a year at 0.03%, and fewer when a 0.06% mix was used. Recorded on a ${visitOf(svc)}. Check the record, and use another product until January.`,
  [NEONIC_TYPE]: (_name, f, svc) => `${f.message} Recorded on a ${visitOf(svc)}. Check the amounts entered, and use another product until January.`,
  [GRASS_TYPE]: (name, f, svc) => `${name} was recorded on a ${visitOf(svc)}, and the grass on file is ${f.grass}. ${f.message} Check the grass on file, and look at the lawn if it is right.`,
};

module.exports = {
  approvedHighRates,
  HIGH_RATE_TYPE, FIPRONIL_TYPE, NEONIC_TYPE, GRASS_TYPE,
  yearlySumFindings, bermudaRateFindings, savedRuleFindings, notAlreadyRung, oneEach, WHY, ACTION, DETAIL,
};
