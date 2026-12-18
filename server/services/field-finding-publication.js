'use strict';

// Gated customer publication, atomic send-time freeze, post-send takedown, next-morning
// 9 AM ET scheduling, and compliance send guards for yard-finding estimates (GATE_FIELD_FINDING_ESTIMATE_PHOTOS).
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { addETDays, etParts, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { isClosedHoliday } = require('./scheduling/holidays');
const { isWithinSendWindowET } = require('./messaging/send-window');
const { nanpNationalDigits } = require('../utils/phone');
const { addressKey, addressZip } = require('./misting-layout-validate');
const { normalizedEstimateStreet, normalizedStampedStreet } = require('./estimate-property-linkage');
const { resolveVisitPropertyScope, sameResolvedProperty, customerHasOnlyPrimaryPremises } = require('./service-report/visit-property-scope');
const { loadOwnedRecurringServiceKeys, ownershipKeysForRow } = require('./waveguard-existing-services');
const { resolveLeadPromotionalConsent, buildPhoneDripHandoff } = require('./new-lead-phone-sms-drip');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { CUSTOMER_STAGES, whereLiveCustomer } = require('./customer-stages');
const { mailboxPrefsWinbackBlock, emailSuppressionWinbackBlock } = require('./lead-followup-queue');
const { estimateEditVersion } = require('./admin-estimate-persistence');
const { FIELD_FINDING_SERVICES, FIELD_FINDING_OBSERVATIONS, cleanObservation, safeFieldFindingPhotoKey, signFieldFindingPhotoKey } = require('./field-finding-photo');

const BIG_6_HOLIDAY_KEYS = new Set(['new_years_day', 'memorial_day', 'independence_day', 'labor_day', 'thanksgiving', 'christmas']);
// Enabled in PR 2B alongside EstimateViewPage + EstimateProposalDocument fieldFindingPhoto renderers.
const CUSTOMER_PHOTO_RENDERER_READY = true;
const YARD_FINDING_SMS_KEYS = Object.freeze({ noPhoto: 'estimate_sent_yard_finding', withPhoto: 'estimate_sent_yard_finding_photo' });
const YARD_FINDING_SMS_KEY_SET = new Set(Object.values(YARD_FINDING_SMS_KEYS));
const YARD_FINDING_EMAIL_KEY = 'estimate.yard_finding_delivery';
const TERMINAL_HIDDEN_STATUSES = new Set(['expired', 'declined', 'voided', 'cancelled', 'archived']);
const SMS_CAP_EXCLUDED = ['failed', 'blocked', 'suppressed', 'cancelled', 'scheduled'];
const [FLORIDA_24H_SMS_CAP, HOURS_24_MS] = [3, 24 * 3600 * 1000];
const YARD_FINDING_PHRASES = Object.freeze({ lawn_care: 'lawn care needs', mosquito: 'mosquito control needs', rodent: 'exterior rodent control needs', termite: 'an exterior area to inspect', pest_control: 'exterior pest control needs', tree_shrub: 'tree and shrub care needs', other: 'an exterior yard care need' });

const parseJson = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const timeMs = (v) => (v ? new Date(v).getTime() : NaN);
const digitsOf = (p) => nanpNationalDigits(p) || String(p || '').replace(/\D/g, '').slice(-10);
const getFieldSpotFlag = (est) => { const d = parseJson(est?.estimate_data ?? est?.estimateData); return d?.fieldSpotFlag && typeof d.fieldSpotFlag === 'object' ? d.fieldSpotFlag : null; };
const isYardFindingEstimate = (est) => Boolean(est && typeof est === 'object' && (est.source === 'field_spot_flag' || getFieldSpotFlag(est)));
const findingPhraseFor = (flag) => YARD_FINDING_PHRASES[String(flag?.serviceKey || '').trim()] || YARD_FINDING_PHRASES.other;
const photoEligibleFromFlag = (flag) => Boolean(flag?.showPhotoToCustomer === true && flag.photoRemoved !== true && safeFieldFindingPhotoKey(flag.photoKey, flag.serviceId || null));
function sameHome(a, b) { const k = addressKey(a); if (!k || k !== addressKey(b)) return false; const [za, zb] = [addressZip(a), addressZip(b)]; return !za || !zb || za === zb; }
function matchesBoundScope(src, est) { return Boolean(src?.customerId && est?.customer_id && String(src.customerId) === String(est.customer_id) && src.address && est.address && sameHome(src.address, est.address)); }
function formatVisitWeekday(serviceDate) { const ymd = dateOnlyString(serviceDate); const noon = ymd ? parseETDateTime(`${ymd}T12:00:00`) : null; return noon && !Number.isNaN(noon.getTime()) ? new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'America/New_York' }).format(noon) : null; }
const formatVisitDayPhrase = (d) => { const w = formatVisitWeekday(d); return w ? `on ${w}` : 'recently'; };

const gateLive = () => featureGates.fieldFindingEstimatePhotosLive?.() === true;
const gateModeOf = () => featureGates.fieldFindingEstimatePhotosMode?.() || 'off';
function isPhotoApprovedForCustomer(estimate) {
  if (!gateLive()) return false;
  const data = parseJson(estimate?.estimate_data ?? estimate?.estimateData) || {};
  if (data.fieldSpotFlag?.photoRemoved === true || data.fieldFindingPhotoFrozen?.removed === true) return false;
  return photoEligibleFromFlag(data.fieldSpotFlag) && matchesBoundScope({ customerId: data.fieldSpotFlag.boundCustomerId, address: data.fieldSpotFlag.boundAddress }, estimate);
}
function yardFindingSmsSpec(estimate, { rendererReady = CUSTOMER_PHOTO_RENDERER_READY } = {}) {
  if (!isYardFindingEstimate(estimate) || !gateLive()) return null;
  const [flag, withPhoto] = [getFieldSpotFlag(estimate) || {}, rendererReady === true && isPhotoApprovedForCustomer(estimate)];
  return { key: withPhoto ? YARD_FINDING_SMS_KEYS.withPhoto : YARD_FINDING_SMS_KEYS.noPhoto, withPhoto, vars: { visit_day_phrase: formatVisitDayPhrase(flag.serviceDate), finding_phrase: findingPhraseFor(flag) } };
}
function yardFindingEmailVariables(estimate, { rendererReady = CUSTOMER_PHOTO_RENDERER_READY } = {}) {
  if (!isYardFindingEstimate(estimate) || !gateLive()) return null;
  const flag = getFieldSpotFlag(estimate) || {};
  return { visit_day_phrase: formatVisitDayPhrase(flag.serviceDate), yard_finding_summary: findingPhraseFor(flag), yard_finding_photo_note: rendererReady === true && isPhotoApprovedForCustomer(estimate) ? 'A photo from the visit is included inside your quote.' : '' };
}
function nextEligibleYardFindingSendAt(now = new Date()) {
  const cur = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  let ymd = etDateString(cur);
  if (etParts(cur).hour >= 8) ymd = etDateString(addETDays(parseETDateTime(`${ymd}T12:00:00`), 1));
  for (let i = 0; i < 14 && isClosedHoliday(ymd, BIG_6_HOLIDAY_KEYS); i += 1) ymd = etDateString(addETDays(parseETDateTime(`${ymd}T12:00:00`), 1));
  return parseETDateTime(`${ymd}T09:00:00`);
}
function buildFrozenPayload(flag, at, estimate) {
  if (!photoEligibleFromFlag(flag) || !matchesBoundScope({ customerId: flag.boundCustomerId, address: flag.boundAddress }, estimate)) return null;
  const serviceKey = FIELD_FINDING_SERVICES[flag.serviceKey] ? flag.serviceKey : 'other';
  const obs = cleanObservation(serviceKey, flag.observationKey);
  return { version: 1, photoId: flag.photoId || null, photoKey: safeFieldFindingPhotoKey(flag.photoKey, flag.serviceId || null), serviceId: flag.serviceId || null, serviceDate: dateOnlyString(flag.serviceDate), serviceKey, serviceLabel: flag.serviceLabel || FIELD_FINDING_SERVICES[serviceKey], observationKey: obs?.observationKey || null, observationLabel: obs?.observationLabel || null, customerId: estimate.customer_id, address: String(estimate.address).trim().slice(0, 240), deliveredAt: at };
}

async function freezeFieldFindingPhotoForEstimate(estimate, { deliveredAt, knex = db } = {}) {
  if (!estimate?.id || !Number.isFinite(timeMs(deliveredAt))) return 'skipped';
  const claimedApproved = photoEligibleFromFlag(parseJson(estimate.estimate_data)?.fieldSpotFlag);
  try {
    const at = new Date(deliveredAt).toISOString();
    return await knex.transaction(async (trx) => {
      await trx.raw("SET LOCAL lock_timeout = '5s'");
      const row = await trx('estimates').where({ id: estimate.id }).forUpdate().first('id', 'customer_id', 'address', 'estimate_data');
      if (!row) return 'skipped';
      const rowData = parseJson(row.estimate_data) || {};
      const existingAt = timeMs(rowData.fieldFindingPhotoFrozen?.deliveredAt);
      if (Number.isFinite(existingAt) && existingAt > timeMs(at)) return 'skipped';
      const frozen = claimedApproved && gateLive() ? buildFrozenPayload(rowData.fieldSpotFlag, at, row) : null;
      const nextData = { ...rowData };
      if (frozen) nextData.fieldFindingPhotoFrozen = frozen; else delete nextData.fieldFindingPhotoFrozen;
      await trx('estimates').where({ id: estimate.id }).update({ estimate_data: JSON.stringify(nextData) });
      return frozen ? 'frozen' : 'cleared';
    });
  } catch (err) {
    logger.warn(`[field-finding-photo] freeze skipped for estimate ${estimate.id}: ${err?.code || 'error'}`);
    return 'skipped';
  }
}

function applyObservationUpdate(flag, observationKey) {
  if (observationKey === undefined) return { ok: true, patch: {} };
  const obs = observationKey ? cleanObservation(flag.serviceKey, observationKey) : null;
  return (observationKey && !obs) ? { ok: false, error: 'Invalid observation preset for this service', code: 'INVALID_OBSERVATION' } : { ok: true, patch: { observationKey: obs?.observationKey || null, observationLabel: obs?.observationLabel || null } };
}
function resolveUpdatedFlag(flag, { showPhotoToCustomer, observationKey, removePhoto, actor, nowIso, row }) {
  const obsRes = applyObservationUpdate(flag, observationKey);
  if (!obsRes.ok) return obsRes;
  const next = { ...flag, ...obsRes.patch };
  if (removePhoto === true) return { next: { ...next, showPhotoToCustomer: false, photoRemoved: true, photoRemovedAt: nowIso, photoRemovedBy: actor || 'admin' }, frozenAction: 'remove' };
  if (showPhotoToCustomer === true) {
    const validKey = next.photoRemoved !== true && safeFieldFindingPhotoKey(next.photoKey, next.serviceId || null);
    if (!validKey || !row?.customer_id || !String(row?.address || '').trim()) return { error: 'Verified customer, address, and active photo are required to show this photo.', code: 'PHOTO_UNAVAILABLE' };
    return { next: { ...next, showPhotoToCustomer: true, boundCustomerId: row.customer_id, boundAddress: String(row.address).trim().slice(0, 240) }, frozenAction: 'none' };
  }
  return showPhotoToCustomer === false ? { next: { ...next, showPhotoToCustomer: false }, frozenAction: 'clear' } : { next, frozenAction: 'none' };
}

async function updateFieldFindingPhotoSettings(knex, estimateId, { showPhotoToCustomer, observationKey, removePhoto = false, actor = 'admin', expectedEditVersion = null } = {}) {
  if (showPhotoToCustomer === true && !gateLive()) return { ok: false, status: 403, code: 'GATE_DARK', error: 'Yard-finding customer photo sharing is turned off.' };
  const nowIso = new Date().toISOString();
  return knex.transaction(async (trx) => {
    const row = await trx('estimates').where({ id: estimateId }).forUpdate().first();
    if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Estimate not found' };
    if (expectedEditVersion && estimateEditVersion(row) !== expectedEditVersion) {
      return { ok: false, status: 409, code: 'ESTIMATE_REVIEW_STALE', error: 'This offer changed since the dialog loaded. Reopen it and review the current version.' };
    }
    const data = parseJson(row.estimate_data) || {};
    if (!data.fieldSpotFlag || typeof data.fieldSpotFlag !== 'object') return { ok: false, status: 400, code: 'NOT_YARD_FINDING', error: 'This estimate has no yard-finding record.' };
    const resolved = resolveUpdatedFlag(data.fieldSpotFlag, { showPhotoToCustomer, observationKey, removePhoto, actor, nowIso, row });
    if (resolved.error) return { ok: false, status: 400, code: resolved.code, error: resolved.error };
    const nextData = { ...data, fieldSpotFlag: resolved.next };
    if (resolved.frozenAction === 'remove' && nextData.fieldFindingPhotoFrozen) nextData.fieldFindingPhotoFrozen = { ...nextData.fieldFindingPhotoFrozen, removed: true, removedAt: nowIso };
    else if (resolved.frozenAction === 'clear') delete nextData.fieldFindingPhotoFrozen;
    await trx('estimates').where({ id: estimateId }).update({ estimate_data: JSON.stringify(nextData), updated_at: trx.fn.now() });
    const updatedRow = await trx('estimates').where({ id: estimateId }).first();
    const f = resolved.next;
    return { ok: true, editVersion: updatedRow ? estimateEditVersion(updatedRow) : null, fieldFinding: { showPhotoToCustomer: f.showPhotoToCustomer === true, photoRemoved: f.photoRemoved === true, observationKey: f.observationKey || null, observationLabel: f.observationLabel || null } };
  });
}

const isDeliveryPdfPass = (est, opts) => opts.deliveryPdfRender === true || (opts.isPdfRenderPass === true && opts.docRenderPin?.deliveryRender === true && est.status === 'sending');
const isVerifiedStaffPreview = (opts) => opts.staffPreview === true || (opts.isPdfRenderPass === true && opts.docRenderPin?.staffPreview === true);
function isEstimateHiddenForCustomerPhoto(estimate, now = new Date(), opts = {}) {
  if (!estimate || estimate.archived_at || TERMINAL_HIDDEN_STATUSES.has(String(estimate.status || '').trim().toLowerCase())) return true;
  const effectiveExpiry = opts?.isPdfRenderPass === true && opts?.docRenderPin?.validThrough ? opts.docRenderPin.validThrough : estimate.expires_at;
  const exp = String(estimate.status || '').toLowerCase() !== 'accepted' ? timeMs(effectiveExpiry) : NaN;
  return Number.isFinite(exp) && exp < now.getTime();
}
function wrapDraftPhoto(flag, preview, estimate) { const d = buildFrozenPayload(flag, new Date().toISOString(), estimate); return d ? { src: d, preview } : null; }
const isFrozenFresh = (frozen, data) => { const last = timeMs(data?.deliveryState?.lastDeliveredAt); return !Number.isFinite(last) || (Number.isFinite(timeMs(frozen?.deliveredAt)) && timeMs(frozen.deliveredAt) >= last); };
function selectPhotoSource(estimate, data, opts) {
  if (!photoEligibleFromFlag(data.fieldSpotFlag) || data.fieldFindingPhotoFrozen?.removed === true) return null;
  if (isDeliveryPdfPass(estimate, opts)) return wrapDraftPhoto(data.fieldSpotFlag, false, estimate);
  const frozen = data.fieldFindingPhotoFrozen;
  if (isFrozenFresh(frozen, data) && safeFieldFindingPhotoKey(frozen?.photoKey, frozen?.serviceId || null) && matchesBoundScope(frozen, estimate)) return { src: frozen, preview: false };
  return isVerifiedStaffPreview(opts) ? wrapDraftPhoto(data.fieldSpotFlag, opts.docRenderPin?.staffPreview !== true, estimate) : null;
}
function formatPublicPhotoBlock(src, photoUrl, preview) {
  const obs = cleanObservation(src.serviceKey, src.observationKey);
  return { fieldFindingPhoto: { photoId: src.photoId || null, photoUrl, serviceKey: src.serviceKey, serviceLabel: src.serviceLabel || FIELD_FINDING_SERVICES[src.serviceKey] || 'Yard Care', observationLabel: obs?.observationLabel || null, serviceDate: dateOnlyString(src.serviceDate), visitWeekday: formatVisitWeekday(src.serviceDate), ...(preview ? { preview: true } : {}) } };
}
async function fieldFindingPhotoDocBlock(estimate, opts = {}) {
  if (!gateLive()) return {};
  const now = opts.now instanceof Date ? opts.now : new Date();
  if (!isVerifiedStaffPreview(opts) && isEstimateHiddenForCustomerPhoto(estimate, now, opts)) return {};
  const data = parseJson(estimate?.estimate_data);
  const chosen = data && typeof data === 'object' ? selectPhotoSource(estimate, data, opts) : null;
  if (!chosen) return {};
  const photoUrl = await (opts.signPhotoKey || signFieldFindingPhotoKey)(chosen.src.photoKey, { expiresInSeconds: 20 * 60 });
  if (photoUrl) return formatPublicPhotoBlock(chosen.src, photoUrl, chosen.preview);
  if (opts.isPdfRenderPass === true || opts.deliveryPdfRender === true) {
    throw Object.assign(new Error('Could not sign approved yard-finding photo for PDF render'), { code: 'YARD_FINDING_PHOTO_SIGN_FAILED' });
  }
  return {};
}

const isRentalOrManagedType = (val) => /\b(landlord|rental|property_manager|property manager|hoa|tenant|commercial|managed|investment|family_occupied)\b/i.test(String(val || ''));
const isNonOwnerPropertyRow = (p) => Boolean(p && ((p.occupancy_type && !['owner_occupied', 'unknown'].includes(p.occupancy_type)) || (p.relationship && p.relationship !== 'own_home')));
const isNonOwnerContactRole = (role) => Boolean(role && !['owner', 'homeowner', 'primary'].includes(String(role).trim().toLowerCase()));
async function loadVisitPropertyPrivacyRow(knex, customerId, visit, estimate) {
  if (visit?.property_id) return knex('customer_properties').where({ id: visit.property_id, customer_id: customerId }).first('id', 'occupancy_type', 'relationship');
  const estStreet = normalizedEstimateStreet(estimate?.address);
  const rows = await knex('customer_properties').where({ customer_id: customerId, active: true }).limit(20).select('id', 'address_line1', 'address_line2', 'city', 'zip', 'occupancy_type', 'relationship');
  const match = estStreet ? (rows || []).find((r) => r.address_line1 && sameResolvedProperty(normalizedStampedStreet(r.address_line1, r.address_line2, r.city, r.zip), estStreet)) : null;
  return match || ((rows || []).length === 1 ? rows[0] : (rows || []).find(isNonOwnerPropertyRow) || null);
}
const hasThirdPartyPayer = (cust, visit) => visit?.self_pay_override !== true && Boolean(visit?.payer_id || cust?.payer_id);
const isPrivacyFlagged = (cust, visit, prop) => hasThirdPartyPayer(cust, visit) || isRentalOrManagedType(cust?.property_type) || isNonOwnerContactRole(cust?.contact_role) || isNonOwnerPropertyRow(prop);
async function detectThirdPartyPayerWarning(knex, estimate) {
  if (!knex || !estimate?.customer_id) return null;
  try {
    const flag = getFieldSpotFlag(estimate);
    const [cust, visit] = await Promise.all([
      knex('customers').where({ id: estimate.customer_id }).first('id', 'payer_id', 'property_type', 'contact_role'),
      flag?.serviceId ? knex('scheduled_services').where({ id: flag.serviceId }).first('id', 'payer_id', 'self_pay_override', 'property_id') : null,
    ]);
    const prop = await loadVisitPropertyPrivacyRow(knex, estimate.customer_id, visit, estimate);
    return isPrivacyFlagged(cust, visit, prop) ? 'Different payer or rental property on file — confirm photo privacy before showing to customer.' : null;
  } catch {
    return 'Could not verify third-party payer status — confirm photo privacy before showing to customer.';
  }
}

async function ownerPhoneConsentValid(conn, customerId, phone) {
  const target = digitsOf(phone);
  if (!customerId || target.length !== 10) return false;
  const owner = await conn('customers as c').leftJoin('notification_prefs as np', 'np.customer_id', 'c.id')
    .where('c.id', customerId).whereNull('c.deleted_at')
    .first('c.phone', 'np.sms_enabled', 'np.marketing_offers', 'np.marketing_channel', 'np.marketing_sms_consent_phone');
  const ch = String(owner?.marketing_channel || '').trim().toLowerCase();
  return Boolean(owner && owner.sms_enabled !== false && owner.marketing_offers === true && (ch === 'sms' || ch === 'both') && digitsOf(owner.phone) === target && digitsOf(owner.marketing_sms_consent_phone) === target);
}
async function queryMarketingSmsCheck(conn, estimate, phone, now) {
  const consent = await resolveLeadPromotionalConsent(conn, { customer_id: estimate.customer_id, phone });
  if (!consent?.consentBasis || !(await ownerPhoneConsentValid(conn, estimate.customer_id, phone))) {
    return { ok: false, code: 'NO_MARKETING_SMS_CONSENT', reason: 'Customer has not opted in to marketing texts for this phone number.' };
  }
  const [digits, cids] = [digitsOf(phone), [...new Set([estimate.customer_id, ...(consent.matchedCustomerIds || [])].filter(Boolean))]];
  const recent = await conn('sms_log').where('direction', 'outbound').where('created_at', '>=', new Date(now.getTime() - HOURS_24_MS)).whereNotIn('status', SMS_CAP_EXCLUDED).modify(excludeUnresolvedSendReservations)
    .where((w) => { if (cids.length) w.whereIn('customer_id', cids); if (digits.length === 10) w.orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(to_phone, ''), '\\D', '', 'g'), 10) = ?", [digits]); })
    .count('* as cnt').first();
  if (Number(recent?.cnt || 0) >= FLORIDA_24H_SMS_CAP) return { ok: false, code: 'FLORIDA_3_PER_24H_CAP', reason: 'Florida 3-texts-in-24-hours limit reached for this customer.' };
  return { ok: true, consentBasis: consent.consentBasis, matchedCustomerIds: cids };
}
async function checkMarketingSmsEligibility(knex, estimate, { now = new Date() } = {}) {
  const phone = estimate?.customer_phone;
  if (!phone) return { ok: false, code: 'NO_PHONE', reason: 'No phone number on file.' };
  try { return await queryMarketingSmsCheck(knex, estimate, phone, now); } catch {
    return { ok: false, code: 'MARKETING_SMS_CHECK_FAILED', reason: 'Could not verify marketing text opt-in or 24-hour text cap.' };
  }
}
async function checkMarketingEmailEligibility(knex, estimate) {
  const email = String(estimate?.customer_email || '').trim().toLowerCase();
  if (!email) return { ok: true };
  try {
    const block = await mailboxPrefsWinbackBlock(knex, estimate.customer_id || null, email)
      || await emailSuppressionWinbackBlock(knex, { phone: estimate.customer_phone || null }, email);
    return block ? { ok: false, code: 'NO_MARKETING_EMAIL_CONSENT', reason: 'Customer opted out of promotional emails.' } : { ok: true };
  } catch {
    return { ok: false, code: 'MARKETING_EMAIL_CHECK_FAILED', reason: 'Could not verify promotional email preferences.' };
  }
}

const buildStreetScope = (est, cust) => { const [e, c] = [normalizedEstimateStreet(est?.address), cust?.address_line1 ? normalizedStampedStreet(cust.address_line1, cust.address_line2, cust.city, cust.zip) : null]; return e && c ? { estimateStreet: e, customerPrimaryStreet: c } : null; };
async function verifyVisitPropertyBinding(knex, visit, estimate, cust, deps = {}) {
  if (!visit.customer_id || !estimate.customer_id || String(visit.customer_id) !== String(estimate.customer_id)) return false;
  const estStreet = normalizedEstimateStreet(estimate.address);
  if (!estStreet) return false;
  const resolved = await resolveVisitPropertyScope(visit, knex);
  if (resolved.hasEvidence && !resolved.key) return false;
  if (!resolved.key) {
    const primary = cust?.address_line1 ? normalizedStampedStreet(cust.address_line1, cust.address_line2, cust.city, cust.zip) : null;
    if (!primary || !(await (deps.customerHasOnlyPrimaryPremises || customerHasOnlyPrimaryPremises)(knex, estimate.customer_id, cust, primary, { unresolvedFails: true }).catch(() => false))) return false;
    return sameResolvedProperty(primary, estStreet);
  }
  return sameResolvedProperty(resolved.key, estStreet);
}
const ENGINE_RECURRING_KEYS = Object.freeze({ pest: 'pest_control', lawn: 'lawn_care', mosquito: 'mosquito', treeShrub: 'tree_shrub' });
const isOneTimeQuotedItem = (item) => Boolean(item && (item.isOneTime === true || /one[\s_-]?time|onetime/i.test(String(item.frequency || item.billingType || item.type || ''))));
function collectLineOwnershipKeys(lines, keys) {
  if (!Array.isArray(lines) || typeof ownershipKeysForRow !== 'function') return;
  for (const item of lines) {
    if (!item || isOneTimeQuotedItem(item)) continue;
    ownershipKeysForRow({ service_key: item.service || item.serviceKey || item.key, service_name: item.name || item.label, service_type: item.serviceType || item.category }).forEach((k) => keys.add(k));
  }
}
function collectEngineInputKeys(svcs, keys) {
  if (!svcs || typeof svcs !== 'object') return;
  for (const [ek, mapped] of Object.entries(ENGINE_RECURRING_KEYS)) {
    if (svcs[ek] && !isOneTimeQuotedItem(svcs[ek])) keys.add(mapped);
  }
}
function quotedRecurringServiceKeys(estimate, flag) {
  const data = parseJson(estimate?.estimate_data);
  const keys = new Set();
  if (data) {
    collectLineOwnershipKeys(data.engineResult?.lineItems || data.result?.lineItems || data.items, keys);
    collectEngineInputKeys(data.engineInputs?.services || data.inputs?.services, keys);
  }
  return keys.size ? [...keys] : (flag?.serviceKey ? [flag.serviceKey] : []);
}
async function checkOwnedServiceConflict(knex, estimate, cust, flag, deps) {
  const quoted = quotedRecurringServiceKeys(estimate, flag);
  if (!quoted.length) return null;
  try {
    const owned = await (deps.loadOwnedRecurringServiceKeys || loadOwnedRecurringServiceKeys)(knex, estimate.customer_id, { streetScope: buildStreetScope(estimate, cust) });
    if (!Array.isArray(owned)) return { block: true, code: 'YARD_FINDING_OWNERSHIP_UNAVAILABLE', reason: 'Could not verify existing recurring services; yard-finding send stopped.' };
    return quoted.some((k) => owned.includes(k)) ? { block: true, code: 'YARD_FINDING_ALREADY_OWNED', reason: 'Customer already has this recurring service at this property; yard-finding send stopped.' } : null;
  } catch { return { block: true, code: 'YARD_FINDING_OWNERSHIP_UNAVAILABLE', reason: 'Could not verify existing recurring services; yard-finding send stopped.' }; }
}
async function checkSourceVisitBinding(knex, estimate, cust, serviceId, deps = {}) {
  if (!serviceId) return { block: true, code: 'YARD_FINDING_VISIT_NOT_COMPLETED', reason: 'The source visit link is missing; yard-finding send stopped.' };
  const visit = await knex('scheduled_services').where({ id: serviceId }).first('id', 'customer_id', 'status', 'property_id', 'source_estimate_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip');
  if (!visit || visit.status !== 'completed') return { block: true, code: 'YARD_FINDING_VISIT_NOT_COMPLETED', reason: 'The source visit was reopened or undone; yard-finding send cancelled.' };
  return (await verifyVisitPropertyBinding(knex, visit, estimate, cust, deps)) ? null : { block: true, code: 'YARD_FINDING_PROPERTY_MISMATCH', reason: 'Estimate customer or property does not match the source visit; review before sending.' };
}
async function checkVisitAndCustomerActive(knex, estimate, flag, deps = {}) {
  if (!estimate.customer_id) return { block: true, code: 'YARD_FINDING_CUSTOMER_INACTIVE', reason: 'Estimate is missing a verified customer link; yard-finding send stopped.' };
  const cust = await knex('customers').where({ id: estimate.customer_id }).modify(whereLiveCustomer)
    .first('id', 'deleted_at', 'active', 'pipeline_stage', 'has_multi_home', 'address_line1', 'address_line2', 'city', 'zip');
  if (!cust || cust.deleted_at || cust.active !== true || !CUSTOMER_STAGES.includes(String(cust.pipeline_stage || ''))) {
    return { block: true, code: 'YARD_FINDING_CUSTOMER_INACTIVE', reason: 'Customer account is inactive or cancelled; yard-finding send stopped.' };
  }
  return await checkSourceVisitBinding(knex, estimate, cust, flag?.serviceId, deps) || checkOwnedServiceConflict(knex, estimate, cust, flag, deps);
}

function originalScheduleMsFor(estimate) {
  const data = parseJson(estimate.estimate_data);
  const curIso = estimate.scheduled_at ? new Date(estimate.scheduled_at).toISOString() : null;
  const rev = curIso && Array.isArray(data?.manualSendAttempts) ? data.manualSendAttempts.find((e) => e?.scheduleReview?.scheduledAt === curIso) : null;
  return timeMs(rev?.scheduleReview?.originalScheduledAt || data?.yardFindingScheduleMeta?.originalScheduledAt || estimate.scheduled_at);
}
function scheduledWindowBlock(estimate, now) {
  const baseMs = originalScheduleMsFor(estimate);
  if (Number.isFinite(baseMs) && now.getTime() - baseMs > HOURS_24_MS) return { ok: false, code: 'YARD_FINDING_STALE_SCHEDULE', reason: 'Scheduled yard-finding send is more than 24 hours past due; parked for office review.' };
  if (!isWithinSendWindowET(now) || isClosedHoliday(etDateString(now), BIG_6_HOLIDAY_KEYS)) return { ok: false, deferTo: nextEligibleYardFindingSendAt(now), code: 'YARD_FINDING_DEFERRED_WINDOW', reason: 'Deferred to next eligible 9:00 AM ET window (quiet hours or holiday).' };
  return null;
}
const hasReviewedYardFindingCopy = (rm) => Boolean(rm?.email?.yardFinding === true || YARD_FINDING_SMS_KEY_SET.has(rm?.smsTemplate));

async function checkGroupContainsYardFinding(knex, estimate) {
  if (!estimate?.estimate_group_id) return false;
  if (isYardFindingEstimate(estimate)) return true;
  const siblings = await knex('estimates').where({ estimate_group_id: estimate.estimate_group_id }).whereNull('archived_at').select('id', 'source', 'estimate_data');
  return (siblings || []).some((row) => isYardFindingEstimate(row));
}
async function collectChannelGuards(knex, estimate, sendMethod, now) {
  const [sms, email] = await Promise.all([
    ['sms', 'both'].includes(sendMethod) ? checkMarketingSmsEligibility(knex, estimate, { now }) : null,
    ['email', 'both'].includes(sendMethod) ? checkMarketingEmailEligibility(knex, estimate) : null,
  ]);
  return { ok: true, isYardFinding: true, ...(sms && !sms.ok ? { smsBlocked: sms } : {}), ...(sms?.ok ? { smsConsentBasis: sms.consentBasis, matchedCustomerIds: sms.matchedCustomerIds } : {}), ...(email && !email.ok ? { emailBlocked: email } : {}) };
}
function gateOffYardFindingBlock(estimate, isScheduledRun, reviewedMessages) {
  if (gateLive()) return null;
  const data = parseJson(estimate?.estimate_data);
  const scheduledBlocked = isScheduledRun && (data?.fieldSpotFlag?.showPhotoToCustomer === true || data?.yardFindingScheduleMeta?.scheduledWhileGateLive === true || (!reviewedMessages && data?.yardFindingScheduleMeta?.scheduledWhileGateLive !== false));
  return hasReviewedYardFindingCopy(reviewedMessages) || scheduledBlocked
    ? { ok: false, code: 'YARD_FINDING_GATE_OFF', reason: 'Yard-finding photo/follow-up gate is turned off; review this estimate again before sending.' }
    : null;
}
const isProposalEstimate = (est) => parseJson(est?.estimate_data)?.proposal?.enabled === true;
function staticYardFindingSendBlock(estimate, isScheduledRun, reviewedMessages) {
  if (isProposalEstimate(estimate)) return { ok: false, code: 'YARD_FINDING_PROPOSAL_UNSUPPORTED', reason: 'Yard-finding quotes cannot be sent as commercial proposals.' };
  return gateOffYardFindingBlock(estimate, isScheduledRun, reviewedMessages);
}
async function assertYardFindingScheduleAllowed(trx, lockedRow, reviewedMessages, ccEmails) {
  if (await checkGroupContainsYardFinding(trx, lockedRow)) {
    throw Object.assign(new Error('Yard-finding quotes must be sent individually, not inside a multi-property group.'), { code: 'YARD_FINDING_GROUPED_UNSUPPORTED', statusCode: 409 });
  }
  if (!isYardFindingEstimate(lockedRow)) return false;
  const block = staticYardFindingSendBlock(lockedRow, false, reviewedMessages);
  if (block) throw Object.assign(new Error(block.reason), { code: block.code, statusCode: 409 });
  if (Array.isArray(ccEmails) && ccEmails.length) {
    throw Object.assign(new Error('CC recipients are not supported on yard-finding promotional emails.'), { code: 'YARD_FINDING_CC_UNSUPPORTED', statusCode: 409 });
  }
  return true;
}
async function prepareYardFindingScheduleData(trx, lockedRow, opts = {}) {
  const isYf = await assertYardFindingScheduleAllowed(trx, lockedRow, opts.reviewedMessages || null, opts.ccEmails || []);
  const lockedData = opts.lockedData || {};
  const base = opts.receipt ? { ...lockedData, manualSendAttempts: [...(opts.priorAttempts || []), opts.receipt].slice(-(opts.historyMax || 50)) } : null;
  if (!isYf) return base ? JSON.stringify(base) : null;
  const meta = { scheduledWhileGateLive: gateLive(), ...(opts.scheduledAtIso ? { originalScheduledAt: opts.scheduledAtIso } : {}) };
  return JSON.stringify({ ...(base || lockedData), yardFindingScheduleMeta: meta });
}
async function evaluateYardFindingSendGuards(knex, estimate, opts = {}) {
  const { sendMethod = 'both', now = new Date(), isScheduledRun = false, reviewedMessages = null, deps = {} } = opts;
  if (await checkGroupContainsYardFinding(knex, estimate)) return { ok: false, code: 'YARD_FINDING_GROUPED_UNSUPPORTED', reason: 'Yard-finding quotes must be sent individually, not inside a multi-property group.' };
  if (!isYardFindingEstimate(estimate)) return { ok: true };
  const staticBlock = staticYardFindingSendBlock(estimate, isScheduledRun, reviewedMessages);
  if (staticBlock) return staticBlock;
  const preBlock = (isScheduledRun && estimate.scheduled_at && scheduledWindowBlock(estimate, now)) || await checkVisitAndCustomerActive(knex, estimate, getFieldSpotFlag(estimate) || {}, deps);
  return preBlock ? { ok: false, ...preBlock } : collectChannelGuards(knex, estimate, sendMethod, now);
}

const previewSmsFields = (sms) => (sms ? { marketingSmsEligible: sms.ok, marketingSmsBlockReason: sms.ok ? null : sms.reason } : {});
async function buildYardFindingSendPreview(knex, estimate, { now = new Date() } = {}) {
  if (!isYardFindingEstimate(estimate)) return null;
  const [gateMode, flag] = [gateModeOf(), getFieldSpotFlag(estimate) || {}];
  const live = gateMode !== 'off';
  const photoKey = flag.photoRemoved === true ? null : safeFieldFindingPhotoKey(flag.photoKey, flag.serviceId);
  const [thirdPartyPayerWarning, sms, photoUrl] = await Promise.all([
    detectThirdPartyPayerWarning(knex, estimate),
    live ? checkMarketingSmsEligibility(knex, estimate, { now }).catch(() => ({ ok: false, reason: 'Could not verify marketing text opt-in.' })) : null,
    live && photoKey ? signFieldFindingPhotoKey(photoKey, { expiresInSeconds: 15 * 60 }) : null,
  ]);
  return {
    isYardFinding: true, gateMode, hasPhoto: Boolean(photoKey), photoUrl, showPhotoToCustomer: Boolean(live && photoKey && flag.showPhotoToCustomer),
    photoRemoved: flag.photoRemoved === true, observationKey: flag.observationKey ?? null, observationLabel: flag.observationLabel ?? null,
    observationChoices: FIELD_FINDING_OBSERVATIONS[flag.serviceKey] ?? FIELD_FINDING_OBSERVATIONS.other,
    defaultScheduledAt: live ? nextEligibleYardFindingSendAt(now).toISOString() : null, thirdPartyPayerWarning, ...previewSmsFields(sms),
  };
}

function yardFindingSmsSendOverrides(knex, estimate, guard) {
  if (!guard?.smsConsentBasis || !estimate?.customer_phone) return {};
  const lockedIds = [...new Set([estimate.customer_id, ...(guard.matchedCustomerIds || [])].filter(Boolean).map(String))];
  const lockedSet = new Set(lockedIds);
  const providerPreSendCheck = async ({ dbi } = {}) => {
    const conn = dbi || knex;
    const visitBlock = await checkVisitAndCustomerActive(conn, estimate, getFieldSpotFlag(estimate) || {});
    if (visitBlock) return { ok: false, code: visitBlock.code, reason: visitBlock.reason };
    const sms = await queryMarketingSmsCheck(conn, estimate, estimate.customer_phone, new Date());
    if (!sms.ok) return { ok: false, code: sms.code, reason: sms.reason };
    return (sms.matchedCustomerIds || []).some((cid) => !lockedSet.has(String(cid)))
      ? { ok: false, code: 'YARD_FINDING_LOCK_SET_CHANGED', reason: 'Matched customer accounts changed before SMS handoff', retryable: true }
      : { ok: true };
  };
  return { purpose: 'marketing', consentBasis: guard.smsConsentBasis, entryPoint: 'yard_finding_estimate_send', logInHandoff: true, withSmsHandoff: buildPhoneDripHandoff(knex, { customerIds: lockedIds, phone: estimate.customer_phone }), providerPreSendCheck };
}
const shouldUseYardFindingEmail = (est, { proposalMode = false, reviewedMessages = null } = {}) => (!proposalMode && (reviewedMessages ? reviewedMessages.email?.yardFinding === true : Boolean(yardFindingSmsSpec(est))));
async function assertYardFindingSendGuard(knex, estimate, { sendMethod, options = {}, now = new Date() } = {}) {
  const guard = await evaluateYardFindingSendGuards(knex, estimate, { sendMethod, now, isScheduledRun: Boolean(options.callerPreClaimed && estimate.scheduled_at), reviewedMessages: options.reviewedMessages || null });
  if (!guard.ok) throw Object.assign(new Error(guard.reason || 'Yard-finding estimate send blocked'), { code: guard.code, statusCode: 409, ...(guard.deferTo ? { deferTo: guard.deferTo } : {}) });
  return guard;
}
function wrapYardFindingEmailFence(fenceOpts, { estimate, yardFinding }) {
  if (!yardFinding && !isYardFindingEstimate(estimate)) return fenceOpts;
  const baseHandoff = fenceOpts?.withProviderHandoff;
  return {
    ...fenceOpts,
    withProviderHandoff: (dispatch) => {
      const wrapped = (database, baseCheck) => dispatch(database, async () => {
        if (baseCheck) await baseCheck();
        const conn = database || db;
        const visitBlock = await checkVisitAndCustomerActive(conn, estimate, getFieldSpotFlag(estimate) || {});
        if (visitBlock) throw Object.assign(new Error(visitBlock.reason), { providerBoundaryBlocked: true, code: visitBlock.code });
        const pref = await checkMarketingEmailEligibility(conn, estimate);
        if (!pref.ok) throw Object.assign(new Error(pref.reason), { providerBoundaryBlocked: true, code: pref.code });
      });
      return baseHandoff ? baseHandoff(wrapped) : wrapped(db, null);
    },
  };
}
const shouldEnrollEstimateSentFollowup = (est) => Boolean(est?.customer_email) && !isYardFindingEstimate(est);
const emailChannelPreBlock = (est, opts) => (opts?.yardFindingGuard?.emailBlocked ? { ok: false, blocked: true, code: opts.yardFindingGuard.emailBlocked.code, error: opts.yardFindingGuard.emailBlocked.reason } : (opts?.yardFindingGuard?.isYardFinding && Array.isArray(opts?.ccEmails) && opts.ccEmails.length ? { ok: false, blocked: true, code: 'YARD_FINDING_CC_UNSUPPORTED', error: 'CC recipients are not supported on yard-finding promotional emails.' } : (est?.customer_email ? null : { ok: false, error: 'No email on file' })));
async function smsChannelPreBlock(knex, estimate, options) {
  const live = await recheckYardFindingSmsAtHandoff(knex, estimate, options?.yardFindingGuard);
  if (options) options.liveYardFindingGuard = live;
  return live?.smsBlocked ? { ok: false, blocked: true, code: live.smsBlocked.code, error: live.smsBlocked.reason } : (estimate?.customer_phone ? null : { ok: false, error: 'No phone on file' });
}
async function recheckYardFindingSmsAtHandoff(knex, estimate, guard) {
  if (!guard?.isYardFinding) return guard;
  const sms = await checkMarketingSmsEligibility(knex, estimate);
  return sms.ok ? { ...guard, smsConsentBasis: sms.consentBasis, matchedCustomerIds: sms.matchedCustomerIds, smsBlocked: null } : { ...guard, smsBlocked: sms, smsConsentBasis: null };
}
module.exports = { BIG_6_HOLIDAY_KEYS, CUSTOMER_PHOTO_RENDERER_READY, YARD_FINDING_SMS_KEYS, YARD_FINDING_SMS_KEY_SET, YARD_FINDING_EMAIL_KEY, YARD_FINDING_PHRASES, FLORIDA_24H_SMS_CAP, isYardFindingEstimate, formatVisitWeekday, formatVisitDayPhrase, isPhotoApprovedForCustomer, yardFindingSmsSpec, yardFindingEmailVariables, yardFindingSmsSendOverrides, shouldUseYardFindingEmail, wrapYardFindingEmailFence, shouldEnrollEstimateSentFollowup, emailChannelPreBlock, smsChannelPreBlock, nextEligibleYardFindingSendAt, freezeFieldFindingPhotoForEstimate, updateFieldFindingPhotoSettings, fieldFindingPhotoDocBlock, detectThirdPartyPayerWarning, checkMarketingSmsEligibility, checkMarketingEmailEligibility, evaluateYardFindingSendGuards, assertYardFindingSendGuard, prepareYardFindingScheduleData, recheckYardFindingSmsAtHandoff, buildYardFindingSendPreview };
