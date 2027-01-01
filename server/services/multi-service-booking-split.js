/**
 * Multi-service separate-visits booking auto-split (Same-Driveway Tech Flow PR 2).
 * Dark behind GATE_MULTI_SERVICE_SEPARATE_VISITS ('off' | 'shadow' | 'true').
 * Never recomputes pricing: allocates the already-computed buildAppointmentPricing
 * total in integer cents (largest-remainder), asserts cent-for-cent parity inside
 * trx, and writes each one-time full-treatment sibling through createScheduledService.
 */
const logger = require('./logger');
const mistingRefill = require('./misting-refill');
const { isPackageFollowUpServiceKey } = require('./package-followup-booking');
const { isReService } = require('./re-service');
const { isAlwaysFreeServiceType, isConsultationServiceType } = require('./no-cost-visit-types');

const NON_SPLITTABLE_ADDON_RE = /(termite_bond|\bbond\b|guarantee|waveguard_membership|waveguard\s+(?:membership|plan|tier|enrollment|fee)|membership|setup_fee|setup fee|enrollment|onboarding|annual_prepay|^area_addon_|wdo_inspection|inspect(?:ion)?|general_appointment|placeholder|assessment|consultation|estimate|monitor|audit|sample|certificate)/i;
const toCents = (dollars) => Math.round((Number(dollars) || 0) * 100);
const fromCents = (cents) => Math.round(cents) / 100;
const posInt = (v) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };
const isPercentDiscount = (d) => Boolean(d && (d.discountType === 'percentage' || d.discountType === 'variable_percentage'));

function isTreatmentProfile(profile) {
  if (!profile) return true;
  if (profile.completionMode !== 'service_report') return false;
  if (profile.projectBacked || profile.specialProject || profile.requiresProject) return false;
  if (profile.createsServiceRecord === false || profile.category === 'inspection') return false;
  if (NON_SPLITTABLE_ADDON_RE.test(String(profile.findingsType || '')) || NON_SPLITTABLE_ADDON_RE.test(String(profile.projectType || ''))) return false;
  return true;
}

function isNonTreatmentText(key, name, category = '') {
  if (NON_SPLITTABLE_ADDON_RE.test(key) || NON_SPLITTABLE_ADDON_RE.test(name) || NON_SPLITTABLE_ADDON_RE.test(category)) return true;
  if (isAlwaysFreeServiceType(key) || isAlwaysFreeServiceType(name) || isConsultationServiceType(key) || isConsultationServiceType(name)) return true;
  if (isReService({ serviceKey: key, serviceName: name, serviceType: name })) return true;
  return Boolean(key && (mistingRefill.isRefillKey(key) || isPackageFollowUpServiceKey(key)));
}

function isLiveTreatmentCatalogRow(row, profile = null) {
  if (!row || row.is_active === false || row.is_archived === true) return false;
  if (!(Number(row.default_duration_minutes) > 0)) return false;
  const key = String(row.service_key || '').trim();
  const name = String(row.name || '').trim();
  if (!key && !name) return false;
  if (isNonTreatmentText(key, name, String(row.category || '').trim())) return false;
  return isTreatmentProfile(profile);
}

function isSplittableTreatmentAddon(line, catalogRow = undefined, profile = null) {
  const key = String(line?.serviceKey || line?.service_key_snapshot || '').trim();
  const name = String(line?.serviceName || line?.service_name || '').trim();
  if (!key && !name) return false;
  if (isNonTreatmentText(key, name, String(line?.serviceCategory || '').trim())) return false;
  if (catalogRow !== undefined && !isLiveTreatmentCatalogRow(catalogRow, profile)) return false;
  return isTreatmentProfile(profile);
}

function allocateLargestRemainder(totalCents, caps) {
  const result = caps.map(() => 0);
  const totalWeight = caps.reduce((sum, w) => sum + Math.max(0, w), 0);
  if (!(totalCents > 0) || !(totalWeight > 0)) return result;

  const target = Math.min(totalCents, totalWeight);
  const remainders = [];
  let assigned = 0;
  for (let i = 0; i < caps.length; i += 1) {
    const cap = Math.max(0, caps[i]);
    if (cap === 0) { remainders.push({ i, rem: -1 }); continue; }
    const exact = (target * cap) / totalWeight;
    const floorVal = Math.min(cap, Math.floor(exact));
    result[i] = floorVal;
    assigned += floorVal;
    remainders.push({ i, rem: exact - floorVal });
  }
  remainders.sort((a, b) => b.rem - a.rem || a.i - b.i);
  let left = target - assigned;
  for (const item of remainders) {
    if (left <= 0) break;
    if (result[item.i] < caps[item.i]) { result[item.i] += 1; left -= 1; }
  }
  return result;
}

function resolveAppointmentCreditCents({ pricing, netCentsList, totalApptDiscountCents, isPercentExcluded }) {
  if (!(totalApptDiscountCents > 0)) return netCentsList.map(() => 0);
  const stackedShares = [
    toCents(pricing.primaryAppointmentCreditDollars || 0),
    ...pricing.addonLines.map((line) => toCents(line.appointmentCreditDollars || 0)),
  ];
  const stackedSum = stackedShares.reduce((sum, c) => sum + c, 0);
  if (stackedSum === totalApptDiscountCents && stackedShares.every((c, i) => c >= 0 && c <= netCentsList[i])) {
    return stackedShares;
  }
  const apptDisc = pricing.appointmentDiscount;
  const isPct = isPercentDiscount(apptDisc);
  const keyFilter = apptDisc?.serviceKeyFilter || null;
  const catFilter = apptDisc?.serviceCategoryFilter || null;
  const meta = [
    { key: pricing.primaryServiceKey || null, cat: pricing.primaryServiceCategory || null },
    ...pricing.addonLines.map((l) => ({ key: l.serviceKey || null, cat: l.serviceCategory || null })),
  ];
  const eligibleCaps = netCentsList.map((net, i) => {
    if (!(net > 0)) return 0;
    if (keyFilter && meta[i].key !== keyFilter) return 0;
    if (catFilter && meta[i].cat !== catFilter) return 0;
    if (isPct && typeof isPercentExcluded === 'function' && isPercentExcluded(meta[i].key)) return 0;
    return net;
  });
  return allocateLargestRemainder(totalApptDiscountCents, eligibleCaps);
}

function resolveSplitDurations({ bookedDurationMinutes, primaryCatalog, addons, catalogById }) {
  const siblingDurations = addons.map((addon) => {
    const cat = catalogById?.get(String(addon.serviceId || ''));
    return posInt(addon.estimatedDuration) || posInt(cat?.default_duration_minutes) || 60;
  });
  const sibSum = siblingDurations.reduce((sum, d) => sum + d, 0);
  const booked = posInt(bookedDurationMinutes);
  const exceedsBooked = Boolean(booked && booked <= sibSum);
  const primaryDuration = booked && booked > sibSum ? booked - sibSum : (posInt(primaryCatalog?.default_duration_minutes) || 60);
  return { primaryDuration, siblingDurations, exceedsBooked };
}

function allocateSplitBookingCents({
  pricing, isPercentExcluded = null, bookedDurationMinutes = null, primaryCatalog = null, catalogById = null,
}) {
  const addons = Array.isArray(pricing?.addonLines) ? pricing.addonLines : [];
  const primaryNetCents = toCents(pricing.primaryNet);
  const netCentsList = [primaryNetCents, ...addons.map((a) => toCents(a.price))];
  const targetTotalCents = toCents(pricing.finalPrice);
  const totalApptDiscountCents = toCents(pricing.appointmentDiscount?.discountDollars || 0);
  const apptCredits = resolveAppointmentCreditCents({
    pricing, netCentsList, totalApptDiscountCents, isPercentExcluded,
  });

  const primaryPriceCents = Math.max(0, primaryNetCents - apptCredits[0]);
  const { primaryDuration, siblingDurations } = resolveSplitDurations({
    bookedDurationMinutes, primaryCatalog, addons, catalogById,
  });
  const siblings = addons.map((addon, idx) => ({
    addon,
    baseCents: toCents(addon.base),
    netCents: netCentsList[idx + 1],
    appointmentCreditCents: apptCredits[idx + 1],
    estimatedPriceCents: Math.max(0, netCentsList[idx + 1] - apptCredits[idx + 1]),
    durationMinutes: siblingDurations[idx],
  }));

  const allocatedSumCents = primaryPriceCents + siblings.reduce((sum, s) => sum + s.estimatedPriceCents, 0);
  if (allocatedSumCents !== targetTotalCents) {
    throw Object.assign(
      new Error(`Multi-service split cent parity failed: allocated ${allocatedSumCents} !== target ${targetTotalCents}`),
      { code: 'MULTI_SERVICE_SPLIT_SUM_MISMATCH' },
    );
  }
  return {
    targetTotalCents,
    primary: {
      baseCents: pricing.primaryBase != null ? toCents(pricing.primaryBase) : null,
      netCents: primaryNetCents,
      appointmentCreditCents: apptCredits[0],
      estimatedPriceCents: primaryPriceCents,
      durationMinutes: primaryDuration,
    },
    siblings,
    appointmentDiscountMeta: pricing.appointmentDiscount || null,
  };
}

function addonBailReason(addons, { isRecurring, addonRecursAfterAnchor, catalogById, profileById }) {
  for (const addon of addons) {
    if (isRecurring) {
      const recurs = typeof addonRecursAfterAnchor === 'function'
        ? addonRecursAfterAnchor(addon)
        : addon.recurringPattern !== 'one_time';
      if (recurs) return 'recurring_addon_present';
    } else if (addon.recurringPattern && addon.recurringPattern !== 'one_time') {
      return 'recurring_addon_present';
    }
    const idKey = String(addon.serviceId || '');
    const catRow = catalogById ? (catalogById.get(idKey) || null) : undefined;
    const profile = profileById ? (profileById.get(idKey) || null) : null;
    if (!isSplittableTreatmentAddon(addon, catRow, profile)) return 'non_treatment_addon_present';
    if (addon.base == null || addon.price == null) return 'blank_priced_addon';
    if (!(Number(addon.base) > 0) || !(Number(addon.price) > 0)) return 'zero_priced_line';
  }
  return null;
}

function hasLinePercentWithApptDiscount(pricing) {
  if (!pricing?.appointmentDiscount) return false;
  if (isPercentDiscount(pricing.primaryDiscount)) return true;
  return (Array.isArray(pricing.addonLines) ? pricing.addonLines : []).some((a) => isPercentDiscount(a.discount));
}

function bailReasonForBooking(ctx) {
  const addons = Array.isArray(ctx.pricing?.addonLines) ? ctx.pricing.addonLines : [];
  const durationCheck = addons.length ? resolveSplitDurations({
    bookedDurationMinutes: ctx.bookedDurationMinutes, primaryCatalog: ctx.primaryCatalog, addons, catalogById: ctx.catalogById,
  }) : { exceedsBooked: false };
  const checks = [
    [!addons.length, 'no_addons'],
    [Boolean(ctx.memberSeriesCovered), 'member_series_covered'],
    [Boolean(ctx.reqBody?.sendCardOnFileLink || ctx.reqBody?.collectCardInPerson), 'card_on_file_link'],
    [ctx.windowStart !== undefined && !ctx.windowStart, 'missing_driveway_identity'],
    [Boolean(ctx.approvedBooking), 'approved_booking'],
    [Boolean(ctx.prepaid), 'manual_prepaid'],
    [Boolean(ctx.linkedEstimateId), 'linked_estimate'],
    [Boolean(ctx.resolvedIsCallback || ctx.zeroCallbackPrice), 'callback_or_reservice'],
    [Array.isArray(ctx.boosterMonths) && ctx.boosterMonths.length > 0, 'has_boosters'],
    [Boolean(ctx.hasWdoLine), 'wdo_booking'],
    [Boolean(ctx.primaryServiceKey && isPackageFollowUpServiceKey(ctx.primaryServiceKey)), 'package_followup'],
    [Boolean(ctx.catalogById && !isLiveTreatmentCatalogRow(ctx.primaryCatalog, ctx.primaryProfile || null)), 'non_treatment_primary'],
    [Boolean(ctx.hasActiveInspectionCredit), 'active_inspection_credit'],
    [Boolean(ctx.splitInstallment || ctx.billingTerm === 'prepay_annual'), 'special_billing_term'],
    [Boolean(ctx.isRecurring && ctx.pricing.appointmentDiscount), 'recurring_with_appointment_discount'],
    [hasLinePercentWithApptDiscount(ctx.pricing), 'line_pct_with_appt_discount'],
    [durationCheck.exceedsBooked, 'duration_exceeds_booked'],
    [ctx.pricing.primaryBase == null || ctx.pricing.primaryNet == null, 'blank_priced_primary'],
    [!(Number(ctx.pricing.primaryBase) > 0) || !(Number(ctx.pricing.primaryNet) > 0), 'zero_priced_line'],
  ];
  const hit = checks.find(([cond]) => cond);
  return hit ? hit[1] : addonBailReason(addons, ctx);
}

function planMultiServiceBookingSplit(ctx) {
  const mode = ctx?.mode || 'off';
  if (mode === 'off') return { action: 'legacy', reason: 'gate_off' };
  const bail = bailReasonForBooking(ctx);
  if (bail) return { action: 'legacy', reason: bail };
  let plan;
  try {
    plan = allocateSplitBookingCents(ctx);
  } catch (err) {
    if (mode === 'shadow') {
      logger.warn(`[multi-service-split] shadow allocation_error customer=${ctx.customerId || 'unknown'}: ${err.message}`);
      return { action: 'legacy', reason: 'shadow_allocation_error' };
    }
    throw err;
  }
  const hasZeroAllocated = !(plan.primary.estimatedPriceCents > 0) || plan.siblings.some((s) => !(s.estimatedPriceCents > 0));
  if (hasZeroAllocated) return { action: 'legacy', reason: 'zero_priced_line' };
  if (mode === 'shadow') return { action: 'shadow', plan, primaryServiceKey: ctx.primaryServiceKey || 'unknown' };
  return { action: 'split', plan };
}

function stampAllocatedAppointmentDiscount(target, creditCents, meta, cols) {
  const clearKeys = [
    'discount_id', 'discount_name', 'discount_type', 'discount_amount', 'discount_dollars',
    'discount_service_key_filter', 'discount_service_category_filter', 'discount_max_dollars',
  ];
  for (const k of clearKeys) delete target[k];
  if (!(creditCents > 0) || !meta) return;
  if (cols.discount_id && meta.discountId) target.discount_id = meta.discountId;
  if (cols.discount_name && meta.discountName) target.discount_name = String(meta.discountName).slice(0, 200);
  if (cols.discount_type) target.discount_type = 'fixed_amount';
  if (cols.discount_amount) target.discount_amount = fromCents(creditCents);
  if (cols.discount_dollars) target.discount_dollars = fromCents(creditCents);
  if (cols.discount_service_key_filter) target.discount_service_key_filter = null;
  if (cols.discount_service_category_filter) target.discount_service_category_filter = null;
  if (cols.discount_max_dollars) target.discount_max_dollars = null;
}

function singleLineCapSnapshot(discount) {
  return { line: { id: discount?.discountId ?? null, cap: discount?.maxDiscountDollars ?? null }, addons: {} };
}

function applySplitBookingPrimary(insertData, plan, cols, { primaryDiscount = null, stampPricingRegimeMarker = null, discountStackingEnabled = false } = {}) {
  if (cols.estimated_price) insertData.estimated_price = fromCents(plan.primary.estimatedPriceCents);
  if (plan.primary.durationMinutes > 0) insertData.estimated_duration_minutes = plan.primary.durationMinutes;
  stampAllocatedAppointmentDiscount(insertData, plan.primary.appointmentCreditCents, plan.appointmentDiscountMeta, cols);
  if (discountStackingEnabled && typeof stampPricingRegimeMarker === 'function') {
    stampPricingRegimeMarker(insertData, cols, singleLineCapSnapshot(primaryDiscount));
  }
}

function stampSiblingLineDiscount(target, discount, cols) {
  if (!discount) return;
  if (cols.line_discount_id && discount.discountId) target.line_discount_id = discount.discountId;
  if (cols.line_discount_name && discount.discountName) target.line_discount_name = String(discount.discountName).slice(0, 200);
  if (cols.line_discount_type && discount.discountType) target.line_discount_type = String(discount.discountType).slice(0, 30);
  if (cols.line_discount_amount && discount.discountAmount != null) target.line_discount_amount = Number(discount.discountAmount);
  if (cols.line_discount_dollars && discount.discountDollars != null) target.line_discount_dollars = Number(discount.discountDollars);
}

function stampSiblingOptionalFields(target, { primaryRow, addon, estimatedPriceCents, cols, baseInsert }) {
  const entries = [
    ['property_id', !target.property_id ? primaryRow.property_id : null],
    ['service_id', addon.serviceId],
    ['service_key_snapshot', addon.serviceKey || null, true],
    ['service_category_snapshot', addon.serviceCategory || null, true],
    ['estimated_price', fromCents(estimatedPriceCents), true],
    ['primary_line_price', addon.base != null ? addon.base : undefined, true],
    ['urgency', baseInsert.urgency],
    ['internal_notes', baseInsert.internal_notes],
    ['customer_asked_time', baseInsert.customer_asked_time === true ? true : null],
    ['create_invoice_on_complete', baseInsert.create_invoice_on_complete, true],
    // Who pays is one answer for the whole booking.
    ['payer_id', baseInsert.payer_id],
    ['self_pay_override', baseInsert.self_pay_override],
  ];
  for (const [col, val, allowFalsy] of entries) {
    if (!cols[col]) continue;
    if (allowFalsy ? val !== undefined : Boolean(val)) target[col] = val;
  }
}

function buildSplitSiblingInsert({
  primaryRow, siblingPlan, cols, baseInsert, appointmentDiscountMeta,
  stampPricingRegimeMarker, stampTermiteBaitPctExclusion, discountStackingEnabled, copyStampedServiceAddressFields,
}) {
  const { addon, estimatedPriceCents, appointmentCreditCents, durationMinutes } = siblingPlan;
  const sibData = {
    customer_id: primaryRow.customer_id,
    technician_id: primaryRow.technician_id,
    scheduled_date: baseInsert.scheduled_date,
    window_start: primaryRow.window_start || baseInsert.window_start || null,
    window_end: primaryRow.window_end || baseInsert.window_end || null,
    service_type: addon.serviceName,
    status: 'pending',
    time_window: baseInsert.time_window || null,
    zone: baseInsert.zone || null,
    estimated_duration_minutes: durationMinutes || 60,
    notes: baseInsert.notes || null,
    is_recurring: false,
    recurring_pattern: null,
  };
  if (typeof copyStampedServiceAddressFields === 'function') copyStampedServiceAddressFields(sibData, primaryRow, cols);
  stampSiblingOptionalFields(sibData, { primaryRow, addon, estimatedPriceCents, cols, baseInsert });
  stampSiblingLineDiscount(sibData, addon.discount, cols);
  stampAllocatedAppointmentDiscount(sibData, appointmentCreditCents, appointmentDiscountMeta, cols);
  if (discountStackingEnabled && typeof stampPricingRegimeMarker === 'function') {
    stampPricingRegimeMarker(sibData, cols, singleLineCapSnapshot(addon.discount));
  }
  if (typeof stampTermiteBaitPctExclusion === 'function') stampTermiteBaitPctExclusion(sibData, cols, true);
  return sibData;
}

async function insertSplitBookingSiblingsInTx({
  trx, primaryRow, plan, cols, baseInsert, reqAdminUserId = null, scheduledDate,
  createScheduledService, copyStampedServiceAddressFields, stampPricingRegimeMarker,
  stampTermiteBaitPctExclusion, discountStackingEnabled,
}) {
  const inserted = [];
  for (const siblingPlan of plan.siblings) {
    const sibInsert = buildSplitSiblingInsert({
      primaryRow, siblingPlan, cols, baseInsert, appointmentDiscountMeta: plan.appointmentDiscountMeta,
      stampPricingRegimeMarker, stampTermiteBaitPctExclusion, discountStackingEnabled, copyStampedServiceAddressFields,
    });
    const sibRow = await createScheduledService({ trx, insertData: sibInsert, cols, source: { sourceAction: 'admin_manual' } });
    inserted.push({
      id: sibRow.id, date: scheduledDate, confirmation: false,
      serviceType: sibRow.service_type || siblingPlan.addon.serviceName,
      estimatedPrice: fromCents(siblingPlan.estimatedPriceCents), splitSibling: true, row: sibRow,
    });
  }
  const persistedPrimaryCents = toCents(primaryRow.estimated_price);
  const persistedSiblingsCents = inserted.reduce((sum, s) => sum + toCents(s.row?.estimated_price), 0);
  if (persistedPrimaryCents + persistedSiblingsCents !== plan.targetTotalCents) {
    throw Object.assign(
      new Error(`Persisted split booking sum ${persistedPrimaryCents + persistedSiblingsCents} !== ${plan.targetTotalCents}`),
      { code: 'MULTI_SERVICE_SPLIT_SUM_MISMATCH' },
    );
  }
  const allIds = [primaryRow.id, ...inserted.map((s) => s.id)];
  const centsList = [plan.primary.estimatedPriceCents, ...plan.siblings.map((s) => s.estimatedPriceCents)];
  await trx('activity_log').insert({
    admin_user_id: reqAdminUserId || null,
    customer_id: primaryRow.customer_id,
    action: 'multi_service_booking_split',
    description: `Split multi-service booking into ${allIds.length} visits (${allIds.join(', ')}); cents=${JSON.stringify(centsList)}, target=${plan.targetTotalCents}`,
  });
  return inserted.map(({ row: _row, ...summary }) => summary);
}

async function loadCatalogAndProfiles(db, serviceRecord, addons) {
  const ids = [serviceRecord?.id, ...addons.map((a) => a.serviceId)].filter(Boolean);
  const catalogById = new Map();
  const profileById = new Map();
  if (!ids.length) return { catalogById, profileById };
  const rows = await db('services').whereIn('id', ids)
    .select('id', 'service_key', 'name', 'category', 'default_duration_minutes', 'is_active', 'is_archived');
  const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');
  for (const r of rows) {
    const idKey = String(r.id);
    catalogById.set(idKey, r);
    const prof = await resolveCompletionProfileForScheduledService(
      { service_id: r.id, service_key_snapshot: r.service_key, service_type: r.name }, db, { strict: true },
    );
    profileById.set(idKey, prof);
  }
  return { catalogById, profileById };
}

async function evaluateShadowInspectionCredit(ctx, decision) {
  if (decision.action !== 'shadow') return decision;
  try {
    const offerAmt = await require('./inspection-credit').projectRedeemableOfferAmount(ctx.customerId, { dbh: ctx.db, includePaused: true });
    if (Number(offerAmt) > 0) return { action: 'legacy', reason: 'active_inspection_credit' };
  } catch (err) {
    logger.warn(`[multi-service-split] shadow credit_check_failed customer=${ctx.customerId || 'unknown'}: ${err?.message || err}`);
    return { action: 'legacy', reason: 'shadow_credit_check_failed' };
  }
  const { plan } = decision;
  logger.info(`[multi-service-split] shadow customer=${ctx.customerId || 'unknown'} primary=${decision.primaryServiceKey || 'unknown'} primaryCents=${plan.primary.estimatedPriceCents} siblingCents=[${plan.siblings.map((s) => s.estimatedPriceCents).join(',')}] targetCents=${plan.targetTotalCents}`);
  return decision;
}

function detectWdoBookingLine(ctx, addons) {
  return Boolean(
    ctx.pricing?.wdoTable || ctx.isWdoInspectionService?.(ctx.serviceRecord)
    || addons.some((a) => ctx.isWdoInspectionService?.({ service_key: a.serviceKey, name: a.serviceName })),
  );
}

async function resolveMultiServiceSplitDecision(ctx) {
  const mode = require('../config/feature-gates').multiServiceSeparateVisitsMode?.() || 'off';
  const addons = Array.isArray(ctx.pricing?.addonLines) ? ctx.pricing.addonLines : [];
  if (mode === 'off' || !addons.length) return { action: 'legacy', reason: mode === 'off' ? 'gate_off' : 'no_addons' };
  let loaded;
  try { loaded = await loadCatalogAndProfiles(ctx.db, ctx.serviceRecord, addons); } catch { return { action: 'legacy', reason: 'catalog_lookup_failed' }; }
  const { catalogById, profileById } = loaded;
  const primaryId = ctx.serviceRecord?.id ? String(ctx.serviceRecord.id) : null;
  const decision = planMultiServiceBookingSplit({
    ...ctx, mode, catalogById, profileById,
    hasWdoLine: detectWdoBookingLine(ctx, addons),
    primaryCatalog: primaryId ? (catalogById.get(primaryId) || null) : null,
    primaryProfile: primaryId ? (profileById.get(primaryId) || null) : null,
    billingTerm: ctx.reqBody?.billingTerm || null,
    splitInstallment: Boolean(ctx.reqBody?.splitInstallment),
  });
  return evaluateShadowInspectionCredit(ctx, decision);
}

async function guardSplitAgainstInspectionCreditInTx(trx, customerId, splitDecision) {
  if (splitDecision?.action !== 'split') return splitDecision;
  const InspectionCredit = require('./inspection-credit');
  await InspectionCredit.lockInspectionCreditCustomer(trx, customerId);
  const offerAmt = await InspectionCredit.projectRedeemableOfferAmount(customerId, { dbh: trx, includePaused: true });
  return Number(offerAmt) > 0 ? { action: 'legacy', reason: 'active_inspection_credit' } : splitDecision;
}

function applySplitBookingPrimaryIfActive(insertData, splitDecision, cols, pricing, { stampPricingRegimeMarker, discountStackingEnabled } = {}) {
  if (splitDecision?.action !== 'split') return splitDecision;
  if (!insertData?.property_id || !insertData?.technician_id || !insertData?.window_start) {
    return { action: 'legacy', reason: 'missing_driveway_identity' };
  }
  applySplitBookingPrimary(insertData, splitDecision.plan, cols, {
    primaryDiscount: pricing?.primaryDiscount || null, stampPricingRegimeMarker, discountStackingEnabled,
  });
  return splitDecision;
}

async function writeAddonsOrSplitSiblingsInTx({
  trx, svc, splitDecision, pricing, addonCols, cols, insertData, reqAdminUserId, scheduledDate,
  splitAppointments, insertScheduledServiceAddons, createScheduledService,
  copyStampedServiceAddressFields, stampPricingRegimeMarker, stampTermiteBaitPctExclusion, discountStackingEnabled,
}) {
  if (splitDecision?.action !== 'split') {
    await insertScheduledServiceAddons(trx, svc.id, pricing.addonLines, addonCols);
    return;
  }
  const inserted = await insertSplitBookingSiblingsInTx({
    trx, primaryRow: svc, plan: splitDecision.plan, cols, baseInsert: insertData, reqAdminUserId, scheduledDate,
    createScheduledService, copyStampedServiceAddressFields, stampPricingRegimeMarker,
    stampTermiteBaitPctExclusion, discountStackingEnabled,
  });
  splitAppointments.push(...inserted);
}

async function registerSplitReminders(AppointmentReminders, { splitAppointments, customerId, windowStart }) {
  for (const sib of Array.isArray(splitAppointments) ? splitAppointments : []) {
    try {
      await AppointmentReminders.registerAppointment(
        sib.id, customerId, `${sib.date}T${windowStart || '08:00'}`, sib.serviceType, 'admin_manual',
        { sendConfirmation: !!sib.confirmation, deferConfirmation: true, closeReminderWindows: !windowStart, fromCommittedRow: true },
      );
    } catch (e) { logger.error(`Split sibling reminder registration failed for ${sib.id}: ${e.message}`); }
    // After the save answers: the send never holds up the screen.
    setImmediate(() => require('./call-booking-prep').sendCallBookingPrep({ scheduledServiceId: sib.id }));
  }
}

/**
 * The confirmation texts of one save. New Appointment saves the services of one stop one after another and only the first
 * asks for the text, which names them all: so the first waits (`moreServicesComing`) and the last save sends it
 * (`confirmVisitId`, the first one's visit). A last save that never comes leaves it to the stranded-confirmation sweep.
 */
async function sendBookingConfirmations(AppointmentReminders, conn, createdAppointments, { customerId, moreServicesComing, confirmVisitId }) {
  const ids = moreServicesComing === true ? [] : createdAppointments.filter((appt) => appt.confirmation).map((appt) => appt.id);
  try {
    const first = confirmVisitId ? await conn('scheduled_services').where({ id: confirmVisitId, customer_id: customerId }).first('id') : null;
    if (first) ids.push(first.id);
  } catch (e) { logger.error(`Appointment confirmation lookup failed: ${e.message}`); }
  for (const id of ids) {
    try {
      await AppointmentReminders.sendConfirmation(id);
    } catch (e) { logger.error(`Appointment confirmation SMS failed for ${id}: ${e.message}`); }
  }
}

const splitAppointmentsResponseField = (splitAppointments) => (
  Array.isArray(splitAppointments) && splitAppointments.length ? { splitAppointments } : {}
);

module.exports = {
  isLiveTreatmentCatalogRow, isSplittableTreatmentAddon, allocateLargestRemainder, allocateSplitBookingCents,
  planMultiServiceBookingSplit, applySplitBookingPrimary, insertSplitBookingSiblingsInTx,
  resolveMultiServiceSplitDecision, guardSplitAgainstInspectionCreditInTx, applySplitBookingPrimaryIfActive,
  writeAddonsOrSplitSiblingsInTx, registerSplitReminders, sendBookingConfirmations, splitAppointmentsResponseField,
};
