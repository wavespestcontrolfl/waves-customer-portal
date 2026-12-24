'use strict';

/**
 * A technician may give a discount that is on the Discounts list, and nothing else
 * (owner 2026-12-24, GATE_TECH_ESTIMATE_DISCOUNTS).
 *
 * The browser names a discount by its key only. The type, amount and label always come
 * from the `discounts` row read here, so a technician can never send an amount. The
 * engine refuses every other operator adjustment on a technician's estimate
 * (operator-price-adjustments.js); it accepts this one because the object was made in
 * this file. `approved` holds the objects themselves, so no posted JSON can match.
 */

const { attachDiscountCatalogClassification } = require('../discount-catalog-classifier');

const approved = new WeakSet();
const FIXED_AMOUNT_TYPES = { percentage: 'PERCENT', fixed_amount: 'FIXED' };

function refuse(message, code, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, status: statusCode, code, failClosed: true });
}

function isApprovedCatalogDiscount(value) {
  return Boolean(value) && typeof value === 'object' && approved.has(value);
}

// A set price on the list: active, shown in estimates, not a "custom" row, not an amount typed at the time.
function isTechDiscountRow(row) {
  const amount = Number(row.amount);
  const type = FIXED_AMOUNT_TYPES[String(row.discount_type || '').toLowerCase()];
  return row.estimatorManualEligible === true
    && row.customTemplate !== true
    && Boolean(type)
    && amount > 0
    && (type !== 'PERCENT' || amount < 100);
}

async function listTechDiscounts(database) {
  const rows = await database('discounts').orderBy('sort_order', 'asc');
  return rows.map(attachDiscountCatalogClassification).filter(isTechDiscountRow).map((row) => ({
    id: row.id,
    discount_key: row.discount_key,
    name: row.name,
    discount_type: row.discount_type,
    amount: Number(row.amount),
    sort_order: row.sort_order ?? null,
    estimatorManualEligible: true,
    catalogCategory: row.catalogCategory,
    supportedManualTypes: row.supportedManualTypes,
  }));
}

async function resolveCatalogDiscount(database, key, { byTechnician = true } = {}) {
  if (key === undefined || key === null || key === '') return null;
  if (typeof key !== 'string') throw refuse('Pick a discount from the list.', 'CATALOG_DISCOUNT_INVALID');
  if (byTechnician && !require('../../config/feature-gates').techEstimateDiscountsLive()) {
    throw refuse('Only the office can give a discount right now.', 'TECH_DISCOUNTS_OFF', 403);
  }
  const raw = await database('discounts').where({ discount_key: key }).first();
  const row = raw ? attachDiscountCatalogClassification(raw) : null;
  if (!row || !isTechDiscountRow(row)) {
    throw refuse('That discount is not on the list any more. Pick another one.', 'CATALOG_DISCOUNT_UNAVAILABLE');
  }
  const discount = {
    source: 'catalog_preset',
    presetId: row.id,
    presetKey: row.discount_key,
    catalogName: row.name,
    catalogCategory: row.catalogCategory,
    type: FIXED_AMOUNT_TYPES[String(row.discount_type).toLowerCase()],
    value: Number(row.amount),
    label: row.name,
    eligibility: row.eligibility,
    stack: row.stack_group || row.stack || null,
    warnings: row.warnings || [],
  };
  approved.add(discount);
  return discount;
}

/**
 * Save path: the discounts already on the estimate, then the one picked from the list. Puts the discount named by `estimateData.catalogDiscountKey` on the engine input, and
 * writes it into the saved form fields so the estimate reopens with it. The key itself is not kept.
 */
async function applySavedDiscounts(v1Input, estimateData, operatorAdjustmentsAllowed, { database, replaySavedPricingKnobs }) {
  require('./operator-price-adjustments').applyAllowedOperatorReplayDiscounts(v1Input, estimateData, operatorAdjustmentsAllowed);
  const key = estimateData.catalogDiscountKey;
  if (key === undefined) return;
  delete estimateData.catalogDiscountKey;
  if (replaySavedPricingKnobs === true) return;
  const discount = await resolveCatalogDiscount(database || require('../../models/db'), key, {
    byTechnician: operatorAdjustmentsAllowed === false,
  });
  if (!discount) return;
  v1Input.manualDiscount = discount;
  if (estimateData.inputs && typeof estimateData.inputs === 'object') {
    Object.assign(estimateData.inputs, {
      manualDiscountPreset: discount.presetKey,
      manualDiscountType: discount.type,
      manualDiscountValue: String(discount.value),
      manualDiscountLabel: discount.label,
    });
  }
}

module.exports = {
  isApprovedCatalogDiscount,
  listTechDiscounts,
  resolveCatalogDiscount,
  applySavedDiscounts,
};
