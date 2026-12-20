const defaultDb = require('../models/db');
const defaultLogger = require('./logger');
const featureGates = require('../config/feature-gates');
const { isCommercialServiceReport } = require('./service-report/commercial-partner-mode');
const { customerCopyViolations } = require('./service-report/technician-report-copy');
const { dateOnlyAtNoonUtc, validDateOnly } = require('../utils/date-only');
const { clean, maskEmail, visitAgreementScope, contractFamily, matchesVisitAgreement, serializePendingContract, fetchCustomerDocumentContracts } = require('./pending-visit-agreement');
const { isNonCustomerContract } = require('../config/contract-third-party');
const CUSTOMER_ELIGIBLE_STATUSES = new Set(['sent', 'viewed']);
const [CLOSEOUT_REMINDER_COOLDOWN_MS, PUBLIC_REPORT_RESEND_COOLDOWN_MS, ACTIVE_CLAIM_TTL_MS] = [12 * 3600e3, 5 * 60e3, 5 * 60e3];
const [UNLINKED_BEFORE_VISIT_MS, UNLINKED_AFTER_VISIT_MS] = [90 * 86400e3, 7 * 86400e3];
const [CLOSEOUT_CLAIM_EVENT, CLOSEOUT_SENT_EVENT, SUPERSEDED_EVENT] = ['closeout_reminder_claim', 'closeout_reminder_sent', 'superseded_reprocessed'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeHtml = (v) => clean(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const validContractEmail = (row) => { const e = clean(row?.recipient_email); return EMAIL_RE.test(e) ? e : ''; };
const isCloseoutGateOn = () => featureGates.closeoutUnsignedAgreementEmailLive?.() === true;
const resolveDeliverFn = (deliver) => deliver || require('./document-contract-delivery').deliverDocumentRequest;
function parseVisitDate(value) {
  if (!value) return null;
  const raw = typeof value === 'string' ? value.trim() : value;
  const dt = validDateOnly(raw) ? dateOnlyAtNoonUtc(raw) : new Date(raw);
  return Number.isNaN(dt.getTime()) ? null : dt;
}
function parseSnapshot(row) {
  let vars = row?.document_variables_snapshot;
  if (typeof vars === 'string') { try { vars = JSON.parse(vars); } catch { return null; } }
  return vars && typeof vars === 'object' ? vars : null;
}
async function isCustomerActive(customerId, db) {
  const row = customerId ? await db('customers').where({ id: customerId }).first('id', 'active', 'deleted_at').catch(() => null) : null;
  return Boolean(row && row.active !== false && !row.deleted_at);
}
async function isMultiPropertyCustomer(customerId, db) {
  if (!customerId) return false;
  const props = await db('customer_properties').where({ customer_id: customerId }).select('id').limit(2).catch(() => null);
  return props === null || props.length > 1;
}
async function resolveVisitContext(opts) {
  const db = opts.db || defaultDb;
  let estId = opts.sourceEstimateId || null;
  let vDate = parseVisitDate(opts.visitDate);
  if (opts.visitId && (!estId || !vDate)) {
    const row = await db('scheduled_services').where({ id: opts.visitId }).first('source_estimate_id', 'scheduled_date').catch(() => null);
    estId = estId || row?.source_estimate_id || null;
    vDate = vDate || parseVisitDate(row?.scheduled_date);
  }
  return { sourceEstimateId: estId, visitDate: vDate, multiProperty: await isMultiPropertyCustomer(opts.customerId, db) };
}
function snapshotScope(row) {
  const vars = parseSnapshot(row);
  return vars ? {
    visit: clean(vars.scheduled_service_id || vars.service_id || vars.visit_id || vars.visit?.id),
    est: clean(vars.estimate_id || vars.estimate?.id),
    prop: clean(vars.property_id || vars.property?.id || vars.service_address || vars.property?.address).toLowerCase(),
  } : { visit: '', est: '', prop: '' };
}
function matchesUnlinkedWindow(row, ctx) {
  if (ctx.multiProperty || !ctx.visitDate) return false;
  const vars = parseSnapshot(row);
  const snapDate = parseVisitDate(vars?.service?.date || vars?.service_date || vars?.agreement?.start_date);
  if (snapDate && Math.abs(snapDate - ctx.visitDate) > UNLINKED_AFTER_VISIT_MS) return false;
  const created = parseVisitDate(row.created_at);
  return Boolean(created && (created - ctx.visitDate) >= -UNLINKED_BEFORE_VISIT_MS && (created - ctx.visitDate) <= UNLINKED_AFTER_VISIT_MS);
}
function matchesCloseoutWindow(row, ctx, { visitId, sourceEstimateId }, scope) {
  const s = snapshotScope(row);
  if (visitId && s.visit === String(visitId)) return true;
  if (sourceEstimateId && s.est === String(sourceEstimateId)) return Boolean(scope?.family && scope.family !== 'other' && contractFamily(row) === scope.family);
  return matchesUnlinkedWindow(row, ctx);
}
const sameReplacementScope = (a, b) => (!a.prop || !b.prop || a.prop === b.prop) && (!a.visit || !b.visit || a.visit === b.visit) && (!a.est || !b.est || a.est === b.est);
function isSupersededByNewer(row, allContracts) {
  const rowScope = snapshotScope(row);
  return Boolean(row.document_template_key) && allContracts.some((o) => !isNonCustomerContract(o)
    && String(o.id) !== String(row.id) && o.document_template_key === row.document_template_key
    && ['sent', 'viewed', 'signed'].includes(clean(o.status).toLowerCase()) && new Date(o.created_at || 0) > new Date(row.created_at || 0) && sameReplacementScope(rowScope, snapshotScope(o)));
}
async function filterOutSupersededContracts(rows, allContracts, db) {
  if (!rows.length) return [];
  const superseded = await db('customer_contract_events').whereIn('contract_id', rows.map((r) => r.id)).where({ event_type: SUPERSEDED_EVENT }).select('contract_id');
  const badIds = new Set(superseded.map((e) => String(e.contract_id)));
  return rows.filter((r) => !badIds.has(String(r.id)) && !isSupersededByNewer(r, allContracts));
}
function isServiceAgreementContract(row) {
  const docType = clean(row?.document_template_document_type).toLowerCase();
  return docType ? docType === 'service_agreement' : clean(row?.document_template_key).toLowerCase().startsWith('service_agreement.');
}
const safeAgreementTitle = (title) => (clean(title) && customerCopyViolations(clean(title)).length === 0 ? clean(title) : 'Service Agreement');
function serializeCloseoutContract(row, now) {
  const email = validContractEmail(row);
  if (!email) return null;
  const { id, title, status, isExpired } = serializePendingContract({ ...row, customer_email: null }, now);
  return { id, title: safeAgreementTitle(title), status, isExpired, recipientEmailHint: maskEmail(email) };
}
function isEffectivelyLive(row, now) {
  if (isNonCustomerContract(row)) return false;
  if (!CUSTOMER_ELIGIBLE_STATUSES.has(clean(row?.status).toLowerCase())) return false;
  const exp = row?.share_token_expires_at ? new Date(row.share_token_expires_at) : null;
  return !exp || Number.isNaN(exp.getTime()) || exp >= now;
}
async function loadCloseoutPendingAgreements(options = {}) {
  const db = options.db || defaultDb;
  const now = options.now || new Date();
  if (!isCloseoutGateOn() || !options.customerId || !(await isCustomerActive(options.customerId, db))) return [];
  const scope = visitAgreementScope({ serviceType: options.serviceType || '', serviceKey: options.serviceKey || '' });
  const ctx = await resolveVisitContext({ sourceEstimateId: options.sourceEstimateId, visitId: options.visitId, visitDate: options.visitDate, customerId: options.customerId, db });
  const ids = { visitId: options.visitId || null, sourceEstimateId: ctx.sourceEstimateId };
  const allContracts = await fetchCustomerDocumentContracts(options.customerId, db);
  const customerContracts = allContracts.filter((r) => !isNonCustomerContract(r));
  const candidates = customerContracts.filter((r) => isEffectivelyLive(r, now) && isServiceAgreementContract(r) && Boolean(validContractEmail(r)) && matchesVisitAgreement(r, scope, { ...ids, now }) && matchesCloseoutWindow(r, ctx, ids, scope));
  return (await filterOutSupersededContracts(candidates, customerContracts, db)).map((row) => serializeCloseoutContract(row, now)).filter(Boolean);
}
async function buildCloseoutPendingAgreementAppend(options = {}) {
  if (!isCloseoutGateOn() || !options.customerId) return null;
  const [target] = await loadCloseoutPendingAgreements(options);
  if (!target) return null;
  const label = clean(target.title) || 'service agreement';
  const anchor = clean(options.reportUrl) ? `${clean(options.reportUrl)}#pending-agreement` : null;
  const msg = `Your ${label} is still awaiting your signature. Check your email for your Waves signing link, or `;
  return anchor
    ? { html: `<strong>Action needed:</strong> ${escapeHtml(msg)}<a href="${escapeHtml(anchor)}" style="color:#0F6CBD;font-weight:600;text-decoration:underline;">request a fresh link from your service report</a>.`, text: `Action needed: ${msg}request a fresh link from your service report: ${anchor}`, contracts: [target] }
    : { html: `<strong>Action needed:</strong> ${escapeHtml(`${msg}reply to this email and we will resend it right away.`)}`, text: `Action needed: ${msg}reply to this email and we will resend it right away.`, contracts: [target] };
}
function parseEventMeta(ev) {
  let m = ev?.metadata;
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch { return null; } }
  return m && typeof m === 'object' ? m : null;
}
function isCooldownDeliveryEvent(ev, actorType) {
  if (!ev) return false;
  if (ev.event_type === 'email_sent' || ev.event_type === CLOSEOUT_SENT_EVENT) return true;
  if (actorType === 'system' && ev.event_type === 'share_link_created') return !parseEventMeta(ev)?.deliveryGenerated;
  if (actorType === 'system' && ['sms_sent', 'viewed', 'reminder_sent'].includes(ev.event_type)) return true;
  return ev.event_type === 'reminder_sent' && clean(parseEventMeta(ev)?.channel).toLowerCase() === 'email';
}
async function hasActiveSendOrCooldown(trx, contractId, cooldownMs, now, actorType) {
  const [emailCutoff, claimCutoff, schedCutoff] = [new Date(now - cooldownMs), new Date(now - ACTIVE_CLAIM_TTL_MS), new Date(now - 2 * 3600e3)];
  const rows = await trx('customer_contract_events').where({ contract_id: contractId })
    .whereIn('event_type', ['email_sent', 'sms_sent', 'share_link_created', 'viewed', 'reminder_sent', 'reminder_claimed', CLOSEOUT_SENT_EVENT, CLOSEOUT_CLAIM_EVENT])
    .where('created_at', '>=', new Date(Math.min(emailCutoff, claimCutoff, schedCutoff))).select('id', 'event_type', 'metadata', 'created_at');
  const doneOffsets = new Set(rows.filter((e) => e.event_type === 'reminder_sent').map((e) => clean(parseEventMeta(e)?.reminderOffsetDays)).filter(Boolean));
  return rows.some((ev) => {
    const dt = new Date(ev.created_at);
    if (ev.event_type === CLOSEOUT_CLAIM_EVENT) return dt >= claimCutoff;
    if (ev.event_type === 'reminder_claimed') return dt >= schedCutoff && !doneOffsets.has(clean(parseEventMeta(ev)?.reminderOffsetDays));
    return dt >= emailCutoff && isCooldownDeliveryEvent(ev, actorType);
  });
}
async function claimContractEmailSend({ contractId, customerId, actorType, cooldownMs, db = defaultDb, now = new Date() }) {
  const runClaim = async (trx) => {
    if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['closeout_agreement_send', String(contractId)]);
    if (!(await isCustomerActive(customerId, trx))) return { claimed: false, reason: 'ineligible' };
    const liveRow = await trx('customer_contracts').where({ id: contractId, customer_id: customerId }).first('id', 'status', 'recipient_email', 'recipient_type', 'share_token_expires_at');
    if (!isEffectivelyLive(liveRow, now) || !validContractEmail(liveRow)) return { claimed: false, reason: 'ineligible' };
    if (await trx('customer_contract_events').where({ contract_id: liveRow.id, event_type: SUPERSEDED_EVENT }).first('id')) return { claimed: false, reason: 'ineligible' };
    if (await hasActiveSendOrCooldown(trx, contractId, cooldownMs, now, actorType)) return { claimed: false, reason: 'cooldown' };
    const inserted = await trx('customer_contract_events').insert({
      contract_id: contractId, customer_id: customerId, event_type: CLOSEOUT_CLAIM_EVENT,
      actor_type: actorType, metadata: JSON.stringify({ channel: 'email' }), created_at: now,
    }).returning('id');
    return { claimed: true, claimId: Array.isArray(inserted) ? (inserted[0]?.id ?? inserted[0]) : null, recipientEmail: validContractEmail(liveRow) };
  };
  return typeof db.transaction === 'function' ? db.transaction(runClaim) : runClaim(db);
}
async function finalizeContractEmailClaim(claimId, { ok, db = defaultDb }) {
  if (!claimId) return;
  const q = db('customer_contract_events').where({ id: claimId, event_type: CLOSEOUT_CLAIM_EVENT });
  await (ok ? q.update({ event_type: CLOSEOUT_SENT_EVENT }) : q.del()).catch(() => {});
}
async function deliverClaimedContract(contract, { customerId, deliverFn, req, actorType, cooldownMs, db, now }) {
  const claim = await claimContractEmailSend({ contractId: contract.id, customerId, actorType, cooldownMs, db, now });
  if (!claim.claimed) return { ok: false, reason: claim.reason };
  try {
    const res = await deliverFn(contract.id, { ...req, actorType }, {
      channel: 'email', action: 'reminder', expectedCustomerId: customerId, expectedRecipientEmail: claim.recipientEmail,
      requireLiveUnexpired: true, deliverySource: 'closeout_reminder',
    });
    await finalizeContractEmailClaim(claim.claimId, { ok: Boolean(res?.ok), db });
    return res?.ok ? { ok: true, sentTo: maskEmail(claim.recipientEmail) } : { ok: false, reason: 'delivery_failed', code: res?.code || 'delivery_failed' };
  } catch (err) {
    await finalizeContractEmailClaim(claim.claimId, { ok: false, db });
    throw err;
  }
}
async function triggerCloseoutPendingAgreementReminder(options = {}) {
  const { db = defaultDb, logger = defaultLogger, now = new Date(), cooldownMs = CLOSEOUT_REMINDER_COOLDOWN_MS } = options;
  if (!isCloseoutGateOn() || !options.customerId) return { attempted: 0, sent: 0, skippedCooldown: 0 };
  try {
    const contracts = await loadCloseoutPendingAgreements({ ...options, db, now });
    const target = options.contractId ? contracts.find((c) => String(c.id) === String(options.contractId)) : contracts[0];
    if (!target) return { attempted: 0, sent: 0, skippedCooldown: 0 };
    const req = { user: null, ip: null, actorType: 'system', get: () => 'waves-closeout-agreement-reminder' };
    const out = await deliverClaimedContract(target, { customerId: options.customerId, deliverFn: resolveDeliverFn(options.deliver), req, actorType: 'system', cooldownMs, db, now });
    return { attempted: 1, sent: out.ok ? 1 : 0, skippedCooldown: out.reason === 'cooldown' ? 1 : 0 };
  } catch (err) {
    logger.warn(`[closeout-pending-agreement] closeout reminder skipped (code=${err?.code || 'none'})`);
    return { attempted: 0, sent: 0, skippedCooldown: 0, failed: true };
  }
}
async function requestPublicReportAgreementEmail(options = {}) {
  const { db = defaultDb, now = new Date(), cooldownMs = PUBLIC_REPORT_RESEND_COOLDOWN_MS } = options;
  if (!isCloseoutGateOn() || !options.customerId || !options.contractId) return { ok: false, status: 404, error: 'Report not found' };
  const target = (await loadCloseoutPendingAgreements({ ...options, db, now })).find((i) => String(i.id) === String(options.contractId));
  if (!target) return { ok: false, status: 404, error: 'Report not found' };
  const out = await deliverClaimedContract(target, { customerId: options.customerId, deliverFn: resolveDeliverFn(options.deliver), req: options.req || {}, actorType: 'customer', cooldownMs, db, now });
  if (out.ok) return { ok: true, status: 200, sentTo: out.sentTo, title: target.title };
  if (out.reason === 'cooldown') return { ok: false, status: 429, code: 'cooldown', error: 'A signing link was just emailed. Please check your inbox or try again in a few minutes.' };
  if (out.reason === 'ineligible') return { ok: false, status: 404, error: 'Report not found' };
  return { ok: false, status: 503, code: out.code || 'delivery_failed', error: 'Could not email the signing link right now. Please call Waves for help.' };
}
async function loadStrictPropertyForAgreement(service, db) {
  let propertyId = service.scheduled_property_id || null;
  if (!propertyId && service.scheduled_service_id) propertyId = (await db('scheduled_services').where({ id: service.scheduled_service_id }).first('property_id'))?.property_id || null;
  return propertyId ? db('customer_properties').where({ id: propertyId }).first('property_type') : null;
}
async function isServiceCommercialForAgreement(service, { isCommercialServiceReport: classify = isCommercialServiceReport, db = defaultDb } = {}) {
  if (!service?.customer_id || typeof classify !== 'function') return true;
  try {
    const [property, customer] = await Promise.all([loadStrictPropertyForAgreement(service, db), db('customers').where({ id: service.customer_id }).first('property_type', 'company_name', 'active', 'deleted_at')]);
    return (customer && customer.active !== false && !customer.deleted_at) ? classify({ service, customer, property }) : true;
  } catch { return true; }
}
async function loadLiveReportPendingAgreements({ mode, preview, isCommercial, service, data = {}, db = defaultDb }) {
  if (!isCloseoutGateOn() || mode !== 'live' || preview || isCommercial || !service?.customer_id) return [];
  return loadCloseoutPendingAgreements({ customerId: service.customer_id, serviceType: service.service_type || data.serviceType, visitId: service.scheduled_service_id, visitDate: service.service_date || data.serviceDate, db }).catch(() => []);
}
async function buildReportEmailPendingAgreementAppend({ recipients, service, data = {}, reportUrl, db = defaultDb, logger = defaultLogger }) {
  if (!isCloseoutGateOn() || !Array.isArray(recipients) || !recipients.some((r) => r.role === 'primary')) return null;
  if (await isServiceCommercialForAgreement(service, { db })) return null;
  try {
    return await buildCloseoutPendingAgreementAppend({ customerId: service.customer_id, serviceType: service.service_type || data.serviceType, visitId: service.scheduled_service_id, visitDate: service.service_date || data.serviceDate, reportUrl, db });
  } catch (err) {
    logger.warn(`[report-email] pending agreement note skipped (code=${err?.code || 'none'})`);
    return null;
  }
}
async function maybeTriggerCloseoutReminder(pendingAgreementAppend, opts = {}) {
  const contractId = pendingAgreementAppend?.contracts?.[0]?.id;
  return contractId ? triggerCloseoutPendingAgreementReminder({ ...opts, contractId }) : null;
}
module.exports = {
  CLOSEOUT_REMINDER_COOLDOWN_MS, PUBLIC_REPORT_RESEND_COOLDOWN_MS, ACTIVE_CLAIM_TTL_MS,
  CLOSEOUT_CLAIM_EVENT, CLOSEOUT_SENT_EVENT, SUPERSEDED_EVENT, isCloseoutGateOn, isServiceCommercialForAgreement,
  loadCloseoutPendingAgreements, loadLiveReportPendingAgreements, buildCloseoutPendingAgreementAppend,
  buildReportEmailPendingAgreementAppend, triggerCloseoutPendingAgreementReminder, maybeTriggerCloseoutReminder, requestPublicReportAgreementEmail,
};
