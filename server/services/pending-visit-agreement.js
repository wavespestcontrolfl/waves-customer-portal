const defaultDb = require('../models/db');
const { documentRequiresSignature } = require('./contracts');
const { frozenPropertyAddress, isNonCustomerContract, isThirdPartyContract } = require('../config/contract-third-party');
const { normalizeLeadAddress, splitStreetLineUnit, unitLineValueKey } = require('../utils/address-normalizer');

const TERMINAL_STATUSES = new Set(['signed', 'cancelled', 'voided']);
const STAFF_OPEN_STATUSES = new Set(['draft', 'sent', 'viewed', 'expired']);
const MATCH_LOOKBACK_DAYS = 180;

const PURE_INSPECTION_RE = /\b(wdo\s*inspection|termite\s*inspection|wood[-\s]?destroying\s*organism\s*inspection|real\s*estate\s*inspection|13645)\b/i;
const WOOD_TREATMENT_RE = /\b(bora[-\s]?care|boracare|borate|wood\s*treatment)\b/i;
const TERMITE_PROGRAM_RE = /\b(termite|wdo|drywood|subterranean|pre[-\s]?slab|termiticide|bait\s*station)\b/i;
// Matches the library and document keys too (powderpost_beetle, service_agreement.powderpost_beetle_heat).
const BEETLE_RE = /powder[-\s]?post/i;
const BED_BUG_RE = /\b(bed\s*bug|bedbug)\b/i;
const COMMERCIAL_RE = /\bcommercial\b/i;
const LAWN_RE = /\b(lawn|turf|fertiliz|ornamental|tree\s*&?\s*shrub|weed\s*control)\b/i;
const MOSQUITO_RE = /\b(mosquito|misting)\b/i;
const RODENT_RE = /\b(rodent|exclusion|trapping|rat|mice|mouse)\b/i;
// Read in this order, after the inspection, wood, beetle and termite tests.
const TEXT_FAMILIES = [[COMMERCIAL_RE, 'commercial'], [BED_BUG_RE, 'bed_bug'], [RODENT_RE, 'rodent'], [MOSQUITO_RE, 'mosquito']];
const PEST_RE = /\b(pest|roach|cockroach|ant|spider|flea|tick|wasp|bee|waveguard)\b/i;

function clean(value) {
  return String(value || '').trim();
}

function maskEmail(email) {
  const raw = clean(email).toLowerCase();
  const at = raw.indexOf('@');
  if (at <= 0 || at >= raw.length - 1) return null;
  return `${raw[0]}***@${raw.slice(at + 1)}`;
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function classifyServiceFamily(text, category = '') {
  const combined = `${clean(text)} ${clean(category)}`.trim();
  if (!combined) return 'other';
  if (PURE_INSPECTION_RE.test(combined)) return 'wdo_inspection';
  if (WOOD_TREATMENT_RE.test(combined)) return 'wood_treatment';
  // Beetle work is in the termite category, but a termite agreement does not cover it: only the text is read here. Heat at the
  // home has its own agreement. Furniture sent out has none, so it asks for none.
  if (BEETLE_RE.test(text) && !TERMITE_PROGRAM_RE.test(text)) return /furniture/i.test(text) ? 'other' : 'beetle_heat';
  if (TERMITE_PROGRAM_RE.test(combined) || clean(category).toLowerCase() === 'termite') return 'termite_program';
  const named = TEXT_FAMILIES.find(([re]) => re.test(combined));
  if (named) return named[1];
  if (LAWN_RE.test(combined) || clean(category).toLowerCase() === 'lawn') return 'lawn';
  if (PEST_RE.test(combined) || clean(category).toLowerCase() === 'pest') return 'pest';
  return 'other';
}

function visitAgreementScope({ serviceType = '', serviceKey = '', completionProfile = null } = {}) {
  const category = completionProfile?.category || '';
  const text = `${clean(serviceType)} ${clean(serviceKey)}`.trim();
  const isPureInspection = PURE_INSPECTION_RE.test(text);
  const family = classifyServiceFamily(text, isPureInspection ? '' : category);
  const requiresWrittenAgreement = ['wood_treatment', 'termite_program', 'beetle_heat'].includes(family) && !isPureInspection;
  return { family, requiresWrittenAgreement };
}

function contractFamily(row = {}) {
  const text = [row.document_template_key, row.title, row.service_name, row.document_template_category]
    .filter(Boolean).join(' ');
  return classifyServiceFamily(text, row.document_template_category || '');
}

function isContractExpired(row = {}, now = new Date()) {
  if (!row.share_token_expires_at) return false;
  const expires = new Date(row.share_token_expires_at);
  return !Number.isNaN(expires.getTime()) && expires < now;
}

function isRecentEnough(row = {}, now = new Date()) {
  const stamp = row.updated_at || row.created_at;
  if (!stamp) return true;
  const dt = new Date(stamp);
  if (Number.isNaN(dt.getTime())) return true;
  return (now.getTime() - dt.getTime()) <= MATCH_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
}

function firstNonEmpty(values) {
  return values.map(clean).find(Boolean) || '';
}

function explicitVisitLinkVerdict(row = {}, { visitId = null, sourceEstimateId = null } = {}) {
  const vars = parseJsonObject(row.document_variables_snapshot);
  const linkedVisitId = firstNonEmpty([vars.scheduled_service_id, vars.service_id, vars.visit_id, vars.visit?.id]);
  const linkedEstimateId = firstNonEmpty([vars.estimate_id, vars.estimate?.id]);
  if (linkedVisitId) return visitId && linkedVisitId === String(visitId) ? 'match' : 'mismatch';
  if (linkedEstimateId) return sourceEstimateId && linkedEstimateId === String(sourceEstimateId) ? 'match' : 'mismatch';
  return 'none';
}

function familyAllowsVisit(rowFamily, visitFamily, allowGeneric) {
  if (!visitFamily || visitFamily === 'other') return allowGeneric;
  return rowFamily === visitFamily || (allowGeneric && rowFamily === 'other');
}

function matchesVisitAgreement(row, scope, opts) {
  if (!row || row.contract_type !== 'document_template' || !documentRequiresSignature(row)) return false;
  const linkVerdict = explicitVisitLinkVerdict(row, opts);
  if (linkVerdict === 'mismatch') return false;
  const isLinked = linkVerdict === 'match';
  if (!isLinked && !isRecentEnough(row, opts?.now)) return false;
  return familyAllowsVisit(contractFamily(row), scope?.family, isLinked);
}

function serializePendingContract(row, now = new Date()) {
  const rawStatus = clean(row.status || 'draft').toLowerCase();
  const expired = !TERMINAL_STATUSES.has(rawStatus) && (rawStatus === 'expired' || isContractExpired(row, now));
  const recipientEmail = clean(row.recipient_email || row.customer_email);
  return {
    id: row.id,
    title: clean(row.title) || 'Service Agreement',
    status: expired ? 'expired' : rawStatus,
    rawStatus,
    isExpired: expired,
    sharedAt: row.shared_at || null,
    expiresAt: row.share_token_expires_at || null,
    recipientEmailHint: maskEmail(recipientEmail),
    canResend: Boolean(recipientEmail) && !TERMINAL_STATUSES.has(rawStatus),
  };
}

async function fetchCustomerDocumentContracts(customerId, db = defaultDb) {
  if (!customerId) return [];
  return db('customer_contracts as cc')
    .leftJoin('document_templates as dt', 'cc.document_template_id', 'dt.id')
    .leftJoin('customers as c', 'cc.customer_id', 'c.id')
    .where('cc.customer_id', customerId)
    .where('cc.contract_type', 'document_template')
    .select(
      'cc.id', 'cc.customer_id', 'cc.contract_type', 'cc.title', 'cc.status',
      'cc.service_name', 'cc.recipient_email', 'cc.recipient_type', 'cc.signing_authority_attested',
      'cc.shared_at', 'cc.share_token_expires_at',
      'cc.signed_at', 'cc.created_at', 'cc.updated_at', 'cc.document_template_key',
      'cc.document_variables_snapshot', 'cc.requires_signature_snapshot',
      'dt.requires_signature as document_template_requires_signature',
      'dt.category as document_template_category', 'dt.document_type as document_template_document_type',
      'c.email as customer_email',
    )
    .orderBy('cc.created_at', 'desc')
    .limit(50);
}

function normalizeAddressRecord(input) {
  if (!input) return null;
  const parsed = typeof input === 'string'
    ? normalizeLeadAddress({ raw: input })
    : normalizeLeadAddress(input);
  if (!parsed.line1 || parsed.unitConflict) return null;
  let street = parsed.line1;
  let unitRaw = parsed.line2 || '';
  if (!unitRaw) {
    const peeled = splitStreetLineUnit(street);
    if (peeled?.unit) {
      street = peeled.street;
      unitRaw = peeled.unit;
    }
  }
  if (!clean(street)) return null;
  return {
    line1: clean(street).toLowerCase(),
    unit: unitLineValueKey(unitRaw),
    city: parsed.city.toLowerCase(),
    state: parsed.state.toLowerCase(),
    zip: parsed.zip,
  };
}

function visitAddressInput(visit = {}) {
  const raw = firstNonEmpty([
    visit.service_address,
    visit.serviceAddress,
    visit.property_address,
    visit.propertyAddress,
    visit.address,
  ]);
  if (raw) {
    return {
      raw,
      line2: visit.service_address_line2 || visit.property_address_line2 || visit.address_line2 || '',
    };
  }
  const candidates = [
    [visit.service_address_line1, visit.service_address_line2, visit.service_address_city, visit.service_address_state, visit.service_address_zip],
    [visit.property_address_line1, visit.property_address_line2, visit.property_city, visit.property_state, visit.property_zip],
    [visit.address_line1, visit.address_line2, visit.city, visit.state, visit.zip],
    !visit.property_id
      ? [visit.customer_address_line1, visit.customer_address_line2, visit.customer_city, visit.customer_state, visit.customer_zip]
      : [],
  ];
  const hit = candidates.find(([line1]) => clean(line1));
  if (!hit) return null;
  const [line1, line2, city, state, zip] = hit;
  return { line1, line2, city, state, zip };
}

function addressesMatchExactly(a, b) {
  if (!a || !b || a.line1 !== b.line1 || a.unit !== b.unit) return false;
  if (a.zip && b.zip) return a.zip === b.zip;
  if (a.city && b.city) return a.city === b.city && (!a.state || !b.state || a.state === b.state);
  return !a.zip && !b.zip && !a.city && !b.city;
}

function isSignedAgreementSatisfied(row, visit = {}) {
  if (clean(row.status).toLowerCase() !== 'signed') return false;
  if (!isThirdPartyContract(row)) return !isNonCustomerContract(row);
  if (row.signing_authority_attested !== true) return false;
  const contractAddr = normalizeAddressRecord(frozenPropertyAddress(row, null, ''));
  const targetAddr = normalizeAddressRecord(visitAddressInput(visit));
  return addressesMatchExactly(contractAddr, targetAddr);
}

async function hasLegacySignedAgreementDoc(customerId, family, db = defaultDb) {
  if (!customerId || !family || family === 'other') return false;
  const rows = await db('customer_documents')
    .where({ customer_id: customerId, document_type: 'service_agreement' })
    .select('id', 'title', 'file_name', 'description')
    .limit(25)
    .catch(() => []);
  return rows.some((doc) => classifyServiceFamily(`${clean(doc.title)} ${clean(doc.file_name)} ${clean(doc.description)}`) === family);
}

async function loadVisitAgreementStatus(visit = {}, { db = defaultDb, completionProfile = null, now = new Date() } = {}) {
  const scope = visitAgreementScope({
    serviceType: visit.service_type || visit.serviceType,
    serviceKey: visit.service_key_snapshot || visit.serviceKey,
    completionProfile,
  });
  const customerId = visit.customer_id || visit.customerId;
  if (!customerId) {
    return { status: 'ok', requiresAgreement: scope.requiresWrittenAgreement, signedCount: 0, contracts: [] };
  }

  const allContracts = await fetchCustomerDocumentContracts(customerId, db);
  const matching = allContracts.filter((row) => matchesVisitAgreement(row, scope, {
    visitId: visit.id,
    sourceEstimateId: visit.source_estimate_id || visit.sourceEstimateId,
    now,
  }));

  const signedMatches = matching.filter((row) => isSignedAgreementSatisfied(row, visit, {
    visitId: visit.id,
    sourceEstimateId: visit.source_estimate_id || visit.sourceEstimateId,
  }));
  const openMatches = matching
    .filter((row) => !isNonCustomerContract(row) && STAFF_OPEN_STATUSES.has(clean(row.status).toLowerCase()))
    .map((row) => serializePendingContract(row, now));

  if (openMatches.length > 0) {
    return {
      status: openMatches.every((item) => item.isExpired) ? 'expired' : 'unsigned',
      requiresAgreement: scope.requiresWrittenAgreement,
      signedCount: signedMatches.length,
      contracts: openMatches,
    };
  }

  if (scope.requiresWrittenAgreement && signedMatches.length === 0) {
    if (!(await hasLegacySignedAgreementDoc(customerId, scope.family, db))) {
      return { status: 'missing', requiresAgreement: true, signedCount: 0, contracts: [] };
    }
  }

  return { status: 'ok', requiresAgreement: scope.requiresWrittenAgreement, signedCount: signedMatches.length, contracts: [] };
}

function formatResendOutcome(result, fallbackEmail) {
  if (result && result.ok) {
    return { ok: true, status: 200, sentTo: maskEmail(result.delivery?.recipient || fallbackEmail) };
  }
  return { ok: false, status: 422, error: result?.error || 'Could not resend signing link', code: result?.code };
}

async function resendVisitAgreementEmail(options) {
  const opts = options || {};
  const db = opts.db || defaultDb;
  const cid = clean(opts.contractId);
  if (!cid) return { ok: false, status: 400, error: 'contractId is required' };
  const svc = await db('scheduled_services').where({ id: opts.serviceId }).first('id', 'customer_id');
  if (!svc) return { ok: false, status: 404, error: 'Service not found' };
  const contract = await db('customer_contracts')
    .where({ id: cid, customer_id: svc.customer_id, contract_type: 'document_template' })
    .first('id', 'status', 'recipient_email', 'recipient_type');
  if (!contract) return { ok: false, status: 404, error: 'Agreement not found for this visit' };
  if (isNonCustomerContract(contract)) {
    return {
      ok: false,
      status: 422,
      code: 'THIRD_PARTY_RESEND_UNSUPPORTED',
      error: 'Non-customer agreements must be managed from the Contracts page.',
    };
  }
  if (TERMINAL_STATUSES.has(clean(contract.status).toLowerCase())) {
    return { ok: false, status: 409, error: 'This agreement is no longer awaiting a signature.' };
  }
  const deliverFn = opts.deliver || require('./document-contract-delivery').deliverDocumentRequest;
  const result = await deliverFn(contract.id, opts.req || {}, { channel: 'email', action: 'reminder' });
  return formatResendOutcome(result, contract.recipient_email);
}

module.exports = {
  TERMINAL_STATUSES,
  clean,
  maskEmail,
  visitAgreementScope,
  contractFamily,
  matchesVisitAgreement,
  serializePendingContract,
  fetchCustomerDocumentContracts,
  loadVisitAgreementStatus,
  resendVisitAgreementEmail,
};
