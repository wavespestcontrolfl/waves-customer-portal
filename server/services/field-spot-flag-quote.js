// Phase 2 Flag-to-Quote (Office Review First, owner 2026-12-01/12-02).
// Creates ONE office-review-required DRAFT estimate (`status: 'draft'`) via generateEstimate; zero customer comms.
const crypto = require('crypto');
const featureGates = require('../config/feature-gates');
const { addETDays, endOfETDayAfterDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const logger = require('./logger');
const pricingEngine = require('./pricing-engine');
const { isCommercialProperty } = require('./pricing-engine/commercial-helpers');
const { deriveTotals, stampPestCurveVersion } = require('./estimator-engine/draft-builder');
const { computeMembershipContext } = require('./estimate-membership-context');
const { normalizeGrassType, resolveTrackKey, recordedGrassNamesBahia } = require('./lawn-grass-context');
const { isBahiaGrass, lawnV13NoBahiaProgram } = require('./lawn-program');
const { resolveCustomerQualifyingEvidence, loadOwnedRecurringServiceKeys } = require('./waveguard-existing-services');
const { normalizedEstimateStreet, normalizedStampedStreet } = require('./estimate-property-linkage');
const { resolveVisitPropertyScope, sameResolvedProperty, customerHasOnlyPrimaryPremises } = require('./service-report/visit-property-scope');
const { autoFillSoldBy } = require('./estimate-sold-by');
const { withBothShrubPrograms, bothShrubProgramsSaved } = require('./pricing-engine/new-tree-shrub-offer');

const DEDUPE_DAYS = 14, OPEN_OR_ACCEPTED = ['draft', 'scheduled', 'sent', 'viewed', 'accepted'], TIERS = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold', platinum: 'Platinum' };
const DIM_FIELDS = ['homeSqFt', 'footprintSqFt', 'lotSqFt', 'lawnSqFt', 'bedArea', 'stories', 'features', 'propertyType'];
const QUOTABLE_SPOT_FLAG_SERVICES = Object.freeze({
  lawn_care: { label: 'Lawn Care', engineKey: 'lawn', lineName: 'lawn_care', commLine: 'commercial_lawn', interestRe: /\b(lawn|turf)\b/i },
  mosquito: { label: 'Mosquito Control', engineKey: 'mosquito', lineName: 'mosquito', commLine: 'commercial_mosquito', interestRe: /\bmosquito\b/i },
  pest_control: { label: 'Pest Control', engineKey: 'pest', lineName: 'pest_control', commLine: 'commercial_pest', interestRe: /\bpest\b/i },
  tree_shrub: { label: 'Tree & Shrub Care', engineKey: 'treeShrub', lineName: 'tree_shrub', commLine: 'commercial_tree_shrub', interestRe: /\b(tree|shrub|ornamental)\b/i },
});
const firstPos = (...vals) => vals.map(Number).find((n) => Number.isFinite(n) && n > 0) || null;
const firstNum = (...vals) => { for (const v of vals) if (v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) return Number(v); return null; };
const parseJson = (r) => { if (!r) return null; if (typeof r === 'object') return r; try { return JSON.parse(r); } catch { return null; } };
const sameScope = (scope, addr) => !scope || !addr || !normalizedEstimateStreet(addr) || sameResolvedProperty(scope, normalizedEstimateStreet(addr));
const strictSameScope = (scope, addr) => Boolean(scope && addr && normalizedEstimateStreet(addr) && sameResolvedProperty(scope, normalizedEstimateStreet(addr)));
const formatAddress = (s = {}) => [[s.address_line1 || s.line1, s.address_line2 || s.line2].filter(Boolean).join(' ').trim(), s.city, s.state || (s.city ? 'FL' : ''), s.zip].filter(Boolean).join(', ').trim();
const streetOf = (s) => (s?.address_line1 || s?.line1) ? normalizedStampedStreet(s.address_line1 || s.line1, s.address_line2 || s.line2, s.city, s.zip) : null;
const runInTx = (knex, fn) => (typeof knex.transaction === 'function' ? knex.transaction(fn) : fn(knex));
const lockFirst = (q, ...cols) => (typeof q.forUpdate === 'function' ? q.forUpdate() : q).first(...cols);
const toVisitRow = (c, f) => ({ service_address_line1: c.serviceAddress?.line1, service_address_line2: c.serviceAddress?.line2, service_address_city: c.serviceAddress?.city, service_address_zip: c.serviceAddress?.zip, property_id: c.propertyId || f.propertyId || null, source_estimate_id: c.sourceEstimateId || c.source_estimate_id || null });
const mergeDims = (target, src) => { for (const k of DIM_FIELDS) if (target[k] == null && src[k] != null) target[k] = src[k]; };
function matchesEstimateService(row, spec) {
  if (spec.interestRe.test(String(row.service_interest || ''))) return true;
  const d = parseJson(row.estimate_data);
  if ((d?.engineInputs?.services || d?.inputs?.services || {})[spec.engineKey]) return true;
  const lines = d?.engineResult?.lineItems || d?.result?.lineItems || [];
  return Array.isArray(lines) && lines.some((l) => l?.service === spec.lineName || l?.service === spec.commLine);
}
async function matchPropertyRow(knex, customer, propId, resolvedKey, primary, deps) {
  if (propId) { const row = await knex('customer_properties').where({ id: propId, customer_id: customer.id }).first().catch(() => null); return (!row || (resolvedKey && (!streetOf(row) || !sameResolvedProperty(resolvedKey, streetOf(row))))) ? { ambiguous: true } : { property: row }; }
  const rows = await knex('customer_properties').where({ customer_id: customer.id, active: true }).limit(20).select().catch(() => []);
  if (!resolvedKey) { const proven = Boolean(primary) && await (deps.customerHasOnlyPrimaryPremises || customerHasOnlyPrimaryPremises)(knex, customer.id, customer, primary, { unresolvedFails: true }).catch(() => false); return (!proven || rows.length > 1) ? { ambiguous: true } : { property: rows[0] || null }; }
  const matches = rows.filter((r) => streetOf(r) && sameResolvedProperty(resolvedKey, streetOf(r)));
  return matches.length > 1 ? { ambiguous: true } : { property: matches[0] || null };
}
async function resolveVisitedProperty(knex, { customer, completed, spotFlag, deps }) {
  const vr = toVisitRow(completed, spotFlag), addr = vr.service_address_line1 ? completed.serviceAddress : null, primary = streetOf(customer);
  const caches = { propertyById: new Map(), estimateById: new Map() }, resolved = await resolveVisitPropertyScope(vr, knex, caches);
  if (resolved.hasEvidence && !resolved.key) return { ambiguous: true };
  const res = await matchPropertyRow(knex, customer, vr.property_id, resolved.key, primary, deps);
  if (res.ambiguous) return res;
  const scope = resolved.key || streetOf(res.property) || (!res.property ? primary : null), isPrimary = Boolean(scope && primary && sameResolvedProperty(scope, primary));
  return { property: res.property, scope, primary, isPrimary, address: formatAddress(addr || res.property || (isPrimary ? customer : {})) || (caches.estimateById.get(vr.source_estimate_id)?.address || '') };
}
async function preReadCachedLookup(knex, { spotFlag, completed, deps }) {
  try {
    const customer = await knex('customers').where({ id: spotFlag.customerId }).whereNull('deleted_at').first();
    const visit = customer ? await resolveVisitedProperty(knex, { customer, completed, spotFlag, deps }) : null;
    if (!visit || visit.ambiguous || !visit.address) return null;
    const e = parseJson((await (deps.getCachedLookup || require('./property-lookup/lookup-cache').getCachedLookup)(visit.address))?.enriched_snapshot);
    return e && !e.unassessedVacantParcel ? { address: visit.address, dims: { homeSqFt: firstPos(e.homeSqFt, e.livingAreaSqFt), lotSqFt: firstPos(e.lotSqFt, e.lotSizeSqFt), stories: firstPos(e.stories), propertyType: e.propertyType || null } } : null;
  } catch { return null; }
}
const dimsFromInput = (i) => {
  const fp = i.buildingSizeMeasured === true ? firstPos(i.footprintSqFt, i.footprint) : null, lot = i.lotSizeMeasured === false ? null : firstPos(i.lotSqFt), lawn = firstNum(i.measuredTurfSf, i.lawnSqFt);
  return (firstPos(i.homeSqFt, fp, lot, i.bedArea) || lawn !== null) ? { homeSqFt: firstPos(i.homeSqFt), footprintSqFt: fp, lotSqFt: lot, lawnSqFt: lawn, bedArea: firstPos(i.bedArea), stories: firstPos(i.stories), features: i.features || null, propertyType: i.propertyType || (i.isCommercial ? 'commercial' : null) } : null;
};
async function loadPriorDims(trx, { customerId, scope, address, cachedLookup }) {
  const accepted = await trx('estimates').where({ customer_id: customerId, status: 'accepted' }).orderBy('created_at', 'desc').limit(10).select('address', 'estimate_data').catch(() => []), prior = {};
  for (const r of accepted || []) { if (!strictSameScope(scope, r.address)) continue; const d = parseJson(r.estimate_data), p = dimsFromInput(d?.engineInputs || d?.inputs || d?.engineInput || {}); if (p) mergeDims(prior, p); }
  if (cachedLookup && address && cachedLookup.address === address) mergeDims(prior, cachedLookup.dims);
  return prior;
}
function resolveLawnTrack(prop, pTurf, pCust, isPrimary) {
  if (prop?.lawn_type) return isBahiaGrass(prop.lawn_type) && lawnV13NoBahiaProgram() ? null : resolveTrackKey(null, normalizeGrassType(prop.lawn_type));
  if (!isPrimary) return null;
  if (recordedGrassNamesBahia(pTurf, pCust?.lawn_type) && lawnV13NoBahiaProgram()) return null;
  return resolveTrackKey(pTurf?.track_key, normalizeGrassType(pTurf?.grass_type || pCust?.lawn_type));
}
async function resolveDims(trx, { customer, property, scope, address, isPrimary, cachedLookup }) {
  const [prior, turf] = await Promise.all([loadPriorDims(trx, { customerId: customer.id, scope, address, cachedLookup }), isPrimary ? trx('customer_turf_profiles').where({ customer_id: customer.id, active: true }).first('lawn_sqft', 'grass_type', 'track_key').catch(() => null) : Promise.resolve(null)]);
  const prop = property || {}, pCust = isPrimary ? customer : {}, pTurf = isPrimary && turf ? turf : {}, lawnVal = firstNum(prop.property_sqft, pTurf.lawn_sqft, pCust.property_sqft, prior.lawnSqFt);
  return { zeroTurf: lawnVal === 0, measuredTurfSf: lawnVal, lotSqFt: firstPos(prop.lot_sqft, pCust.lot_sqft, prior.lotSqFt), homeSqFt: prior.homeSqFt || null, footprintSqFt: prior.footprintSqFt || null, bedArea: firstPos(prop.bed_sqft, pCust.bed_sqft, prior.bedArea), palmCount: firstPos(prop.palm_count, pCust.palm_count), stories: prior.stories || 1, storiesKnown: Boolean(prior.stories), features: prior.features || null, grassType: resolveLawnTrack(prop, pTurf, pCust, isPrimary), propertyType: prop.property_type || prior.propertyType || (isPrimary ? pCust.property_type || 'single_family' : null) };
}
const SERVICE_FLAG_SELECTORS = Object.freeze({
  // Never guess Lawn sqft from raw lotSqFt (owner 2026-12-18): require verified measuredTurfSf + non-Bahia grass.
  lawn_care: (dims) => (!dims.zeroTurf && dims.grassType && dims.measuredTurfSf > 0 ? { lawn: { track: dims.grassType, tier: 'enhanced' } } : null),
  mosquito: (dims, isCommercial) => (!isCommercial && dims.lotSqFt ? { mosquito: {} } : null),
  pest_control: (dims, isCommercial) => ((isCommercial ? dims.footprintSqFt && dims.footprintSqFt <= 10000 : dims.homeSqFt) ? { pest: { frequency: 'quarterly', roachType: 'none' } } : null),
  tree_shrub: (dims) => (dims.bedArea || dims.lotSqFt ? { treeShrub: { access: 'easy', ...(dims.palmCount ? { palmCount: dims.palmCount } : { palmCountUnverified: true }) } } : null),
});
function selectServiceForFlag(serviceKey, dims, isCommercial) {
  const picker = SERVICE_FLAG_SELECTORS[serviceKey];
  return picker ? picker(dims, isCommercial) : null;
}
function buildEngineInput({ serviceKey, dims, address, priorQualifying }) {
  if (!dims.propertyType) return null;
  const isCommercial = isCommercialProperty({ propertyType: dims.propertyType }), services = selectServiceForFlag(serviceKey, dims, isCommercial);
  if (!services) return null;
  const input = { services: withBothShrubPrograms(services, { isCommercial }), isCommercial, category: isCommercial ? 'COMMERCIAL' : 'RESIDENTIAL', propertyType: isCommercial ? 'commercial' : dims.propertyType, stories: dims.stories, storiesSource: dims.storiesKnown ? 'lookup' : 'default', address: address || null, leadSource: 'field_spot_flag' };
  if (!isCommercial && dims.homeSqFt) input.homeSqFt = dims.homeSqFt;
  if (isCommercial) Object.assign(input, dims.footprintSqFt ? { footprintSqFt: dims.footprintSqFt, buildingSizeMeasured: true } : { buildingSizeMeasured: false });
  if (dims.lotSqFt) Object.assign(input, { lotSqFt: dims.lotSqFt, lotSizeMeasured: true });
  if (dims.measuredTurfSf) input.measuredTurfSf = dims.measuredTurfSf;
  if (dims.bedArea) input.bedArea = dims.bedArea;
  if (dims.features) input.features = dims.features;
  if (priorQualifying.length) input.priorQualifyingServices = priorQualifying;
  return input;
}
async function loadOwnershipAndBundle(knex, customerId, { streetScope, address }, deps) {
  try {
    const [owned, ev] = await Promise.all([(deps.loadOwnedRecurringServiceKeys || loadOwnedRecurringServiceKeys)(knex, customerId, { streetScope }), (deps.resolveCustomerQualifyingEvidence || resolveCustomerQualifyingEvidence)(knex, { customerId, address: address || null })]);
    return { ok: true, owned: Array.isArray(owned) ? owned : [], priorQualifying: Array.isArray(ev?.tierKeys) ? ev.tierKeys : [], groupedEstimate: Boolean(ev?.groupedEstimate), perPropertyStreetScope: ev?.perPropertyStreetScope || null };
  } catch { return { ok: false }; }
}
const findLinkedEstimate = (trx, lead) => (lead.estimate_id ? trx('estimates').where({ id: lead.estimate_id }).first('id', 'status', 'source').catch(() => ({ id: lead.estimate_id })) : trx('estimates').where({ customer_id: lead.customer_id }).whereNull('archived_at').whereRaw("estimate_data->>'lead_id' = ?", [String(lead.id)]).first('id', 'status', 'source').catch(() => null));
async function checkDraftEligibility(trx, { spotFlag, spec, completed, deps }) {
  const customer = await lockFirst(trx('customers').where({ id: spotFlag.customerId }).whereNull('deleted_at'));
  if (!customer) return { blocked: { draftQuoteStatus: 'no_customer', draftCreated: false } };
  const lead = await lockFirst(trx('leads').where({ id: spotFlag.leadId, customer_id: customer.id }).whereNull('deleted_at'), 'id', 'customer_id', 'estimate_id');
  if (!lead?.customer_id) return { blocked: { draftQuoteStatus: 'no_customer', draftCreated: false } };
  const linked = await findLinkedEstimate(trx, lead);
  if (linked?.id) return { blocked: { draftQuoteStatus: 'already_linked', draftCreated: false, estimateId: linked.id, linkedBySpotFlag: linked.status === 'draft' && linked.source === 'field_spot_flag' } };
  const visit = await resolveVisitedProperty(trx, { customer, completed, spotFlag, deps });
  if (visit.ambiguous) return { blocked: { draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'ambiguous_property' } };
  const svcState = await loadOwnershipAndBundle(trx, customer.id, { streetScope: visit.scope ? { estimateStreet: visit.scope, customerPrimaryStreet: visit.primary } : null, address: visit.address }, deps);
  if (!svcState.ok) return { blocked: { draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'existing_services_unavailable' } };
  if (svcState.owned.includes(spotFlag.serviceKey)) return { blocked: { draftQuoteStatus: 'skipped_existing', draftCreated: false, reason: 'active_recurring_service' } };
  const recent = await trx('estimates').where({ customer_id: customer.id }).whereNull('archived_at').whereIn('status', OPEN_OR_ACCEPTED).where('created_at', '>=', addETDays(new Date(), -DEDUPE_DAYS)).orderBy('created_at', 'desc').select('id', 'address', 'service_interest', 'estimate_data');
  const dup = (recent || []).find((r) => matchesEstimateService(r, spec) && sameScope(visit.scope, r.address));
  return dup ? { blocked: { draftQuoteStatus: 'skipped_existing', draftCreated: false, existingEstimateId: dup.id } } : { lead, customer, ...visit, priorQualifying: svcState.priorQualifying, groupedEstimate: svcState.groupedEstimate, perPropertyStreetScope: svcState.perPropertyStreetScope };
}
function buildSpotFlagStamp(lead, spec, spotFlag, actorName, completed) {
  const serviceDate = spotFlag.serviceDate || dateOnlyString(completed?.date);
  return {
    leadId: lead.id, serviceId: completed?.id || null, serviceDate, serviceKey: spotFlag.serviceKey, serviceLabel: spec.label,
    ...(spotFlag.observationKey ? { observationKey: spotFlag.observationKey, observationLabel: spotFlag.observationLabel || null } : {}),
    ...(spotFlag.grassType ? { grassType: spotFlag.grassType } : {}),
    ...(spotFlag.photoKey ? { photoId: spotFlag.photoId || null, photoKey: spotFlag.photoKey, showPhotoToCustomer: false } : {}),
    ...(spotFlag.technicianId ? { technicianId: spotFlag.technicianId } : {}),
    note: spotFlag.note || null, spottedBy: actorName, officeReviewRequired: true,
  };
}
function buildDraftEstimateData({ lead, spec, spotFlag, spottedBy, completed, engineInput, engineResult, priorQualifying, membershipSnapshot }) {
  const notePart = spotFlag.note ? `: ${spotFlag.note}` : '';
  const reviewNotes = spotFlag.note ? `Spotted on site by ${spottedBy}: ${spotFlag.note}` : `Spotted on site by ${spottedBy} during visit closeout.`;
  return JSON.stringify({
    engineInputs: stampPestCurveVersion(engineInput, engineResult), engineResult, ...bothShrubProgramsSaved(engineResult), lead_id: lead.id,
    ...(membershipSnapshot ? { membershipSnapshot } : {}),
    ...(priorQualifying.length ? { priorQualifyingServices: priorQualifying } : {}),
    fieldSpotFlag: buildSpotFlagStamp(lead, spec, spotFlag, spottedBy, completed),
    estimatorEngine: { version: 1, origin: 'field_spot_flag', lane: 'yellow', laneReasons: [`Field spot & flag by ${spottedBy} (${spec.label})${notePart} — office review required before sending`], reviewNotes },
  });
}
function buildDraftRow(args) {
  const { customer, property, spec, spotFlag, techId, address, engineInput, engineResult, totals, priorQualifying, membershipSnapshot } = args;
  const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || spotFlag.customerName || 'Customer';
  const tierKey = String(engineResult?.waveGuard?.tier || '').trim().toLowerCase();
  const waveguardTier = (priorQualifying.length && membershipSnapshot?.tierLabel) || TIERS[tierKey] || null;
  return {
    customer_id: customer.id, ...(property?.id ? { property_id: property.id } : {}), ...(techId ? { created_by_technician_id: techId } : {}),
    status: 'draft', source: 'field_spot_flag', pricing_authority: 'SERVER', service_interest: spec.label, category: engineInput.category,
    address: address || '', customer_name: name.slice(0, 100), customer_phone: customer.phone || null, customer_email: customer.email || null,
    monthly_total: totals.monthly, annual_total: totals.annual, onetime_total: totals.oneTime, waveguard_tier: waveguardTier,
    token: crypto.randomBytes(16).toString('hex'), expires_at: endOfETDayAfterDays(new Date(), DEDUPE_DAYS), notes: null,
    estimate_data: buildDraftEstimateData(args),
  };
}
async function loadDraftMembershipSnapshot(trx, ctx, engineResult) {
  const scopeArgs = ctx.groupedEstimate ? (ctx.perPropertyStreetScope ? { streetScope: ctx.perPropertyStreetScope } : { excludeExistingRows: true }) : {};
  const estData = {
    lineItems: engineResult.lineItems || [],
    recurring: { annualBeforeDiscount: Number(engineResult?.summary?.recurringAnnualBeforeDiscount || 0), annualAfterDiscount: Number(engineResult?.summary?.recurringAnnualAfterDiscount || 0) },
  };
  try {
    return await (ctx.deps.computeMembershipContext || computeMembershipContext)(trx, { customerId: ctx.customer.id, estData, ...scopeArgs, freezeExtensionPlan: false });
  } catch { return null; }
}
const resolveActorName = (actor) => String(actor?.technician?.name || '').trim() || (actor?.technicianId ? `Technician ${actor.technicianId}` : 'Field technician');
const insertedId = (row) => (typeof row === 'object' ? row?.id : row);
// Always prefer the original flagging technician and name recorded in the flag activity over a retrying actor.
const resolveTechId = (ctx) => ctx.spotFlag?.technicianId || ctx.actor?.technicianId || null;
const resolveSpottedBy = (ctx) => String(ctx.spotFlag?.spottedBy || '').trim() || resolveActorName(ctx.actor);
const resolveAutoFillSoldBy = (ctx) => ctx.deps?.autoFillSoldBy || autoFillSoldBy;
const targetLinePriceable = (engineResult, spec, totals) => {
  const target = (engineResult?.lineItems || []).find((l) => l?.service === spec.lineName || l?.service === spec.commLine);
  return Boolean(target && !target.quoteRequired && firstPos(totals.annual, totals.monthly, totals.oneTime));
};
async function insertSpotFlagDraft(trx, ctx, engine) {
  const engineInput = buildEngineInput({ serviceKey: ctx.spotFlag.serviceKey, dims: await resolveDims(trx, ctx), address: ctx.address, priorQualifying: ctx.priorQualifying });
  if (!engineInput) return { draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' };
  const engineResult = engine.generateEstimate(engineInput), totals = deriveTotals(engineResult);
  if (!targetLinePriceable(engineResult, ctx.spec, totals)) return { draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'unpriceable_line' };
  const membershipSnapshot = await loadDraftMembershipSnapshot(trx, ctx, engineResult);
  if (ctx.priorQualifying.length && !membershipSnapshot?.isExistingCustomer) return { draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'membership_context_unavailable' };
  const actorName = resolveActorName(ctx.actor), spottedBy = resolveSpottedBy(ctx), techId = resolveTechId(ctx);
  const draftRow = buildDraftRow({ ...ctx, engineInput, engineResult, totals, membershipSnapshot, actorName, spottedBy, techId });
  const [inserted] = await trx('estimates').insert(draftRow).returning(['id']);
  const estimateId = insertedId(inserted);
  if (!estimateId) return { draftQuoteStatus: 'error', draftCreated: false };
  if (!(await trx('leads').where({ id: ctx.lead.id }).whereNull('estimate_id').update({ estimate_id: estimateId }))) throw new Error('lead_link_conflict');
  await resolveAutoFillSoldBy(ctx)(trx, { id: estimateId, customer_id: draftRow.customer_id, address: draftRow.address, accepted_at: null, sold_by_source: null });
  return { draftQuoteStatus: 'draft_created', draftCreated: true, estimateId, actorName };
}
async function prepareSpotFlagDraftQuote(knex, spotFlag, { completed = {}, actor = {}, deps = {} } = {}) {
  if (featureGates.fastCompletePhase1Live?.() !== true) return { draftQuoteStatus: 'gate_off', draftCreated: false };
  const flag = spotFlag || {}, spec = QUOTABLE_SPOT_FLAG_SERVICES[flag.serviceKey];
  if (!spec || !knex || !flag.leadId || !flag.customerId) return { draftQuoteStatus: 'needs_office_scoping', draftCreated: false };
  const engine = deps.pricingEngine || pricingEngine;
  try {
    if (engine.needsSync && engine.needsSync() && (await engine.syncConstantsFromDB(knex)) === false) return { draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'pricing_config_unavailable' };
    const cachedLookup = await preReadCachedLookup(knex, { spotFlag: flag, completed, deps });
    const out = await runInTx(knex, async (trx) => { const e = await checkDraftEligibility(trx, { spotFlag: flag, spec, completed, deps }); return e.blocked || insertSpotFlagDraft(trx, { ...e, spec, spotFlag: flag, actor, completed, cachedLookup, deps }, engine); });
    if (!out.draftCreated) return out;
    await knex('lead_activities').insert({ lead_id: flag.leadId, activity_type: 'draft_estimate_created', description: `Office-review draft estimate prepared for ${spec.label}`, performed_by: out.actorName, metadata: JSON.stringify({ source: 'field_spot_flag', estimateId: out.estimateId, serviceKey: flag.serviceKey, officeReviewRequired: true }) }).catch(() => null);
    return { draftQuoteStatus: out.draftQuoteStatus, draftCreated: true, estimateId: out.estimateId };
  } catch (err) { logger.warn(`[completion] field spot & flag draft quote failed for lead ${flag.leadId}: ${err?.code || 'Error'}`); return { draftQuoteStatus: 'error', draftCreated: false }; }
}
module.exports = { QUOTABLE_SPOT_FLAG_SERVICES, DEDUPE_DAYS, prepareSpotFlagDraftQuote };
