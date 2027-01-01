'use strict';

/**
 * What the office is told when products are added to or corrected on a finished visit (visit-late-products.js): the alerts a completion
 * raises for the same products, through the same writers, judged on the VISIT's day. Office only, and nothing here stops a save.
 */
const db = require('../models/db');
const office = require('./completion-office-findings');
const { dateOnlyString } = require('../utils/date-only');
const { parseETDateTime } = require('../utils/datetime-et');
const { amountToPounds } = require('./nutrient-ledger');

const completion = () => require('./complete-scheduled-service');

async function stockAlerts({ svc, record }, changes) {
  const deductions = changes.map(({ deduction }) => deduction).filter(Boolean);
  await completion().notifyOfficeOfStockShortfalls({ svc, record: { ...record, structured_notes: { inventoryDeductions: deductions } } });
}

// One dispatch alert for each ingredient a visit takes over its yearly limit, as the completion raises it.
async function sharedLimitAlerts(svc, product, blocks) {
  const { createAlert } = require('./dispatch-alerts');
  for (const limit of blocks.filter((block) => block.type === 'annual_max_rate' && block.matchType === 'active_ingredient')) {
    const raised = await db('dispatch_alerts').where({ type: 'application_limit', job_id: svc.id }).whereRaw("payload->>'active_ingredient' = ?", [limit.matchValue]).first('id');
    if (!raised) {
      await createAlert({
        type: 'application_limit', severity: 'critical', techId: svc.technician_id, jobId: svc.id,
        payload: { limit_type: limit.type, active_ingredient: limit.matchValue, product_name: product.product_name, current: limit.current, max: limit.max, message: limit.message },
      });
    }
  }
}

// The yearly amounts each saved product counts toward.
async function yearlyFindings({ svc, record }, saved, limits) {
  const LimitChecker = require('./application-limits');
  const { extractYearlySumAdvisoryLines } = require('./yearly-chemical-sum-warnings');
  const day = parseETDateTime(`${dateOnlyString(record.service_date)}T12:00`);
  const opts = { ...completion().closeoutLimitOpts(svc, record), lawnReads: new Map() };
  const found = [];
  for (const product of saved) {
    const { blocks, warnings } = await LimitChecker.checkLimits(svc.customer_id, product.product_id, day, db, opts);
    await sharedLimitAlerts(svc, product, blocks);
    found.push(...office.yearlySumFindings(extractYearlySumAdvisoryLines(warnings), product.product_id));
  }
  found.push(...office.bermudaRateFindings(await require('./lawn-bermuda-removal').rateAdvisories(db, svc.id, saved.map((row) => row.product_id))));
  return office.notAlreadyRung(found, limits);
}

// The lawn's nitrogen for the year, this visit's saved products in it, against the limit its plan reads.
async function nitrogenBlocks(svc, record, saved) {
  const ids = saved.map((row) => row.product_id);
  const feeds = await db('products_catalog').whereIn('id', ids).where('analysis_n', '>', 0).select('id', 'name');
  const rows = await db('property_nutrient_ledger').where({ service_record_id: record.id }).select('product_id', 'n_applied_per_1000', 'lawn_sqft');
  // A corrected line keeps the analysis it was recorded with, whatever the catalog says now.
  if (!feeds.length && !rows.some((row) => ids.includes(row.product_id) && Number(row.n_applied_per_1000) > 0)) return [];
  const named = (row) => feeds.find((feed) => feed.id === row.product_id)?.name;
  const uncounted = saved.filter((row) => named(row) && amountToPounds(row.total_amount, row.amount_unit) == null).map(named);
  const { propertyGate } = await require('./waveguard-plan-engine').buildPlanForService(svc.id, { db });
  const { used = 0, limit = 0 } = propertyGate?.annualN || {};
  const added = require('./nutrient-ledger').summarizeLedgerRows(rows, null, { lawnSqft: propertyGate?.profileLawnSqft }).nApplied;
  return [
    ...(limit > 0 && added > 0 && used > limit ? [{
      code: 'actual_annual_n_budget_exceeded', pounds: { added: added.toFixed(2), total: Number(used).toFixed(2), limit },
      message: `Applied products add ${added.toFixed(2)} lb N/1k (${Number(used).toFixed(2)} of ${limit} lb N/1k for the year).`,
    }] : []),
    ...(uncounted.length ? [{ code: 'unquantified_liquid_nitrogen', message: `${uncounted.join(', ')} was applied in an amount the nutrient ledger can't convert to lb N/1k.` }] : []),
  ];
}

async function ruleAlerts({ svc: visit, record, line }, changes, findings) {
  // The lawn or home it was applied at, as recorded: the appointment may name another one since.
  const treated = await db('property_application_history').where({ service_record_id: record.id }).whereNotNull('property_id').first('property_id');
  const svc = { ...visit, ...treated };
  const { notifyOfficeOfLimitFindings, notifyOfficeOfRuleFindings, recordedProductLimitFindings } = completion();
  const saved = changes.map((change) => change.saved).filter((row) => row?.product_id);
  const limits = [...findings, ...await recordedProductLimitFindings({ svc, record, addOnRows: saved.some((row) => row.area_addon_key) || undefined })];
  await notifyOfficeOfLimitFindings({ svc, record, findings: limits });
  const nLimit = { advisory: true, blocks: line === 'lawn' ? await nitrogenBlocks(svc, record, saved) : [] };
  await notifyOfficeOfRuleFindings({ svc, record, saved: { nLimit }, yearlyFindings: await yearlyFindings({ svc, record }, saved, limits) });
}

module.exports = { stockAlerts, ruleAlerts };
