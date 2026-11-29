/**
 * Positive-WDO treatment follow-up alert (owner 2026-11-28 "ok go").
 *
 * When a WDO inspection closes with "Visible evidence of WDO observed" and the
 * customer has no recent termite/WDO treatment estimate (30 days), raise ONE
 * internal office alert via raiseAdminAlert so a treatment quote goes out while
 * the real-estate inspection period is still active. Auto-closes in
 * admin-alert-relevance.js once a treatment estimate is handed off.
 *
 * Never sends any customer text or email; fail-soft after closeout commit.
 */

const defaultDb = require('../models/db');
const {
  raiseAdminAlert,
  cutAtWord,
  breaksAlertRules,
  MAX_HEADLINE_CHARS,
} = require('./admin-alert-compose');
const { parseEstimateData } = require('./estimate-service-lines');

const POSITIVE_WDO_FINDING = 'Visible evidence of WDO observed';
const RECENT_ESTIMATE_DAYS = 30;
const DEDUPE_PREFIX = 'wdo-positive-finding:';
const ALERT_CATEGORY = 'estimate';
const ALERT_AREA = 'Estimates';
const ALERT_DONE_WHEN = 'termite_estimate_sent';

const RODENT_KEY_RE = /rodent/i;
const WDO_INSPECTION_KEY_RE = /^(?:onetime_)?wdo(?:_inspection)?$/i;
const WDO_INSPECTION_TEXT_RE = /\bwdo\b|wood[\s-]+destroying\s+organism/i;
const TERMITE_TREATMENT_KEY_RE = /^(?:(?:commercial_)?termite_(?!inspection\b)\w+|(?:onetime_)?(?:boracare|bora_care)|foam_(?:drill|recurring)|trench(?:ing)?|preslab|pre_slab|sentricon|termidor|trelona)$/i;
const TERMITE_TREATMENT_TEXT_RE = /\b(termite\s+(?:treatment|bait|liquid|spot|trench|foam|monitor|bond|control|protection|barrier|pre-?treat|slab)|bora[\s-]*care|termidor|trelona|sentricon|advance\s+termite|liquid\s+trench|wood[\s-]*destroying\s+(?:treatment|borer\s+treatment)|powderpost\s+beetle\s+treatment)\b/i;

function parseFindings(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function isPositiveWdoProject(project) {
  if (!project || project.project_type !== 'wdo_inspection') return false;
  const findings = parseFindings(project.findings);
  return String(findings.wdo_finding || '').trim().toLowerCase() === POSITIVE_WDO_FINDING.toLowerCase();
}

function isExplicitTreatmentKey(key) {
  const clean = String(key || '').trim();
  if (!clean || RODENT_KEY_RE.test(clean) || WDO_INSPECTION_KEY_RE.test(clean)) return false;
  return TERMITE_TREATMENT_KEY_RE.test(clean);
}

function itemIsTermiteTreatment(line) {
  if (!line || typeof line !== 'object') return false;
  const key = String(line.serviceKey || line.service_key || line.service || line.key || '').trim();
  const text = `${line.name || ''} ${line.label || ''} ${line.title || ''}`.trim();
  if (RODENT_KEY_RE.test(key) || WDO_INSPECTION_KEY_RE.test(key)) return false;
  if (isExplicitTreatmentKey(key)) return true;
  if (WDO_INSPECTION_TEXT_RE.test(text) && !TERMITE_TREATMENT_TEXT_RE.test(text)) return false;
  return TERMITE_TREATMENT_TEXT_RE.test(text);
}

function recurringHasTermiteTreatment(data) {
  const inputs = data.inputs || {};
  const eng = data.engineInputs?.services || {};
  if (inputs.svcTermiteBait === true || eng.termite_bait || eng.termiteBait) return true;
  const rows = [
    ...(Array.isArray(data.result?.recurring?.services) ? data.result.recurring.services : []),
    ...(Array.isArray(data.engineResult?.recurring?.services) ? data.engineResult.recurring.services : []),
  ];
  return rows.some(itemIsTermiteTreatment);
}

// Read the raw priced one-time items BEFORE estimate-service-lines family
// normalization (which maps wdo_inspection to the generic 'termite' family).
function rawOneTimeItems(data) {
  return [
    ...(Array.isArray(data?.result?.oneTime?.items) ? data.result.oneTime.items : []),
    ...(Array.isArray(data?.result?.oneTime?.specItems) ? data.result.oneTime.specItems : []),
    ...(Array.isArray(data?.result?.specItems) ? data.result.specItems : []),
    ...(Array.isArray(data?.engineResult?.oneTime?.items) ? data.engineResult.oneTime.items : []),
    ...(Array.isArray(data?.engineResult?.oneTime?.specItems) ? data.engineResult.oneTime.specItems : []),
    ...(Array.isArray(data?.engineResult?.specItems) ? data.engineResult.specItems : []),
    ...(Array.isArray(data?.oneTimeServices) ? data.oneTimeServices : []),
  ];
}

// True when an estimate prices termite/WDO treatment work (never a WDO-only inspection or rodent bait).
function isTermiteTreatmentEstimate(estimate) {
  if (!estimate) return false;
  const data = parseEstimateData(estimate.estimate_data);
  if (!data) return false;
  return recurringHasTermiteTreatment(data) || rawOneTimeItems(data).some(itemIsTermiteTreatment);
}

async function hasRecentTermiteEstimate(knex, customerId, now = new Date()) {
  if (!customerId) return false;
  const cutoff = new Date(now.getTime() - RECENT_ESTIMATE_DAYS * 24 * 3600 * 1000);
  const { whereEstimateCustomerOwnership } = require('./call-commitments');
  const rows = await whereEstimateCustomerOwnership(knex('estimates'), customerId)
    .where('estimates.created_at', '>=', cutoff)
    .whereNull('estimates.archived_at')
    .whereNotIn('estimates.status', ['void', 'declined', 'expired', 'cancelled', 'canceled'])
    .select('estimates.id', 'estimates.estimate_data');
  return rows.some(isTermiteTreatmentEstimate);
}

function buildPositiveWdoAction(customer) {
  const first = String(customer?.first_name || '').trim();
  const last = String(customer?.last_name || '').trim();
  const shortName = first ? `${first}${last ? ` ${last[0].toUpperCase()}.` : ''}` : '';
  const maxActionChars = MAX_HEADLINE_CHARS - `${ALERT_AREA} — `.length;
  if (!shortName || breaksAlertRules(shortName)) return 'Quote WDO treatment after inspection';
  return cutAtWord(`Quote WDO treatment for ${shortName}`, maxActionChars);
}

async function notifyPositiveWdoFindingIfNeeded({
  project,
  customer = null,
  knex = defaultDb,
  now = new Date(),
} = {}) {
  if (!isPositiveWdoProject(project) || !project.customer_id) return { raised: false, reason: 'not_positive_wdo' };
  const alreadyQuoted = await hasRecentTermiteEstimate(knex, project.customer_id, now);
  if (alreadyQuoted) return { raised: false, reason: 'termite_estimate_exists' };

  const cust = customer || await knex('customers')
    .where({ id: project.customer_id })
    .first('id', 'first_name', 'last_name');
  const dedupeKey = `${DEDUPE_PREFIX}${project.id}`;
  const action = buildPositiveWdoAction(cust);
  const res = await raiseAdminAlert(
    ALERT_CATEGORY,
    {
      area: ALERT_AREA,
      action,
      why: 'WDO inspection found visible WDO evidence with no treatment quote on file.',
      severity: 'needs-you',
      who: 'person',
      subject: { type: 'customer', id: String(project.customer_id) },
      doneWhen: ALERT_DONE_WHEN,
      link: `/admin/projects?projectId=${encodeURIComponent(project.id)}`,
    },
    {
      dedupeKey,
      metadata: {
        dedupeKey,
        customerId: String(project.customer_id),
        projectId: String(project.id),
      },
    },
  );
  return { raised: Boolean(res && !res.suppressed), dedupeKey, result: res };
}

module.exports = {
  POSITIVE_WDO_FINDING,
  RECENT_ESTIMATE_DAYS,
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
  isPositiveWdoProject,
  isTermiteTreatmentEstimate,
  hasRecentTermiteEstimate,
  buildPositiveWdoAction,
  notifyPositiveWdoFindingIfNeeded,
};
