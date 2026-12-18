'use strict';

const { copyAllowedInScope, guaranteeScope } = require('../../shared/estimate-copy-claims.cjs');
const { customerCopyViolations, containsReportAccessCode } = require('./service-report/technician-report-copy');

const ALLOWED_SERVICE_KEYS = Object.freeze([
  'pest_control',
  'lawn_care',
  'tree_shrub',
  'rodent_bait',
  'rodent_exclusion',
  'mosquito',
  'termite',
  'general',
]);

const ALLOWED_SERVICE_KEY_SET = new Set(ALLOWED_SERVICE_KEYS);

const MAX_TITLE_CHARS = 120;
const MAX_FINDING_CHARS = 400;
const MAX_PROTOCOL_NOTE_CHARS = 400;

const DISALLOWED_PATTERNS = Object.freeze([
  { code: 'dollar_amount', label: 'dollar amounts', re: /\$|\bdollars?\b/i },
  { code: 'annual_wording', label: 'yearly or annual wording', re: /\b(?:per\s+year|yearly|annually|a\s+year|annual\s+total)\b|\/\s*yr\b/i },
  { code: 'reentry_minutes', label: 'fixed re-entry timing', re: /\b(?:re[- ]?enter|stay\s+off|keep\s+(?:people|pets|kids)\s+off)\b[^.!?]{0,40}\b\d+\s*(?:min(?:ute)?s?|hrs?|hours?)\b/i },
  { code: 'banned_claim', label: 'banned safety or service claim', re: /\b(?:pet[- ]?safe|kid[- ]?safe|child[- ]?safe|safe|epa[- ]?approved|priority\s+scheduling|infestation)\b/i },
  { code: 'wrong_brand_name', label: 'wrong company name', re: /\b(?:waves\s+lawn|waves\s+pest\s+control\s*(?:&|and)\s*lawn)\b/i },
  { code: 'license_claim', label: 'license or insurance claim', re: /\b(?:jb\s*\d{4,}|fdacs\s+licens\w*|licensed\s*(?:&|and)\s*insured)\b/i },
]);

const NON_WDO_TERMITE_RE = /\b(?:active\s+termite|subterranean\s+termite|drywood\s+termite|wood[- ]?destroying\s+(?:organism|insect)|wdo\s+finding)\b/i;
const TERMITE_KEY_RE = /(?:^|[^a-z])(?:termite|wdo|pre[-_ ]?slab|bora[-_ ]?care)(?:$|[^a-z])/i;
const SATISFACTION_KEY_RE = /(?:^|[^a-z])(?:rodent|exclusion|trapping|wildlife|commercial)(?:$|[^a-z])/i;

function parseData(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function extractServiceListTokens(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (typeof entry === 'string') out.push(entry);
    else if (entry && typeof entry === 'object') {
      out.push(entry.service, entry.key, entry.name, entry.category, entry.isCommercial ? 'commercial' : '');
    }
  }
  return out;
}

function collectServiceTokens(estimate) {
  const data = parseData(estimate ? estimate.estimate_data : null);
  const lists = [
    data.engineRequest && data.engineRequest.selectedServices,
    data.result && data.result.services,
    data.result && data.result.oneTimeItems,
    data.engineResult && data.engineResult.services,
    data.engineResult && data.engineResult.oneTimeItems,
    data.recurring && data.recurring.services,
    data.lineItems,
    data.specItems,
    data.services,
  ];
  const tokens = [
    data.propertyType,
    data.property_type,
    data.proposal && data.proposal.enabled ? 'commercial' : '',
    ...lists.flatMap(extractServiceListTokens),
  ];
  return tokens.filter(Boolean).join(' ');
}

function deriveEstimateGuaranteeScope(estimate, { noGuaranteeClaims, noEstimateWideGuarantee } = {}) {
  if (noGuaranteeClaims !== undefined || noEstimateWideGuarantee !== undefined) {
    return guaranteeScope({
      noGuaranteeClaims: noGuaranteeClaims === true,
      noEstimateWideGuarantee: noEstimateWideGuarantee === true,
    });
  }
  if (!estimate) return 'all';
  const joined = collectServiceTokens(estimate);
  if (TERMITE_KEY_RE.test(joined)) return 'none';
  if (SATISFACTION_KEY_RE.test(joined)) return 'satisfaction';
  return 'all';
}

function effectiveGuaranteeScope(estimateScope, serviceKey) {
  if (estimateScope === 'none' || serviceKey === 'termite') return 'none';
  if (estimateScope === 'satisfaction' || serviceKey === 'rodent_bait' || serviceKey === 'rodent_exclusion') {
    return 'satisfaction';
  }
  return 'all';
}

function normalizeServiceKey(raw) {
  const key = String(raw || 'general').trim().toLowerCase();
  return ALLOWED_SERVICE_KEY_SET.has(key) ? key : null;
}

function cleanText(raw) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
}

function findDisallowedWalkthroughReason(text, { serviceKey = 'general', estimateScope = 'all' } = {}) {
  const value = cleanText(text);
  if (!value) return { ok: true };

  if (containsReportAccessCode(value)) {
    return { ok: false, code: 'access_code', label: 'access code or credential', match: 'access code' };
  }
  for (const rule of DISALLOWED_PATTERNS) {
    const match = rule.re.exec(value);
    if (match) return { ok: false, code: rule.code, label: rule.label, match: match[0] };
  }
  if (serviceKey !== 'termite') {
    const wdoMatch = NON_WDO_TERMITE_RE.exec(value);
    if (wdoMatch) {
      return { ok: false, code: 'wdo_diagnosis', label: 'termite/WDO diagnosis on a non-termite item', match: wdoMatch[0] };
    }
  }
  const copyViolations = customerCopyViolations(value);
  if (copyViolations.length) {
    return { ok: false, code: 'customer_copy_violation', label: 'disallowed customer copy', match: String(copyViolations[0]) };
  }

  const effectiveScope = effectiveGuaranteeScope(estimateScope, serviceKey);
  if (!copyAllowedInScope(value, effectiveScope)) {
    return { ok: false, code: 'scope_terms_claim', label: `plan-terms claim outside ${effectiveScope} scope`, match: value.slice(0, 60) };
  }

  return { ok: true };
}

function makeValidationError(message) {
  const err = new Error(message);
  err.isOperational = true;
  err.statusCode = 400;
  return err;
}

function validateWalkthroughFields({ serviceKey, title, finding, protocolNote }, { requireText = false, estimateScope = 'all' } = {}) {
  const resolvedServiceKey = normalizeServiceKey(serviceKey);
  if (!resolvedServiceKey) throw makeValidationError('Unsupported service key for walkthrough photo.');

  const cleaned = {
    serviceKey: resolvedServiceKey,
    title: cleanText(title),
    finding: cleanText(finding),
    protocolNote: cleanText(protocolNote),
  };

  if (cleaned.title.length > MAX_TITLE_CHARS) throw makeValidationError(`Title must be ${MAX_TITLE_CHARS} characters or fewer.`);
  if (cleaned.finding.length > MAX_FINDING_CHARS) throw makeValidationError(`Finding must be ${MAX_FINDING_CHARS} characters or fewer.`);
  if (cleaned.protocolNote.length > MAX_PROTOCOL_NOTE_CHARS) throw makeValidationError(`Protocol note must be ${MAX_PROTOCOL_NOTE_CHARS} characters or fewer.`);
  if (requireText && !cleaned.title && !cleaned.finding && !cleaned.protocolNote) {
    throw makeValidationError('Add a title, finding, or protocol note.');
  }

  for (const [fieldName, text] of [['Title', cleaned.title], ['Finding', cleaned.finding], ['Protocol note', cleaned.protocolNote]]) {
    const verdict = findDisallowedWalkthroughReason(text, { serviceKey: resolvedServiceKey, estimateScope });
    if (!verdict.ok) throw makeValidationError(`${fieldName} contains disallowed ${verdict.label} ("${verdict.match}").`);
  }

  return cleaned;
}

function isWalkthroughItemSafe(item, { estimateScope = 'all' } = {}) {
  const serviceKey = normalizeServiceKey(item?.serviceKey ?? item?.service_key);
  if (!serviceKey) return false;
  const title = cleanText(item?.title);
  const finding = cleanText(item?.finding);
  const protocolNote = cleanText(item?.protocolNote ?? item?.protocol_note);
  if (title.length > MAX_TITLE_CHARS || finding.length > MAX_FINDING_CHARS || protocolNote.length > MAX_PROTOCOL_NOTE_CHARS) {
    return false;
  }
  return [title, finding, protocolNote].every((t) => findDisallowedWalkthroughReason(t, { serviceKey, estimateScope }).ok);
}

module.exports = {
  ALLOWED_SERVICE_KEYS,
  MAX_TITLE_CHARS,
  MAX_FINDING_CHARS,
  MAX_PROTOCOL_NOTE_CHARS,
  deriveEstimateGuaranteeScope,
  normalizeServiceKey,
  cleanText,
  findDisallowedWalkthroughReason,
  validateWalkthroughFields,
  isWalkthroughItemSafe,
};
