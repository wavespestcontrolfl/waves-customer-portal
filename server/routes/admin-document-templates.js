const express = require('express');
const {
  NEW_CONSTRUCTION_WARRANTY_KEY, assertConfirmedRender, issueDeliveryState, renderHash, supersedeOpenNewConstructionWarranty, templateIssueWithWarnings,
} = require('../services/new-construction-warranty');

const router = express.Router();
const db = require('../models/db');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { etDateString } = require('../utils/datetime-et');
const featureGates = require('../config/feature-gates');
const {
  isThirdPartyTemplateAllowed,
  validateCustomerModeOverrides,
  validateThirdPartyInput,
} = require('../config/contract-third-party');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const {
  ESIGN_DISCLOSURE,
  documentContractExpiresAt,
  mintContractToken,
  serializeContract,
  signerName,
} = require('../services/contracts');
const {
  assertTemplateSignatureMode,
  assertTreatmentOutlineCopy,
  buildCustomerDocumentContext,
  isTreatmentOutlineTemplate,
  jsonb,
  lockActiveVersionForIssue,
  renderDocumentTemplate,
  serializeTemplate,
  serializeVersion,
  validateTemplatePayload,
  validateVersionPayload,
} = require('../services/document-template-library');
const {
  previewBulkDocumentSend,
  sendBulkDocument,
} = require('../services/document-template-bulk-send');

router.use(adminAuthenticate, requireAdmin);

function sendRouteError(res, err, next) {
  if (!err?.status) return next(err);
  const body = { error: err.message };
  if (err.code) body.code = err.code;
  if (Array.isArray(err.violations) && err.violations.length) body.violations = err.violations;
  return res.status(err.status).json(body);
}

function clampLimit(value, fallback = 100) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(250, Math.floor(n)));
}

function templateQuery(conn = db) {
  return conn('document_templates as dt')
    .whereNot('dt.audience', 'staff')
    .leftJoin('document_template_versions as active_version', 'dt.active_version_id', 'active_version.id')
    .select(
      'dt.*',
      'active_version.id as active_version__id',
      'active_version.template_id as active_version__template_id',
      'active_version.version_number as active_version__version_number',
      'active_version.title as active_version__title',
      'active_version.body as active_version__body',
      'active_version.signer_disclosure as active_version__signer_disclosure',
      'active_version.variables as active_version__variables',
      'active_version.required_fields as active_version__required_fields',
      'active_version.created_by as active_version__created_by',
      'active_version.published_at as active_version__published_at',
      'active_version.created_at as active_version__created_at',
    );
}

function splitTemplateRow(row = {}) {
  const activeVersion = row.active_version__id ? {
    id: row.active_version__id,
    template_id: row.active_version__template_id,
    version_number: row.active_version__version_number,
    title: row.active_version__title,
    body: row.active_version__body,
    signer_disclosure: row.active_version__signer_disclosure,
    variables: row.active_version__variables,
    required_fields: row.active_version__required_fields,
    created_by: row.active_version__created_by,
    published_at: row.active_version__published_at,
    created_at: row.active_version__created_at,
  } : null;
  return { template: row, activeVersion };
}

function contractQuery(conn = db) {
  return conn('customer_contracts as cc')
    .leftJoin('payment_methods as pm', 'cc.payment_method_id', 'pm.id')
    .leftJoin('document_templates as dt', 'cc.document_template_id', 'dt.id')
    .select(
      'cc.*',
      'pm.method_type',
      'pm.card_brand',
      'pm.last_four',
      'pm.bank_name',
      'pm.bank_last_four',
      'dt.requires_signature as document_template_requires_signature',
      'dt.category as document_template_category',
      'dt.document_type as document_template_document_type',
      conn.raw(`CASE
        WHEN pm.method_type IN ('ach', 'us_bank_account') THEN CONCAT(COALESCE(pm.bank_name, 'Bank account'), ' ending ', COALESCE(pm.bank_last_four, '----'))
        WHEN pm.id IS NOT NULL THEN CONCAT(COALESCE(pm.card_brand, 'Card'), ' ending ', COALESCE(pm.last_four, '----'))
        ELSE NULL
      END as payment_method_label`)
    );
}

async function loadTemplateByKey(key, conn = db) {
  const row = await templateQuery(conn).where('dt.template_key', key).first();
  if (!row) return null;
  const { template, activeVersion } = splitTemplateRow(row);
  return { template, activeVersion };
}

async function nextVersionNumber(templateId, conn = db) {
  const row = await conn('document_template_versions')
    .where({ template_id: templateId })
    .max('version_number as max_version')
    .first();
  return Number(row?.max_version || 0) + 1;
}

async function insertContractEvent(trx, contractId, customerId, req, metadata = {}) {
  await trx('customer_contract_events').insert({
    contract_id: contractId,
    customer_id: customerId,
    event_type: 'created_from_document_template',
    actor_type: 'admin',
    actor_id: req.technicianId || null,
    ip: req.ip || null,
    user_agent: req.get('user-agent') || null,
    metadata: jsonb(metadata, {}),
  });
}

router.get('/', async (req, res, next) => {
  try {
    let query = templateQuery();
    if (req.query.status && req.query.status !== 'all') query = query.where('dt.status', req.query.status);
    if (req.query.category && req.query.category !== 'all') query = query.where('dt.category', req.query.category);
    if (req.query.search) {
      const needle = `%${String(req.query.search).trim()}%`;
      query = query.where((builder) => {
        builder.whereILike('dt.name', needle)
          .orWhereILike('dt.template_key', needle)
          .orWhereILike('dt.description', needle);
      });
    }
    const rows = await query.orderBy('dt.name', 'asc').limit(clampLimit(req.query.limit));
    const templates = rows.map((row) => {
      const { template, activeVersion } = splitTemplateRow(row);
      return {
        ...serializeTemplate(template, activeVersion),
        thirdPartyAllowed: isThirdPartyTemplateAllowed(template.template_key),
      };
    });
    res.json({
      templates,
      thirdPartyEnabled: featureGates.contractThirdPartySendLive?.() === true,
    });
  } catch (err) { next(err); }
});

router.get('/:key', async (req, res, next) => {
  try {
    const loaded = await loadTemplateByKey(req.params.key);
    if (!loaded) return res.status(404).json({ error: 'Document template not found' });
    const versions = await db('document_template_versions')
      .where({ template_id: loaded.template.id })
      .orderBy('version_number', 'desc')
      .limit(50);
    res.json({
      template: {
        ...serializeTemplate(loaded.template, loaded.activeVersion),
        thirdPartyAllowed: isThirdPartyTemplateAllowed(loaded.template.template_key),
      },
      versions: versions.map(serializeVersion),
      thirdPartyEnabled: featureGates.contractThirdPartySendLive?.() === true,
    });
  } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const templatePayload = validateTemplatePayload(req.body || {});
    const versionPayload = validateVersionPayload({
      title: req.body?.title || req.body?.name,
      body: req.body?.body,
      signerDisclosure: req.body?.signerDisclosure,
      variables: req.body?.versionVariables || req.body?.variables,
      requiredFields: req.body?.requiredFields,
    });
    assertTreatmentOutlineCopy(templatePayload, versionPayload);

    const result = await db.transaction(async (trx) => {
      const existing = await trx('document_templates').where({ template_key: templatePayload.template_key }).first();
      if (existing) {
        const err = new Error('A document template with that key already exists.');
        err.status = 409;
        throw err;
      }
      const [template] = await trx('document_templates').insert({
        ...templatePayload,
        variables: jsonb(templatePayload.variables, []),
        tags: jsonb(templatePayload.tags, []),
        reminder_schedule_days: jsonb(templatePayload.reminder_schedule_days, [1, 3, -1]),
        created_by: req.technicianId || null,
        updated_by: req.technicianId || null,
      }).returning('*');
      const [version] = await trx('document_template_versions').insert({
        template_id: template.id,
        version_number: 1,
        title: versionPayload.title,
        body: versionPayload.body,
        signer_disclosure: versionPayload.signer_disclosure || ESIGN_DISCLOSURE,
        variables: jsonb(versionPayload.variables, []),
        required_fields: jsonb(versionPayload.required_fields, ['initials', 'signedName']),
        created_by: req.technicianId || null,
        published_at: templatePayload.status === 'active' ? trx.fn.now() : null,
      }).returning('*');
      await trx('document_templates').where({ id: template.id }).update({
        active_version_id: version.id,
        updated_at: trx.fn.now(),
      });
      return { template: { ...template, active_version_id: version.id }, version };
    });

    res.status(201).json({
      template: serializeTemplate(result.template, result.version),
      version: serializeVersion(result.version),
    });
  } catch (err) {
    sendRouteError(res, err, next);
  }
});

async function assertOutlineCategoryChangeSafe(trx, template, payload) {
  const nextMeta = {
    category: payload.category || template.category,
    document_type: payload.document_type || template.document_type,
    requires_signature: Object.prototype.hasOwnProperty.call(payload, 'requires_signature')
      ? payload.requires_signature
      : template.requires_signature !== false,
  };
  assertTemplateSignatureMode(nextMeta);
  if (!isTreatmentOutlineTemplate(nextMeta)) return;

  // Allow staff to deactivate/archive an outline that still holds legacy wording,
  // while blocking activation or recategorization into an uncompliant outline.
  const nextStatus = payload.status || template.status;
  if (nextStatus !== 'active' && isTreatmentOutlineTemplate(template)) return;
  if (!template.active_version_id) return;

  const activeVersion = await trx('document_template_versions')
    .where({ id: template.active_version_id })
    .first('title', 'body', 'signer_disclosure');
  if (activeVersion) assertTreatmentOutlineCopy(nextMeta, activeVersion);
}

router.put('/:key', async (req, res, next) => {
  try {
    const payload = validateTemplatePayload(req.body || {}, { partial: true });
    delete payload.template_key;
    if (payload.variables) payload.variables = jsonb(payload.variables, []);
    if (payload.tags) payload.tags = jsonb(payload.tags, []);
    if (payload.reminder_schedule_days) payload.reminder_schedule_days = jsonb(payload.reminder_schedule_days, [1, 3, -1]);
    payload.updated_by = req.technicianId || null;
    payload.updated_at = new Date();

    const updated = await db.transaction(async (trx) => {
      const existing = await trx('document_templates')
        .whereNot('audience', 'staff')
        .where({ template_key: req.params.key })
        .forUpdate()
        .first('id', 'category', 'document_type', 'requires_signature', 'status', 'active_version_id');
      if (!existing) return null;
      await assertOutlineCategoryChangeSafe(trx, existing, payload);
      const [row] = await trx('document_templates')
        .where({ id: existing.id })
        .update(payload)
        .returning('*');
      return row || null;
    });
    if (!updated) return res.status(404).json({ error: 'Document template not found' });
    const loaded = await loadTemplateByKey(req.params.key);
    res.json({ template: serializeTemplate(loaded.template, loaded.activeVersion) });
  } catch (err) {
    sendRouteError(res, err, next);
  }
});

router.post('/:key/versions', async (req, res, next) => {
  try {
    const payload = validateVersionPayload(req.body || {});
    const publish = req.body?.publish !== false;
    const version = await db.transaction(async (trx) => {
      // Lock the template row FIRST so concurrent PUT recategorization cannot
      // slip between category validation and version insert/activation.
      const lockedTemplate = await trx('document_templates')
        .whereNot('audience', 'staff')
        .where({ template_key: req.params.key })
        .forUpdate()
        .first('id', 'template_key', 'category', 'document_type');
      if (!lockedTemplate) {
        const notFoundErr = new Error('Document template not found');
        notFoundErr.status = 404;
        throw notFoundErr;
      }
      assertTreatmentOutlineCopy(lockedTemplate, payload);
      const versionNumber = await nextVersionNumber(lockedTemplate.id, trx);
      const [row] = await trx('document_template_versions').insert({
        template_id: lockedTemplate.id,
        version_number: versionNumber,
        title: payload.title,
        body: payload.body,
        signer_disclosure: payload.signer_disclosure || ESIGN_DISCLOSURE,
        variables: jsonb(payload.variables, []),
        required_fields: jsonb(payload.required_fields, ['initials', 'signedName']),
        created_by: req.technicianId || null,
        published_at: publish ? trx.fn.now() : null,
      }).returning('*');
      if (publish) {
        await trx('document_templates').where({ id: lockedTemplate.id }).update({
          active_version_id: row.id,
          status: 'active',
          updated_by: req.technicianId || null,
          updated_at: trx.fn.now(),
        });
      }
      return row;
    });
    const refreshed = await loadTemplateByKey(req.params.key);
    res.status(201).json({
      template: serializeTemplate(refreshed.template, refreshed.activeVersion),
      version: serializeVersion(version),
    });
  } catch (err) {
    sendRouteError(res, err, next);
  }
});

router.post('/versions/:id/publish', async (req, res, next) => {
  try {
    const version = await db('document_template_versions').where({ id: req.params.id }).first();
    if (!version) return res.status(404).json({ error: 'Document template version not found' });
    await db.transaction(async (trx) => {
      const template = await trx('document_templates')
        .where({ id: version.template_id })
        .forUpdate()
        .first('id', 'active_version_id', 'status', 'audience', 'category', 'document_type');
      if (template?.audience === 'staff') {
        const error = new Error('Document template version not found');
        error.status = 404;
        throw error;
      }
      assertTreatmentOutlineCopy(template, version);
      // Idempotent re-publish of the already-active version is a no-op:
      // published_at is the ROLLOUT moment (the termite reconciliation
      // reads it as its lower bound), so advancing it without an actual
      // activation would shift those windows forward and orphan stale
      // requests / misissues from the real rollout interval.
      if (template && template.active_version_id === version.id && template.status === 'active') return;
      await trx('document_template_versions').where({ id: version.id }).update({
        // Activation IS the rollout moment: downstream consumers (e.g. the
        // termite-agreement expired-recovery cutoff) read the ACTIVE
        // version's published_at as "when this wording went live", so a
        // reactivated older version must carry the reactivation time —
        // keeping its original timestamp would let requests that
        // deliberately expired long before the reactivation be revived.
        published_at: trx.fn.now(),
      });
      await trx('document_templates').where({ id: version.template_id }).update({
        active_version_id: version.id,
        status: 'active',
        updated_by: req.technicianId || null,
        updated_at: trx.fn.now(),
      });
    });
    const template = await db('document_templates').where({ id: version.template_id }).first();
    const loaded = await loadTemplateByKey(template.template_key);
    // Re-read the version: activation advances published_at (the rollout
    // moment), and the response must not report the stale pre-activation
    // timestamp under `version` while `template.activeVersion` shows the
    // new one.
    const freshVersion = await db('document_template_versions').where({ id: version.id }).first();
    res.json({ template: serializeTemplate(loaded.template, loaded.activeVersion), version: serializeVersion(freshVersion || version) });
  } catch (err) {
    sendRouteError(res, err, next);
  }
});

router.post('/:key/preview', async (req, res, next) => {
  try {
    const loaded = await loadTemplateByKey(req.params.key);
    if (!loaded) return res.status(404).json({ error: 'Document template not found' });
    // The editor sends its draft (title + body, unsaved edits included) so
    // staff see the text they are editing; with no draft this renders the
    // active saved version. A preview writes nothing.
    const draft = req.body?.draft && typeof req.body.draft === 'object'
      ? {
        title: String(req.body.draft.title ?? ''),
        body: String(req.body.draft.body ?? ''),
        signerDisclosure: String(req.body.draft.signerDisclosure ?? req.body.draft.signer_disclosure ?? ''),
      }
      : null;
    if (!draft && !loaded.activeVersion) return res.status(409).json({ error: 'Document template has no active version' });
    const context = req.body?.context || req.body?.values || {};
    const rendered = renderDocumentTemplate({
      template: loaded.template,
      version: draft || loaded.activeVersion,
      context,
    });
    res.json({ rendered });
  } catch (err) {
    sendRouteError(res, err, next);
  }
});

router.post('/:key/bulk-preview', async (req, res, next) => {
  try {
    const result = await previewBulkDocumentSend(req.params.key, req.body || {});
    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

router.post('/:key/bulk-send', async (req, res, next) => {
  try {
    const result = await sendBulkDocument(req.params.key, req.body || {}, req);
    res.status(202).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// The full text a warranty issue would create, for staff to read and
// confirm (the issue route checks the returned hash). Warranty only.
router.post('/:key/issue-preview', async (req, res, next) => {
  try {
    const loaded = await loadTemplateByKey(req.params.key);
    if (!loaded?.activeVersion || loaded.template.template_key !== NEW_CONSTRUCTION_WARRANTY_KEY) {
      return res.status(404).json({ error: 'No issue preview for this template' });
    }
    const customer = await db('customers').where({ id: req.body?.customerId }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const { values, warnings } = await templateIssueWithWarnings(loaded.template.template_key, req.body, customer);
    const rendered = renderDocumentTemplate({
      template: loaded.template,
      version: loaded.activeVersion,
      context: buildCustomerDocumentContext(customer, values),
    });
    if (rendered.unresolvedVariables.length) {
      return res.status(400).json({ error: 'Document has unresolved merge fields.', unresolvedVariables: rendered.unresolvedVariables });
    }
    res.json({ body: rendered.body, renderHash: renderHash(rendered.body), warnings });
  } catch (err) {
    sendRouteError(res, err, next);
  }
});

const MANUAL_LINKAGE_KEYS = [
  'estimate',
  'estimate_id',
  'source_estimate_id',
  'visit',
  'visit_id',
  'service_id',
  'scheduled_service_id',
];

function sanitizeManualValues(rawValues) {
  if (rawValues == null) return {};
  if (typeof rawValues !== 'object' || Array.isArray(rawValues)) {
    const err = new Error('Values must be an object.');
    err.status = 400;
    throw err;
  }
  const copy = { ...rawValues };
  for (const key of MANUAL_LINKAGE_KEYS) delete copy[key];
  return copy;
}

function staffIssuerName(req) {
  const tech = req?.technician;
  if (!tech) return '';
  return [tech.first_name, tech.last_name].filter(Boolean).join(' ').trim() || String(tech.name || '').trim();
}

function applyIssuerDefaults(values, req) {
  const base = values && typeof values === 'object' ? values : {};
  const existingIssuer = base.issuer && typeof base.issuer === 'object' ? base.issuer : {};
  const name = existingIssuer.name || staffIssuerName(req);
  const date = existingIssuer.date || etDateString();
  if (!name && !date) return base;
  return {
    ...base,
    issuer: {
      ...existingIssuer,
      ...(name ? { name } : {}),
      ...(date ? { date } : {}),
    },
  };
}

async function renderIssuedTemplate({ loaded, sanitizedBody, customer, propertyAddress, req, trx }) {
  const { values: rawValues } = await templateIssueWithWarnings(
    loaded.template.template_key,
    sanitizedBody,
    customer,
    trx,
  );
  const values = applyIssuerDefaults(rawValues, req);
  const context = buildCustomerDocumentContext(customer, values);
  if (propertyAddress) context.customer = { ...context.customer, address: propertyAddress };
  const rendered = renderDocumentTemplate({
    template: loaded.template,
    version: loaded.activeVersion,
    context,
  });
  return { context, rendered };
}

async function assertCustomerStillActive(trx, customerId) {
  const row = await trx('customers').where({ id: customerId }).whereNull('deleted_at').first('id', 'active');
  if (!row || row.active === false) {
    const goneErr = new Error('This customer changed while issuing the document — reload and try again.');
    goneErr.status = 409;
    throw goneErr;
  }
}

async function lockFreshActiveCustomer(trx, customerId) {
  await lockCustomerComms(trx, customerId);
  const freshDocCustomer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').first();
  if (!freshDocCustomer || freshDocCustomer.active === false) {
    const goneErr = new Error('This customer changed while issuing the document — reload and try again.');
    goneErr.status = 409;
    throw goneErr;
  }
  return freshDocCustomer;
}

function resolveContractRecipientSpec(req, loaded) {
  const rawType = String(req.body?.recipientType || 'customer').trim().toLowerCase();
  if (rawType === 'customer') return { recipientType: 'customer', recipientRole: null };
  if (rawType !== 'third_party') {
    const err = new Error('recipientType must be customer or third_party.');
    err.status = 400;
    err.code = 'INVALID_RECIPIENT_TYPE';
    throw err;
  }
  if (featureGates.contractThirdPartySendLive?.() !== true) {
    const err = new Error('Third-party contract sending is currently disabled.');
    err.status = 403;
    err.code = 'THIRD_PARTY_SEND_DISABLED';
    throw err;
  }
  if (!isThirdPartyTemplateAllowed(loaded.template.template_key)) {
    const err = new Error('This document template must be sent directly to the customer.');
    err.status = 422;
    err.code = 'THIRD_PARTY_TEMPLATE_NOT_ALLOWED';
    throw err;
  }
  const validated = validateThirdPartyInput({
    recipientName: req.body?.recipientName,
    recipientEmail: req.body?.recipientEmail,
    recipientPhone: req.body?.recipientPhone,
    recipientRole: req.body?.recipientRole,
    authorityConfirmed: req.body?.authorityConfirmed === true,
    requiresSignature: loaded.template.requires_signature !== false,
  });
  return { ...validated, authorityConfirmed: req.body?.authorityConfirmed === true };
}

function buildLiveRecipientColumns(recipientSpec, req, freshDocCustomer, explicitRecipientEmail) {
  if (recipientSpec.recipientType === 'third_party') {
    return {
      recipient_type: 'third_party',
      recipient_role: recipientSpec.recipientRole,
      recipient_name: recipientSpec.recipientName,
      recipient_email: recipientSpec.recipientEmail,
      recipient_phone: null,
    };
  }
  const customerSignerName = signerName(freshDocCustomer);
  validateCustomerModeOverrides({
    recipientName: req.body?.recipientName,
    recipientEmail: explicitRecipientEmail,
    recipientPhone: req.body?.recipientPhone,
    customer: freshDocCustomer,
    customerSignerName,
  });
  return {
    recipient_type: 'customer',
    recipient_role: null,
    recipient_name: customerSignerName,
    recipient_email: freshDocCustomer.email || null,
    recipient_phone: freshDocCustomer.phone || null,
  };
}

router.post('/:key/contracts', async (req, res, next) => {
  try {
    const loaded = await loadTemplateByKey(req.params.key);
    if (!loaded) return res.status(404).json({ error: 'Document template not found' });
    if (loaded.template.status !== 'active') return res.status(409).json({ error: 'Document template is not active' });
    if (!loaded.activeVersion) return res.status(409).json({ error: 'Document template has no active version' });

    const customerId = req.body?.customerId || req.body?.customer_id;
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    if (customer.active === false) {
      return res.status(422).json({
        error: 'This customer is inactive. Activate their profile before sending a contract.',
        code: 'CUSTOMER_INACTIVE',
      });
    }

    const recipientSpec = resolveContractRecipientSpec(req, loaded);
    const sanitizedBody = { ...req.body, values: sanitizeManualValues(req.body?.values) };
    // The agreement may cover a property that differs from the customer's
    // primary address (rental/second property): buildCustomerDocumentContext
    // rebuilds customer.address from the row, so an explicit
    // propertyAddress override is the only way a manual issue can name the
    // accepted property — same override the accept-time service applies
    // from estimate.address. Manual-prep bells carry the address to paste.
    const propertyAddress = String(req.body?.propertyAddress || '').trim();
    const { rendered } = await renderIssuedTemplate({ loaded, sanitizedBody, customer, propertyAddress, req });
    if (rendered.unresolvedVariables.length && req.body?.allowUnresolved !== true) {
      return res.status(400).json({
        error: 'Document has unresolved merge fields.',
        unresolvedVariables: rendered.unresolvedVariables,
      });
    }

    const token = mintContractToken();
    const expiresAt = documentContractExpiresAt(new Date(), loaded.template.expire_after_days, loaded.template);
    const explicitRecipientEmail = cleanRecipientName(req.body?.recipientEmail);
    const contract = await db.transaction(async (trx) => {
      // Comms fence + post-lock re-read (Codex #3109 r29): the contract is
      // an email-bound bearer surface — taken BEFORE the row locks below,
      // so a merge-undo either committed (the fresh read sees post-undo
      // state) or waits its turn. When the recipient email came from the
      // customer fallback (no explicit override), mint from the LIVE row.
      const freshDocCustomer = await lockFreshActiveCustomer(trx, customer.id);
      // Rebuild the ENTIRE customer-derived rendering from the row read
      // under the fence (r30): the pre-lock context/body/name/phone can
      // carry an inherited identity a merge-undo just restored elsewhere —
      // a bearer document must render the LIVE customer. Explicit request
      // overrides (name/email/phone/propertyAddress) still win.
      // Rebuilt on the transaction: the warranty re-reads its certificate
      // under a row lock, so an edit committed before this insert is in it.
      const { context: liveContext, rendered: liveRendered } = await renderIssuedTemplate({
        loaded, sanitizedBody, customer: freshDocCustomer, propertyAddress, req, trx,
      });
      if (liveRendered.unresolvedVariables.length && req.body?.allowUnresolved !== true) {
        const unresolvedErr = new Error("Document has unresolved merge fields for the customer's current record — reload and try again.");
        unresolvedErr.status = 409;
        throw unresolvedErr;
      }
      assertConfirmedRender(loaded.template.template_key, req.body, liveRendered.body);
      const recipientCols = buildLiveRecipientColumns(recipientSpec, req, freshDocCustomer, explicitRecipientEmail);
      // Termite program agreements carry a service-wide invariant (one
      // live request per property) enforced under a per-customer advisory
      // lock by the accept-time service, the reconciliation sweeps, and
      // the v2 migration rollback. This generic issuance path must
      // serialize on the same key, or its insert can race a rollback's
      // replacement re-check and leave two live signing flows.
      const { PROGRAM_TEMPLATE_KEYS, normalizeAddress } = require('../services/termite-program-agreement');
      const isProgramAgreement = PROGRAM_TEMPLATE_KEYS.includes(loaded.template.template_key);
      if (isProgramAgreement) {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`termite-agreement:${customer.id}`]);
      }
      // Customer row before the template and contract rows, for EVERY key —
      // the order every program-agreement writer holds and the order the
      // bulk send holds (assertNoRecentBulkContract locks the customer, then
      // lockActiveVersionForIssue the template). The contract and event
      // inserts below take the customer FK key lock (Codex #4922 r4), so a
      // manual issue that locked the template FIRST would deadlock a bulk
      // send of the same template that holds the customer and waits for the
      // template (pre-push Codex P1 on d2316043f2).
      await trx('customers').where({ id: customer.id }).forUpdate().first('id');
      await assertCustomerStillActive(trx, customer.id);
      // Template row lock + revalidation for EVERY template key, not only
      // the termite branch (Codex #5463 P1): `loaded` was read before this
      // transaction, so this request may have waited behind a publish, the
      // version editor, the v2 migration rollback, or a content migration
      // that activated a new version — the render above was captured before
      // the wait, and inserting it unchecked would issue a just-deactivated
      // version's wording (e.g. a residential agreement without the
      // rate-review disclosure, after the rollout). Pointer or status moved
      // → 409; the admin reloads and reissues from the now-active version.
      await lockActiveVersionForIssue(trx, loaded);
      if (isProgramAgreement) {
        // One live program request per customer/property — the same
        // invariant the accept-time service, the sweeps, and the rollback
        // enforce. A manual issue is a replacement: supersede the prior
        // open requests instead of stacking a second live signing flow
        // (or inserting beside a source a rollback just restored).
        // Conditional cancel: a signature committed concurrently wins.
        const openPrior = await trx('customer_contracts')
          .where({ customer_id: customer.id, contract_type: 'document_template' })
          .whereIn('document_template_key', PROGRAM_TEMPLATE_KEYS)
          .whereIn('status', ['draft', 'sent', 'viewed'])
          .forUpdate()
          .select('id', 'document_variables_snapshot');
        const newAddress = normalizeAddress(liveContext.customer?.address);
        for (const prior of openPrior) {
          // Per-PROPERTY, mirroring classifyExistingAgreement: a provably
          // different property's open request keeps its signing flow;
          // unprovable addresses stay conservative (supersede — one live
          // flow when properties can't be distinguished).
          let ps = prior.document_variables_snapshot;
          if (typeof ps === 'string') { try { ps = JSON.parse(ps); } catch { ps = null; } }
          const priorAddress = normalizeAddress(ps?.estimate?.address || ps?.customer?.address);
          if (priorAddress && newAddress && priorAddress !== newAddress) continue;
          const cancelled = await trx('customer_contracts')
            .where({ id: prior.id })
            .whereIn('status', ['draft', 'sent', 'viewed'])
            .update({
              status: 'cancelled',
              cancelled_at: new Date(),
              cancelled_reason: 'Superseded by a newer manually issued program agreement',
              updated_at: new Date(),
            });
          if (!cancelled) continue;
          await trx('customer_contract_events').insert({
            contract_id: prior.id,
            customer_id: customer.id,
            event_type: 'cancelled',
            actor_type: 'admin',
            actor_id: req.technicianId || null,
            metadata: jsonb({ reason: 'superseded_by_manual_reissue' }, {}),
          });
        }
      }
      await supersedeOpenNewConstructionWarranty(trx, {
        templateKey: loaded.template.template_key,
        customerId: customer.id,
        context: liveContext,
        actorId: req.technicianId,
      });
      const draftOnly = req.body?.draftOnly === true;
      const delivery = issueDeliveryState(loaded.template.template_key, token, expiresAt, new Date(), { draftOnly });
      const [row] = await trx('customer_contracts').insert({
        customer_id: customer.id,
        created_by: req.technicianId || null,
        contract_type: 'document_template',
        title: liveRendered.title || loaded.activeVersion.title || loaded.template.name,
        ...recipientCols,
        service_name: liveContext.service?.name || null,
        esign_disclosure_snapshot: loaded.activeVersion.signer_disclosure || ESIGN_DISCLOSURE,
        contract_text_snapshot: liveRendered.body,
        ...delivery.fields,
        document_template_id: loaded.template.id,
        document_template_version_id: loaded.activeVersion.id,
        document_template_key: loaded.template.template_key,
        requires_signature_snapshot: loaded.template.requires_signature !== false,
        document_variables_snapshot: jsonb(liveContext, {}),
        document_render_summary: jsonb(liveRendered.renderSummary, {}),
      }).returning('*');
      await insertContractEvent(trx, row.id, customer.id, req, {
        templateKey: loaded.template.template_key,
        templateVersionId: loaded.activeVersion.id,
        unresolvedVariables: liveRendered.unresolvedVariables,
        recipientType: recipientSpec.recipientType,
        ...(recipientSpec.recipientRole ? { recipientRole: recipientSpec.recipientRole } : {}),
        ...(recipientSpec.recipientType === 'third_party' ? { authorityConfirmed: Boolean(recipientSpec.authorityConfirmed) } : {}),
      });
      if (delivery.linkCreated) await trx('customer_contract_events').insert({
        contract_id: row.id,
        customer_id: customer.id,
        event_type: 'share_link_created',
        actor_type: 'admin',
        actor_id: req.technicianId || null,
        ip: req.ip || null,
        user_agent: req.get('user-agent') || null,
        metadata: jsonb({ expiresAt: expiresAt.toISOString() }, {}),
      });
      return { row, liveRendered, signingUrl: delivery.signingUrl };
    });

    const hydrated = await contractQuery().where('cc.id', contract.row.id).first();
    // A draft warranty has no link yet (Document Requests sends it).
    const { signingUrl } = contract;
    res.status(201).json({
      contract: serializeContract(hydrated, { signingUrl }),
      signingUrl,
      // The LOCKED render (r38): the persisted snapshot was rebuilt under
      // the fence — returning the pre-lock render let staff preview text
      // that differs from what the signing link actually shows.
      rendered: contract.liveRendered,
    });
  } catch (err) {
    sendRouteError(res, err, next);
  }
});

function cleanRecipientName(value) {
  const str = String(value || '').trim();
  return str || null;
}

// The Intelligence Bar's new_contract: the text the handler below would issue, with nothing saved. `req` carries the staff
// member who signs for Waves. Null when the template cannot be issued.
async function renderContractForBar({ templateKey, customer, values, req }) {
  const loaded = await loadTemplateByKey(templateKey);
  if (loaded?.template.status !== 'active' || !loaded.activeVersion) return null;
  const { context, rendered } = await renderIssuedTemplate({ loaded, sanitizedBody: { values: sanitizeManualValues(values) }, customer, propertyAddress: '', req });
  return { ...loaded, context, rendered };
}

// The send panel's own create handler, as registered above, asked for a draft.
function createDraftContractFromBar({ templateKey, customerId, values, req }) {
  const { route } = router.stack.find((layer) => layer.route?.path === '/:key/contracts' && layer.route.methods.post);
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    const request = { ...req, params: { key: templateKey }, body: { customerId, values, draftOnly: true } };
    Promise.resolve(route.stack.at(-1).handle(request, res, reject)).catch(reject);
  });
}

module.exports = router;
module.exports.renderContractForBar = renderContractForBar;
module.exports.createDraftContractFromBar = createDraftContractFromBar;
