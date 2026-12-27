'use strict';

/**
 * Product findings of a finished visit that only the office hears of (owner 2026-12-26: "i just want an admin notification, thats
 * it"): a yearly amount over its maximum, the bermuda removal product over its yearly label rate, a product recorded during a local
 * ban, and the lawn's yearly nitrogen. complete-scheduled-service.js notifyOfficeOfLimitFindings raises them with the count and
 * interval findings; the words for each kind are here. Over a limit only: an amount AT its maximum is allowed.
 */
const YEARLY_SUM_TYPE = 'yearly_chemical_sum';
const BERMUDA_RATE_TYPE = 'bermuda_yearly_rate';
const BAN_TYPE = 'product_ban';
const NITROGEN_TYPE = 'yearly_nitrogen';

const BANNED_NUTRIENT = { actual_nitrogen_blackout: 'nitrogen', actual_phosphorus_blackout: 'phosphorus' };
const visitOf = (svc) => `${svc.service_type || 'lawn'} visit`;

// `dedupeId`: the alert is the shared total's, so two products of one family on a visit ring once, whichever is read first.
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

// A product whose own yearly rate already rings on this visit does not ring again for the yearly amount.
function notAlreadyRung(yearly, limitFindings) {
  const rung = new Set(limitFindings.filter((finding) => finding.limitType === 'annual_max_rate').map((finding) => finding.productId));
  return yearly.filter((finding) => !rung.has(finding.productId));
}

// From the records the completion saved. Only what was recorded as applied counts (the `actual_` lines, never the plan's own), and an
// admin who approved it at the closeout already knows.
const appliedBlocks = (saved) => (saved?.advisory && Array.isArray(saved.blocks) ? saved.blocks : [])
  .filter((block) => String(block?.code).startsWith('actual_'));

function savedRuleFindings({ blackout, nLimit }) {
  const bans = appliedBlocks(blackout);
  const nitrogen = appliedBlocks(nLimit)[0];
  return [
    bans.length && {
      code: 'product_ban_warning', limitType: BAN_TYPE,
      message: [...new Set(bans.map(({ code, message }) => (BANNED_NUTRIENT[code]
        ? `${message.split(';')[0]} on this date, and a product with ${BANNED_NUTRIENT[code]} was recorded.` : message)))].join(' '),
    },
    nitrogen && { code: 'yearly_nitrogen_warning', limitType: NITROGEN_TYPE, message: nitrogen.message, pounds: nitrogen.pounds || null },
  ].filter(Boolean);
}

// The yearly line without its screen words.
const plainSum = (message) => message.replace(/ — LIMIT REACHED/, '').replace(/ ?\(warning only\)/, '').replace(/ ?Warning only\.$/, '');

const WHY = {
  [YEARLY_SUM_TYPE]: (name) => `${name} is over its yearly maximum at this property.`,
  [BERMUDA_RATE_TYPE]: () => 'Recognition is over its yearly label maximum on this lawn.',
  [BAN_TYPE]: () => 'A product was recorded on a date when a local rule bans it.',
  [NITROGEN_TYPE]: () => 'This visit put the lawn over its nitrogen limit for the year.',
};
const ACTION = {
  [YEARLY_SUM_TYPE]: (name) => `review ${name} yearly amount`,
  [BERMUDA_RATE_TYPE]: () => 'review Recognition yearly amount',
  [BAN_TYPE]: () => 'review a product used during a ban',
  [NITROGEN_TYPE]: () => 'review yearly nitrogen on a lawn',
};
const DETAIL = {
  [YEARLY_SUM_TYPE]: (_name, f, svc) => `${plainSum(f.message)} Recorded on a ${visitOf(svc)}. Check the amounts entered, and fix any that are wrong.`,
  [BERMUDA_RATE_TYPE]: (_name, f, svc) => `Recognition adds up to ${Number(f.current).toFixed(3)} oz per 1,000 sq ft on this lawn this year. The label allows ${f.max}. Recorded on a ${visitOf(svc)}. Check the amounts entered, and fix any that are wrong.`,
  [BAN_TYPE]: (_name, f, svc) => `${f.message} Recorded on a ${visitOf(svc)}. Review it with the technician and report it if needed.`,
  [NITROGEN_TYPE]: (_name, { pounds }, svc) => `${pounds
    ? `This visit added ${pounds.added} lb of nitrogen per 1,000 sq ft, which makes ${pounds.total} for the year. The limit is ${pounds.limit}.`
    : 'This visit put the lawn over its nitrogen limit for the year.'} Recorded on a ${visitOf(svc)}. Check the amounts entered, and plan the next feeding around it.`,
};

module.exports = { yearlySumFindings, bermudaRateFindings, savedRuleFindings, notAlreadyRung, WHY, ACTION, DETAIL, YEARLY_SUM_TYPE, BERMUDA_RATE_TYPE, BAN_TYPE, NITROGEN_TYPE };
