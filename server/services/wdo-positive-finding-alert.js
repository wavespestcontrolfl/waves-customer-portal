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
const { storedEstimateContainer, proposalIsAuthoritative } = require('./estimate-result-container');

const POSITIVE_WDO_FINDING = 'Visible evidence of WDO observed';
const RECENT_ESTIMATE_DAYS = 30;
const DEDUPE_PREFIX = 'wdo-positive-finding:';
const ALERT_CATEGORY = 'estimate';
const ALERT_AREA = 'Estimates';
const ALERT_DONE_WHEN = 'termite_estimate_sent';

const RODENT_KEY_RE = /rodent/i;
const WDO_INSPECTION_KEY_RE = /^(?:onetime_)?wdo(?:_inspection)?$/i;
const WDO_INSPECTION_TEXT_RE = /\bwdo\b|wood[\s-]+destroying\s+organism/i;
const TERMITE_TREATMENT_KEY_RE = /^(?:(?:commercial_)?termite_(?!inspection\b)\w+|(?:onetime_)?(?:boracare|bora_care|trench(?:ing)?|preslab|pre_slab(?:_termiticide|_termidor)?)|foam_(?:drill|recurring)|sentricon|termidor|trelona)$/i;
const TERMITE_TREATMENT_TEXT_RE = /\b(termite\s+(?:treatment|bait|liquid|spot|trench(?:ing)?|foam|monitor|bond|control|protection|barrier|pre-?treat|slab)|bora[\s-]*care|termidor|trelona|sentricon|advance\s+termite|liquid\s+trench|trenching|pre[\s-]*slab|wood[\s-]*destroying\s+(?:treatment|borer\s+treatment)|powderpost\s+beetle\s+treatment)\b/i;
const PRICE_KEYS = [
  'price', 'amount', 'total', 'priceAfterDiscount', 'onetime', 'oneTime', 'oneTimePrice',
  'mo', 'monthly', 'monthlyPrice', 'monthlyTotal', 'monthly_total', 'perMonth', 'pricePerMonth',
  'annual', 'annualTotal', 'perVisit', 'pricePerVisit', 'unitPrice',
];
const UNPRICED_KINDS = new Set(['quote_required', 'discount', 'included']);
const INPUT_TERMITE_KEYS = [
  'svcTermiteBait', 'svcTrenching', 'svcBoracare', 'svcPreslab', 'svcFoam', 'svcFoamRecurring',
];
const ENGINE_TERMITE_KEYS = [
  'termite', 'termite_bait', 'termiteBait', 'termite_foam', 'termiteFoam',
  'trenching', 'boracare', 'bora_care', 'boraCare',
  'preslab', 'pre_slab', 'preSlabTermiticide', 'pre_slab_termiticide',
  'foam_drill', 'foam_recurring',
];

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

// Mirrors the official FDACS-13645 Section 2 predicate in admin-projects.js and wdo-report-pdf.js.
function isPositiveWdoProject(project) {
  if (!project || project.project_type !== 'wdo_inspection') return false;
  const findings = parseFindings(project.findings);
  const normalized = String(findings.wdo_finding || '').trim().toLowerCase();
  return !normalized.startsWith('no visible') && normalized.startsWith('visible');
}

function isExplicitTreatmentKey(key) {
  const clean = String(key || '').trim();
  if (!clean || RODENT_KEY_RE.test(clean) || WDO_INSPECTION_KEY_RE.test(clean)) return false;
  return TERMITE_TREATMENT_KEY_RE.test(clean);
}

function isPricedLine(line) {
  if (!line || typeof line !== 'object') return false;
  if (line.quoteRequired === true || line.onProg === true || line.includedOnProgram === true) return false;
  if (UNPRICED_KINDS.has(line.kind)) return false;
  const hasPriceKey = PRICE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(line, k));
  if (!hasPriceKey) return true;
  return PRICE_KEYS.some((k) => {
    const v = line[k];
    if (v === null || v === undefined || v === '') return false;
    const n = Number(v);
    return Number.isFinite(n) && n > 0;
  });
}

function lineMatchesTermiteTreatment(line) {
  if (!line || typeof line !== 'object') return false;
  const key = String(line.serviceKey || line.service_key || line.service || line.key || '').trim();
  const text = `${line.name || ''} ${line.label || ''} ${line.title || ''} ${line.description || ''}`.trim();
  if (RODENT_KEY_RE.test(key) || WDO_INSPECTION_KEY_RE.test(key)) return false;
  if (isExplicitTreatmentKey(key)) return true;
  if (WDO_INSPECTION_TEXT_RE.test(text) && !TERMITE_TREATMENT_TEXT_RE.test(text)) return false;
  return TERMITE_TREATMENT_TEXT_RE.test(text);
}

function itemIsTermiteTreatment(line) {
  return lineMatchesTermiteTreatment(line) && isPricedLine(line);
}

function flattenLists(lists) {
  return lists.flatMap((list) => (Array.isArray(list) ? list : []));
}

function normalizeProposalProgram(program) {
  if (!program || typeof program !== 'object') return program;
  if (String(program.service || '').trim().toLowerCase() === 'termite') {
    return { ...program, service: 'termite_bait' };
  }
  return program;
}

function proposalLines(proposal) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const bldgLines = list(proposal?.buildings).flatMap((b) => list(b?.lineItems));
  const progLines = list(proposal?.programs).flatMap((p) => [
    normalizeProposalProgram(p),
    ...list(p?.buildings).flatMap((b) => list(b?.lineItems)),
  ]);
  return [...bldgLines, ...progLines, ...list(proposal?.correctiveWork)];
}

// Read the raw priced lines from the authoritative container BEFORE
// estimate-service-lines family normalization (which maps wdo_inspection to
// 'termite'). quoteRequiredItems are intentionally excluded as unpriced.
function containerPricedLines(container) {
  if (!container || typeof container !== 'object') return [];
  const ot = container.oneTime || {};
  const nestedOt = container.results?.oneTime || {};
  const rec = container.recurring || {};
  const nestedRec = container.results?.recurring || {};
  return flattenLists([
    rec.services,
    nestedRec.services,
    ot.items,
    ot.specItems,
    nestedOt.items,
    nestedOt.specItems,
    container.specItems,
    container.lineItems,
  ]);
}

function inputsHaveTermiteTreatment(data) {
  const inputs = data.inputs || {};
  const eng = data.engineInputs?.services || {};
  return INPUT_TERMITE_KEYS.some((k) => inputs[k] === true)
    || ENGINE_TERMITE_KEYS.some((k) => Boolean(eng[k]));
}

function lineMatchesWdoInspection(line) {
  if (!line || typeof line !== 'object') return false;
  const key = String(line.serviceKey || line.service_key || line.service || line.key || '').trim();
  if (RODENT_KEY_RE.test(key)) return false;
  if (WDO_INSPECTION_KEY_RE.test(key)) return true;
  const text = `${line.name || ''} ${line.label || ''} ${line.title || ''} ${line.description || ''}`.trim();
  return WDO_INSPECTION_TEXT_RE.test(text);
}

function itemIsWdoInspection(line) {
  return lineMatchesWdoInspection(line) && isPricedLine(line);
}

function inputsHaveWdoInspection(data) {
  const inputs = data.inputs || {};
  const eng = data.engineInputs?.services || {};
  const selected = Array.isArray(data.engineRequest?.selectedServices) ? data.engineRequest.selectedServices : [];
  return inputs.svcWdo === true
    || Boolean(eng.wdo || eng.wdo_inspection || eng.wdoInspection)
    || selected.some((s) => String(s || '').toUpperCase() === 'WDO');
}

// True when an estimate prices a WDO inspection on its current authoritative
// revision (separate from isTermiteTreatmentEstimate so positive-WDO follow-up
// still requires an actual treatment quote).
function isWdoInspectionEstimate(estimate) {
  if (!estimate) return false;
  const data = parseEstimateData(estimate.estimate_data ?? estimate.estimateData);
  if (!data) return false;
  if (proposalIsAuthoritative(data)) {
    const pLines = proposalLines(data.proposal);
    if (pLines.length) return pLines.some(itemIsWdoInspection);
  }
  const pricingAuthority = estimate.pricing_authority ?? estimate.pricingAuthority ?? null;
  const container = storedEstimateContainer(data, { pricingAuthority });
  if (container) return containerPricedLines(container).some(itemIsWdoInspection);
  const topOneTime = flattenLists([data.oneTimeServices]);
  if (topOneTime.length) return topOneTime.some(itemIsWdoInspection);
  return inputsHaveWdoInspection(data);
}

// True when an estimate prices termite/WDO treatment work on its current
// authoritative revision (never a WDO-only inspection, rodent bait quote,
// stale pre-reprice engineResult, or unpriced quoteRequired placeholder).
function isTermiteTreatmentEstimate(estimate) {
  if (!estimate) return false;
  const data = parseEstimateData(estimate.estimate_data ?? estimate.estimateData);
  if (!data) return false;
  if (proposalIsAuthoritative(data)) {
    const pLines = proposalLines(data.proposal);
    if (pLines.length) return pLines.some(itemIsTermiteTreatment);
  }
  const pricingAuthority = estimate.pricing_authority ?? estimate.pricingAuthority ?? null;
  const container = storedEstimateContainer(data, { pricingAuthority });
  if (container) return containerPricedLines(container).some(itemIsTermiteTreatment);
  const topOneTime = flattenLists([data.oneTimeServices]);
  if (topOneTime.length) return topOneTime.some(itemIsTermiteTreatment);
  return inputsHaveTermiteTreatment(data);
}

// True when a delivered sendSnapshot scope line (from triage-auto-resolve
// deliveredEstimateScope) represents priced termite/WDO treatment work.
function deliveredScopeLineIsTermiteTreatment(line) {
  if (!line || typeof line !== 'object') return false;
  if (!line.recurring && !line.oneTime) return false;
  const rawIdentity = typeof line.identity === 'string' ? line.identity : line.identity?.service;
  const identity = String(rawIdentity || '').trim();
  if (RODENT_KEY_RE.test(identity) || WDO_INSPECTION_KEY_RE.test(identity)) return false;
  if (isExplicitTreatmentKey(identity)) return true;
  const names = Array.isArray(line.names) ? line.names.filter((n) => typeof n === 'string' && n.trim()) : [];
  const text = names.join(' ');
  if (WDO_INSPECTION_TEXT_RE.test(text) && !TERMITE_TREATMENT_TEXT_RE.test(text)) return false;
  if (TERMITE_TREATMENT_TEXT_RE.test(text)) return true;
  return line.authored === true
    && line.recurring === true
    && names.some((n) => n.trim().toLowerCase() === 'termite');
}

function strictlyAfterBoundary(stamp, after) {
  if (!after) return true;
  const a = new Date(stamp).getTime();
  const b = new Date(after).getTime();
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

// Binds alert retirement to the revision actually delivered to the customer
// (sendSnapshot.scopeHistory / sendSnapshot.scope, matching triage-auto-resolve),
// never the row's current editable draft/proposal contents. Fails closed when
// no delivered scope stamp exists.
function deliveredTermiteTreatmentEstimate(estimate, after = null) {
  if (!estimate) return false;
  const data = parseEstimateData(estimate.estimate_data ?? estimate.estimateData);
  const snap = data?.sendSnapshot;
  if (!snap || typeof snap !== 'object') return false;
  const validScope = (scope) => Boolean(scope && typeof scope === 'object' && Array.isArray(scope.lines));
  const history = Array.isArray(snap.scopeHistory) ? snap.scopeHistory : [];
  const revisions = history
    .filter((h) => h && typeof h === 'object' && validScope(h.scope) && strictlyAfterBoundary(h.deliveredAt, after))
    .map((h) => h.scope);
  if (revisions.length) {
    return revisions.some((scope) => scope.lines.some(deliveredScopeLineIsTermiteTreatment));
  }
  if (validScope(snap.scope)) {
    return snap.scope.lines.some(deliveredScopeLineIsTermiteTreatment);
  }
  return false;
}

async function hasRecentTermiteEstimate(knex, customerId, now = new Date()) {
  if (!customerId) return false;
  const cutoff = new Date(now.getTime() - RECENT_ESTIMATE_DAYS * 24 * 3600 * 1000);
  const { whereEstimateCustomerOwnership } = require('./call-commitments');
  const rows = await whereEstimateCustomerOwnership(knex('estimates'), customerId)
    .where('estimates.created_at', '>=', cutoff)
    .whereNull('estimates.archived_at')
    .whereNotIn('estimates.status', ['void', 'declined', 'expired', 'cancelled', 'canceled'])
    .select('estimates.id', 'estimates.estimate_data', 'estimates.pricing_authority');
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
      // bellDefault: ring by default under GATE_ADMIN_BELL_POLICY while still
      // honoring a saved owner "off" override on category:estimate.
      bellDefault: true,
      dedupeKey,
      metadata: {
        dedupeKey,
        customerId: String(project.customer_id),
        projectId: String(project.id),
        draftQuoteLink: `/admin/estimates?new=1&customerId=${encodeURIComponent(project.customer_id)}&serviceInterest=termite_treatment`,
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
  isWdoInspectionEstimate,
  deliveredTermiteTreatmentEstimate,
  hasRecentTermiteEstimate,
  buildPositiveWdoAction,
  notifyPositiveWdoFindingIfNeeded,
};
