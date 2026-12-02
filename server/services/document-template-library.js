const {
  BUSINESS_NAME,
  BUSINESS_EMAIL,
  BUSINESS_PHONE,
  ESIGN_DISCLOSURE,
} = require('./contracts');

const TEMPLATE_KEY_RE = /^[a-z0-9][a-z0-9._-]{1,118}[a-z0-9]$/;
const STATUSES = new Set(['draft', 'active', 'paused', 'archived']);
const DELIVERY_CHANNELS = new Set(['email', 'sms', 'both']);
const DEFAULT_REMINDER_SCHEDULE_DAYS = [1, 3, -1];
const MAX_DOCUMENT_EXPIRE_DAYS = 14;
// Document templates that may be delivered without an e-signature, keyed as
// `${category}:${document_type}`: marketing customer guides and informational
// treatment outlines (e.g. the Bora-Care attic-remediation outline).
const VIEW_ONLY_TEMPLATE_TYPES = new Set([
  'marketing:customer_guide',
  'treatment_outline:treatment_outline',
]);

function parseJson(value, fallback) {
  if (value == null) return fallback;
  if (Array.isArray(value) || (typeof value === 'object' && !(value instanceof Date))) return value;
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function jsonb(value, fallback) {
  const safe = value === undefined ? fallback : value;
  return JSON.stringify(safe, (key, next) => {
    if (typeof next === 'number' && !Number.isFinite(next)) return null;
    return next;
  });
}

function cleanString(value, fallback = '') {
  const str = String(value ?? '').trim();
  return str || fallback;
}

function cleanArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return [...new Set(value.map(item => cleanString(item)).filter(Boolean))];
  }
  if (typeof value === 'string') {
    const parsed = parseJson(value, null);
    if (Array.isArray(parsed)) return cleanArray(parsed);
    return cleanArray(value.split(','));
  }
  return [];
}

function cleanNumberArray(value, fallback = []) {
  const source = Array.isArray(value) ? value : parseJson(value, value);
  if (Array.isArray(source) && source.length === 0) return [];
  const raw = Array.isArray(source)
    ? source
    : String(source || '').split(',');
  const values = raw
    .map(item => Number(String(item).trim()))
    .filter(number => Number.isFinite(number) && Number.isInteger(number) && number !== 0 && number >= -30 && number <= 365);
  return [...new Set(values)].sort((a, b) => a - b).length ? [...new Set(values)].sort((a, b) => a - b) : fallback;
}

function normalizeDeliveryChannel(value, fallback = 'email') {
  const channel = cleanString(value, fallback).toLowerCase();
  return DELIVERY_CHANNELS.has(channel) ? channel : fallback;
}

function normalizeExpireAfterDays(value, fallback = 14) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(MAX_DOCUMENT_EXPIRE_DAYS, Math.floor(number)));
}

function normalizeTemplateKey(value) {
  const key = cleanString(value).toLowerCase().replace(/\s+/g, '_');
  if (!TEMPLATE_KEY_RE.test(key)) {
    const err = new Error('Template key must be 3-120 lowercase characters and may use dots, dashes, or underscores.');
    err.status = 400;
    throw err;
  }
  return key;
}

function normalizeStatus(value, fallback = 'active') {
  const status = cleanString(value, fallback).toLowerCase();
  if (!STATUSES.has(status)) {
    const err = new Error(`Unsupported document template status '${status}'.`);
    err.status = 400;
    throw err;
  }
  return status;
}

function canDisableTemplateSignature(template = {}) {
  return VIEW_ONLY_TEMPLATE_TYPES.has(`${template.category}:${template.document_type}`);
}

function assertTemplateSignatureMode(template = {}) {
  if (template.requires_signature !== false || canDisableTemplateSignature(template)) return;
  const err = new Error('Only marketing customer-guide or treatment-outline document templates can disable e-signature.');
  err.status = 400;
  throw err;
}

/**
 * Lock the template row for the rest of `trx` and refuse when the version
 * the caller rendered from is no longer the active one.
 *
 * Every issuer (the admin issue route, the bulk guide send) resolves
 * active_version_id with an UNLOCKED read, renders the body, and only then
 * opens the transaction that inserts the contract snapshot. A publish, the
 * version editor, or a content migration — each takes this row FOR UPDATE
 * before repointing active_version_id — can commit in that gap, so an
 * insert that trusts the pre-transaction read puts a just-deactivated
 * version's wording in front of the customer: a contract issued after a
 * disclosure rollout without the disclosure (Codex #5463 P1). FOR UPDATE
 * on the template row parks the issuer behind that writer; the fresh read
 * then either still matches (proceed) or the pointer/status moved (409 —
 * the operator reloads and reissues from the now-active version).
 *
 * Lock order: AFTER any customer-scoped lock the caller holds (the comms
 * fence, the termite advisory lock, the customers row) and immediately
 * before the contract insert — the order every program-agreement writer
 * holds, so a template-row waiter never sits on a customer row another
 * issuer needs. Every writer that repoints the pointer takes ONLY this row.
 */
async function lockActiveVersionForIssue(trx, { template = {}, activeVersion = {} } = {}) {
  const hasClassification = template.category != null || template.document_type != null;
  const cols = ['active_version_id', 'status', 'template_key'];
  if (hasClassification) cols.push('category', 'document_type');
  const live = await trx('document_templates')
    .where({ id: template.id })
    .forUpdate()
    .first(...cols);
  const classificationChanged = hasClassification
    && ((template.category != null && live?.category !== template.category)
      || (template.document_type != null && live?.document_type !== template.document_type));
  if (!live || live.status !== 'active' || live.active_version_id !== activeVersion.id || classificationChanged) {
    const err = new Error('Document template changed while issuing — reload and try again.');
    err.status = 409;
    err.code = 'DOCUMENT_TEMPLATE_CHANGED';
    throw err;
  }
  await assertTermiteAfterInstallIssueAllowed(trx, live);
  return live;
}

// GATE_PAF_TERMITE issue fence, at the one boundary every issuer crosses
// (the admin issue route, the bulk send; the estimate accept path applies
// the same rule in termite-program-agreement.js): the termite annual
// agreement wording that charges after installation is only handed to a
// customer while its gate is on. A signed agreement is charged by its own
// text, so the gate has to stand at issue.
async function assertTermiteAfterInstallIssueAllowed(trx, live) {
  const TermiteAgreement = require('./termite-program-agreement');
  if (live.template_key !== TermiteAgreement.ANNUAL_TEMPLATE_KEY) return;
  if (require('../config/feature-gates').pafTermiteLive()) return;
  const version = await trx('document_template_versions').where({ id: live.active_version_id }).first('body');
  if (!TermiteAgreement.agreementAuthorizesAfterInstallCharge(version?.body)) return;
  const err = new Error('This termite agreement charges after installation, and that billing is not turned on yet (GATE_PAF_TERMITE).');
  err.status = 409;
  err.code = 'TERMITE_AFTER_INSTALL_GATE_OFF';
  throw err;
}

function validateTemplatePayload(body = {}, { partial = false } = {}) {
  const payload = {};
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'templateKey') || Object.prototype.hasOwnProperty.call(body, 'template_key')) {
    payload.template_key = normalizeTemplateKey(body.templateKey || body.template_key);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'name')) {
    payload.name = cleanString(body.name);
    if (!payload.name) {
      const err = new Error('Template name is required.');
      err.status = 400;
      throw err;
    }
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'category')) {
    payload.category = cleanString(body.category, 'general').toLowerCase().replace(/\s+/g, '_');
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'documentType') || Object.prototype.hasOwnProperty.call(body, 'document_type')) {
    payload.document_type = cleanString(body.documentType || body.document_type, 'other').toLowerCase().replace(/\s+/g, '_');
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'status')) {
    payload.status = normalizeStatus(body.status, 'active');
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'description')) {
    payload.description = cleanString(body.description) || null;
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'requiresSignature') || Object.prototype.hasOwnProperty.call(body, 'requires_signature')) {
    payload.requires_signature = (body.requiresSignature ?? body.requires_signature) !== false;
    if (!partial) assertTemplateSignatureMode(payload);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'audience')) {
    payload.audience = cleanString(body.audience, 'customer').toLowerCase().replace(/\s+/g, '_');
    if (payload.audience === 'staff') {
      const err = new Error('Staff documents must use the controlled Staff document workflow.');
      err.status = 400;
      throw err;
    }
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'variables')) {
    payload.variables = cleanArray(body.variables);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'tags')) {
    payload.tags = cleanArray(body.tags);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'defaultDeliveryChannel') || Object.prototype.hasOwnProperty.call(body, 'default_delivery_channel')) {
    payload.default_delivery_channel = normalizeDeliveryChannel(body.defaultDeliveryChannel || body.default_delivery_channel, 'email');
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'reminderScheduleDays') || Object.prototype.hasOwnProperty.call(body, 'reminder_schedule_days')) {
    payload.reminder_schedule_days = cleanNumberArray(body.reminderScheduleDays ?? body.reminder_schedule_days, DEFAULT_REMINDER_SCHEDULE_DAYS);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'expireAfterDays') || Object.prototype.hasOwnProperty.call(body, 'expire_after_days')) {
    payload.expire_after_days = normalizeExpireAfterDays(body.expireAfterDays ?? body.expire_after_days, 14);
  }
  return payload;
}

function validateVersionPayload(body = {}, { partial = false } = {}) {
  const payload = {};
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'title')) {
    payload.title = cleanString(body.title);
    if (!payload.title) {
      const err = new Error('Document title is required.');
      err.status = 400;
      throw err;
    }
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'body')) {
    payload.body = cleanString(body.body);
    if (!payload.body) {
      const err = new Error('Document body is required.');
      err.status = 400;
      throw err;
    }
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'signerDisclosure')) {
    payload.signer_disclosure = cleanString(body.signerDisclosure, ESIGN_DISCLOSURE);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'variables')) {
    payload.variables = cleanArray(body.variables);
  }
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'requiredFields')) {
    payload.required_fields = cleanArray(body.requiredFields).length
      ? cleanArray(body.requiredFields)
      : ['initials', 'signedName'];
  }
  return payload;
}

function getPathValue(source, path) {
  const parts = String(path || '').split('.').filter(Boolean);
  let current = source;
  for (const part of parts) {
    if (current == null) return undefined;
    current = current[part];
  }
  return current;
}

function renderDocumentText(text, context = {}) {
  const used = new Set();
  const unresolved = new Set();
  const rendered = String(text || '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key) => {
    const value = getPathValue(context, key);
    used.add(key);
    if (value == null || value === '') {
      unresolved.add(key);
      return match;
    }
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return String(value);
  });
  return { rendered, usedVariables: [...used].sort(), unresolvedVariables: [...unresolved].sort() };
}

function isTreatmentOutlineTemplate(template = {}) {
  return template?.category === 'treatment_outline' || template?.document_type === 'treatment_outline';
}

function assertTreatmentOutlineCopy(
  template = {},
  { title = '', body = '', signerDisclosure = '', signer_disclosure = '' } = {},
) {
  if (!isTreatmentOutlineTemplate(template)) return;
  const { customerCopyViolations } = require('./service-report/technician-report-copy');
  const disclosure = signerDisclosure || signer_disclosure || '';
  const violations = [
    ...customerCopyViolations(title),
    ...customerCopyViolations(body),
    ...(disclosure ? customerCopyViolations(disclosure) : []),
  ];
  if (!violations.length) return;
  const unique = [...new Set(violations)];
  const err = new Error(`Treatment outline wording includes prohibited customer copy: ${unique.join(', ')}.`);
  err.status = 400;
  err.violations = unique;
  throw err;
}

const OUTLINE_MASKED_CONTEXT = {
  business: { name: 'Waves', email: 'contact@example.com', phone: '000-000-0000' },
  customer: {
    name: 'Customer',
    first_name: 'Customer',
    last_name: 'Customer',
    email: 'customer@example.com',
    phone: '000-000-0000',
    address: 'Service Address',
  },
};

function maskedOutlineContext(context = {}) {
  return {
    ...context,
    business: context?.business
      ? { ...context.business, ...OUTLINE_MASKED_CONTEXT.business }
      : OUTLINE_MASKED_CONTEXT.business,
    customer: context?.customer
      ? { ...context.customer, ...OUTLINE_MASKED_CONTEXT.customer }
      : OUTLINE_MASKED_CONTEXT.customer,
  };
}

function assertActualAccessCodes(template, texts) {
  if (!isTreatmentOutlineTemplate(template)) return;
  const { containsReportAccessCode } = require('./service-report/technician-report-copy');
  if (texts.some((value) => value && containsReportAccessCode(value))) {
    const err = new Error('Treatment outline wording includes prohibited customer copy: access_code.');
    err.status = 400;
    err.violations = ['access_code'];
    throw err;
  }
}

function assertRenderedOutlineCopy(template = {}, version = {}, context = {}) {
  const rawTitle = version.title || template.name || '';
  const rawBody = version.body || '';
  const rawDisclosure = version.signerDisclosure || version.signer_disclosure || '';
  assertTreatmentOutlineCopy(template, { title: rawTitle, body: rawBody, signerDisclosure: rawDisclosure });
  if (!isTreatmentOutlineTemplate(template)) return;

  const masked = maskedOutlineContext(context);
  assertTreatmentOutlineCopy(template, {
    title: renderDocumentText(rawTitle, masked).rendered,
    body: renderDocumentText(rawBody, masked).rendered,
    signerDisclosure: rawDisclosure ? renderDocumentText(rawDisclosure, masked).rendered : '',
  });
  assertActualAccessCodes(template, [
    renderDocumentText(rawTitle, context).rendered,
    renderDocumentText(rawBody, context).rendered,
    rawDisclosure ? renderDocumentText(rawDisclosure, context).rendered : '',
  ]);
}

function renderDocumentTemplate({ template = {}, version = {}, context = {} } = {}) {
  assertRenderedOutlineCopy(template, version, context);
  const title = renderDocumentText(version.title || template.name || 'Document', context);
  const body = renderDocumentText(version.body || '', context);
  return {
    title: title.rendered,
    body: body.rendered,
    usedVariables: [...new Set([...title.usedVariables, ...body.usedVariables])].sort(),
    unresolvedVariables: [...new Set([...title.unresolvedVariables, ...body.unresolvedVariables])].sort(),
    renderSummary: {
      templateKey: template.template_key || template.templateKey || null,
      templateVersionId: version.id || null,
      versionNumber: version.version_number || version.versionNumber || null,
      unresolvedVariables: [...new Set([...title.unresolvedVariables, ...body.unresolvedVariables])].sort(),
    },
  };
}

function customerName(customer = {}) {
  return cleanString(`${customer.first_name || customer.firstName || ''} ${customer.last_name || customer.lastName || ''}`)
    || cleanString(customer.company_name || customer.companyName)
    || 'Customer';
}

function customerAddress(customer = {}) {
  return [
    customer.address_line1 || customer.addressLine1 || customer.address,
    customer.address_line2 || customer.addressLine2,
    [customer.city, customer.state || 'FL', customer.zip || customer.postal_code].filter(Boolean).join(' '),
  ].filter(Boolean).join(', ');
}

function buildCustomerDocumentContext(customer = {}, values = {}) {
  const extra = parseJson(values, {}) || {};
  const extraService = extra.service && typeof extra.service === 'object' ? extra.service : {};
  const extraAgreement = extra.agreement && typeof extra.agreement === 'object' ? extra.agreement : {};
  const extraInspection = extra.inspection && typeof extra.inspection === 'object' ? extra.inspection : {};
  return {
    ...extra,
    business: {
      name: BUSINESS_NAME,
      email: BUSINESS_EMAIL,
      phone: BUSINESS_PHONE,
    },
    customer: {
      id: customer.id || null,
      name: customerName(customer),
      first_name: customer.first_name || customer.firstName || '',
      last_name: customer.last_name || customer.lastName || '',
      email: customer.email || '',
      phone: customer.phone || '',
      address: customerAddress(customer),
    },
    service: {
      ...extraService,
      name: extraService.name || extra.serviceName || customer.waveguard_tier || 'Waves service',
      date: extraService.date || extra.serviceDate || '',
    },
    agreement: {
      ...extraAgreement,
      start_date: extraAgreement.start_date || extra.agreementStartDate || extra.startDate || '',
      // The Commercial Pest Service Agreement's payment paragraph (template version 2): an agreement staff issue by hand
      // or in bulk prints Net 30, exactly what version 1 fixed. The proposal issuer passes its own paragraph (Auto Pay or
      // Net 30), and an explicit empty value stays empty so the render reports it unresolved.
      payment_terms: extraAgreement.payment_terms ?? require('../../shared/commercial-agreement-terms.cjs').AGREEMENT_PAYMENT_TEXT.net30,
    },
    inspection: {
      ...extraInspection,
      date: extraInspection.date || extra.inspectionDate || '',
    },
  };
}

function serializeTemplate(row = {}, activeVersion = null) {
  if (!row) return null;
  return {
    id: row.id,
    template_key: row.template_key,
    templateKey: row.template_key,
    name: row.name,
    category: row.category,
    documentType: row.document_type,
    status: row.status,
    description: row.description || '',
    requiresSignature: row.requires_signature !== false,
    audience: row.audience || 'customer',
    variables: cleanArray(parseJson(row.variables, [])),
    tags: cleanArray(parseJson(row.tags, [])),
    defaultDeliveryChannel: normalizeDeliveryChannel(row.default_delivery_channel || row.defaultDeliveryChannel, 'email'),
    reminderScheduleDays: cleanNumberArray(row.reminder_schedule_days ?? row.reminderScheduleDays, DEFAULT_REMINDER_SCHEDULE_DAYS),
    expireAfterDays: normalizeExpireAfterDays(row.expire_after_days || row.expireAfterDays, 14),
    activeVersionId: row.active_version_id || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    activeVersion: activeVersion ? serializeVersion(activeVersion) : undefined,
  };
}

function serializeVersion(row = {}) {
  if (!row) return null;
  return {
    id: row.id,
    templateId: row.template_id,
    versionNumber: Number(row.version_number || 0),
    title: row.title,
    body: row.body,
    signerDisclosure: row.signer_disclosure || ESIGN_DISCLOSURE,
    variables: cleanArray(parseJson(row.variables, [])),
    requiredFields: cleanArray(parseJson(row.required_fields, [])),
    createdBy: row.created_by || null,
    publishedAt: row.published_at || null,
    createdAt: row.created_at || null,
  };
}

module.exports = {
  ESIGN_DISCLOSURE,
  assertTemplateSignatureMode,
  assertTreatmentOutlineCopy,
  buildCustomerDocumentContext,
  canDisableTemplateSignature,
  cleanArray,
  cleanNumberArray,
  DEFAULT_REMINDER_SCHEDULE_DAYS,
  isTreatmentOutlineTemplate,
  jsonb,
  lockActiveVersionForIssue,
  normalizeDeliveryChannel,
  normalizeExpireAfterDays,
  normalizeStatus,
  normalizeTemplateKey,
  renderDocumentTemplate,
  renderDocumentText,
  serializeTemplate,
  serializeVersion,
  validateTemplatePayload,
  validateVersionPayload,
};
