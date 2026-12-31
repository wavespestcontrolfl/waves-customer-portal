const db = require('../models/db');
const Joi = require('joi');
const { recordAuditEvent } = require('./audit-log');
const { sourceSchema, policySchema, validate, reject, hash, renderSource, checkRelease, parseSignedName, hasSignatureField } = require('./staff-document-source');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');

const ACKNOWLEDGMENT = 'I have read this policy version and acknowledge receipt. I intend my typed name to serve as my electronic signature for this acknowledgment (Florida Statutes 668.50).';
const sourceOf = version => ({ title: version.title, body: version.body, metadata: version.staff_metadata });
const isAdmin = actor => actor.role === 'admin';
const versionRequiresSignature = (doc, version) => doc.staff_kind === 'policy' || hasSignatureField(version?.staff_metadata?.fields);

function cleanEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return {};
  const out = {};
  if (evidence.ip) out.ip = String(evidence.ip).slice(0, 64);
  if (evidence.user_agent) out.user_agent = String(evidence.user_agent).slice(0, 255);
  return out;
}

async function audit(trx, actor, action, resourceId, metadata = {}, evidence = {}) {
  const ev = cleanEvidence(evidence);
  await recordAuditEvent({ actor_type: isAdmin(actor) ? 'admin' : 'technician', actor_id: actor.id,
    action: `staff_document.${action}`, resource_type: 'staff_document', resource_id: resourceId,
    ip_address: ev.ip || null, user_agent: ev.user_agent || null,
    metadata, critical: true, trx });
}

async function lockLibrary(trx) {
  // Shared with policy fan-out so no concurrent issuance misses a policy change.
  await trx.raw('SELECT pg_advisory_xact_lock(73108, 1)');
}

async function policyAt(conn, at) {
  return conn('policy_values').where('effective_at', '<=', at).orderBy('effective_at', 'desc').first();
}

async function loadDocument(conn, id, actor) {
  const document = await conn('document_templates').where({ id, audience: 'staff' }).first();
  if (!document || (!isAdmin(actor) && document.staff_access !== 'staff')) reject('Document not found', 404);
  return document;
}

async function activeOwner(conn, id) {
  const owner = id && await conn('technicians').where({ id, employment_status: 'active' }).first('id', 'role');
  if (!owner) reject('Choose an active staff member as owner.');
  return owner;
}

async function insertVersion(trx, document, source, actor) {
  const row = await trx('document_template_versions').where({ template_id: document.id }).max('version_number as last').first();
  // A withdrawn draft's number is never used again: a chat that read it must not take this one for it.
  const gone = await trx('audit_log').where({ action: 'staff_document.draft_withdrawn', resource_id: document.id }).first(trx.raw("max((metadata->>'version_number')::int) as last"));
  const [version] = await trx('document_template_versions').insert({
    template_id: document.id, version_number: Math.max(row.last, gone.last) + 1,
    title: source.title, body: source.body, staff_metadata: JSON.stringify(source.metadata), created_by: actor.id,
  }).returning('*');
  return version;
}

function previewOf(version, policy) {
  const rendered = renderSource(sourceOf(version), policy?.values);
  const policyId = rendered.used_variables.length ? policy?.id || null : null;
  return { rendered, preview_hash: hash({ version_id: version.id, policy_values_id: policyId, rendered }) };
}

async function preview(id, versionId, at, actor) {
  await loadDocument(db, id, actor);
  const version = await db('document_template_versions').where({ id: versionId, template_id: id }).first();
  if (!version) reject('Version not found', 404);
  if (version.published_at) reject('Issued versions already have immutable wording.', 409);
  return { ...previewOf(version, await policyAt(db, at)), effective_at: new Date(at).toISOString() };
}

async function issueVersion(trx, document, version, policy, at, actor) {
  const source = sourceOf(version);
  const rendered = renderSource(source, policy?.values);
  checkRelease(source, rendered, at);
  const snapshot = { ...rendered, kind: document.staff_kind,
    version_number: version.version_number, effective_at: new Date(at).toISOString(),
    policy_values: rendered.used_variables.length ? policy.values : null,
    acknowledgment_statement: document.staff_kind === 'policy' ? ACKNOWLEDGMENT : null };
  const [issued] = await trx('document_template_versions').where({ id: version.id }).whereNull('content_snapshot').update({
    content_snapshot: JSON.stringify(snapshot), content_hash: hash(snapshot), effective_at: at,
    published_at: trx.fn.now(), approved_by: actor.id, policy_values_id: rendered.used_variables.length ? policy.id : null,
  }).returning('*');
  if (!issued) reject('This version has already been issued.', 409);
  await trx('document_templates').where({ id: document.id }).update({
    name: rendered.title, status: 'active', requires_signature: versionRequiresSignature(document, version), updated_at: trx.fn.now(), updated_by: actor.id,
  });
  await audit(trx, actor, 'issued', document.id, { version_id: issued.id, hash: issued.content_hash, policy_values_id: issued.policy_values_id });
  return issued;
}

function normalizeSourceInput(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const trimStr = v => (typeof v === 'string' ? v.trim() : v);
  const meta = raw.metadata && typeof raw.metadata === 'object' ? {
    ...raw.metadata,
    owner_role: trimStr(raw.metadata.owner_role),
  } : raw.metadata;
  return { ...raw, title: trimStr(raw.title), metadata: meta };
}

function normalizePolicyInput(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const trimStr = v => (typeof v === 'string' ? v.trim() : v);
  const trimList = list => (Array.isArray(list) ? list.map(trimStr) : list);
  return {
    ...raw,
    pay_schedule: trimStr(raw.pay_schedule),
    paid_holidays: trimList(raw.paid_holidays),
    unpaid_holidays: trimList(raw.unpaid_holidays),
    equipment_deduction_terms: trimStr(raw.equipment_deduction_terms),
  };
}

/** `also(trx, version)` runs in the save's own transaction, for what must be kept with it. */
async function saveDraft(input, actor, also = null) {
  const source = validate(sourceSchema, normalizeSourceInput(input.source));
  renderSource(source, null);
  return db.transaction(async trx => {
    await lockLibrary(trx);
    let document;
    if (input.id) {
      document = await loadDocument(trx, input.id, actor);
      const latest = await trx('document_template_versions').where({ template_id: document.id }).orderBy('version_number', 'desc').first('id');
      if (latest.id !== input.base_version_id) reject('The document changed. Reload before saving.', 409);
      await trx('document_templates').where({ id: document.id }).update({ updated_at: trx.fn.now(), updated_by: actor.id });
    } else {
      if (!['policy', 'procedure', 'form'].includes(input.kind) || !['staff', 'admin'].includes(input.access)) reject('Choose a document type and access scope.');
      if (!/^[a-z][a-z0-9-]{2,79}$/.test(input.key || '')) reject('Use a stable lowercase document key.');
      if (input.legacy_company_document_id && !await trx('company_documents').where({ id: input.legacy_company_document_id, technician_id: null }).first('id')) reject('Company attachment not found.');
      [document] = await trx('document_templates').insert({
        template_key: `staff.${input.key}`, name: source.title, category: 'staff', document_type: input.kind,
        audience: 'staff', staff_kind: input.kind, staff_access: input.access, status: 'draft',
        requires_signature: input.kind === 'policy' || hasSignatureField(source.metadata.fields), created_by: actor.id, updated_by: actor.id,
        legacy_company_document_id: input.legacy_company_document_id || null,
      }).returning('*');
    }
    if (document.staff_kind !== 'form' && source.metadata.fields.length) reject('Record fields belong to forms. Procedures use clause checklists.');
    const version = await insertVersion(trx, document, source, actor);
    await audit(trx, actor, 'draft_created', document.id, { version_id: version.id });
    if (also) await also(trx, version);
    return { document, version };
  });
}

/** Takes back a draft nobody issued, while it is still the newest version. True when it did. */
async function withdrawDraft(trx, id, versionId, actor) {
  await lockLibrary(trx);
  const latest = await trx('document_template_versions').where({ template_id: id }).orderBy('version_number', 'desc').first('id', 'version_number', 'published_at', 'content_snapshot');
  if (latest?.id !== versionId || latest.published_at || latest.content_snapshot) return false;
  await trx('document_template_versions').where({ id: versionId }).del();
  await audit(trx, actor, 'draft_withdrawn', id, { version_id: versionId, version_number: latest.version_number });
  return true;
}

async function publish(id, versionId, at, previewHash, actor) {
  return db.transaction(async trx => {
    await lockLibrary(trx);
    const document = await loadDocument(trx, id, actor);
    const version = await trx('document_template_versions').where({ id: versionId, template_id: id }).first();
    if (!version) reject('Version not found', 404);
    if (version.content_snapshot) reject('Issued versions are immutable. Create a revision.', 409);
    const latest = await trx('document_template_versions').where({ template_id: id }).orderBy('version_number', 'desc').first('id');
    if (latest.id !== version.id) reject('Only the latest draft can be issued.', 409);
    const issued = await trx('document_template_versions').where({ template_id: id }).whereNotNull('published_at').orderBy('effective_at', 'desc').first();
    if (issued && new Date(at) <= new Date(issued.effective_at)) reject('Effective date must follow the previous issued version.', 409);
    // Future policy changes have already prepared a replacement. Do not insert
    // another version before them and silently make that replacement stale.
    const usesPolicy = renderSource(sourceOf(version), null).used_variables.length > 0;
    if (usesPolicy && await trx('policy_values').where('effective_at', '>', at).first('id')) reject('Choose an effective date on or after the scheduled policy revision.', 409);
    const policy = await policyAt(trx, at);
    if (previewOf(version, policy).preview_hash !== previewHash) reject('The wording changed since preview. Refresh the wording and review it again.', 409);
    return issueVersion(trx, document, version, policy, at, actor);
  });
}

async function setOnboardingRequired(id, required, actor) {
  return db.transaction(async trx => {
    await lockLibrary(trx);
    const document = await loadDocument(trx, id, actor);
    if (document.onboarding_required === required) return document;
    const [updated] = await trx('document_templates').where({ id }).update({ onboarding_required: required, updated_at: trx.fn.now(), updated_by: actor.id }).returning('*');
    await audit(trx, actor, required ? 'onboarding_required' : 'onboarding_not_required', id, {});
    return updated;
  });
}

async function updatePolicy(input, at, actor) {
  const values = validate(policySchema, normalizePolicyInput(input.values));
  if (values.paid_holidays.some(name => values.unpaid_holidays.includes(name))) reject('A holiday cannot be both paid and unpaid.');
  return db.transaction(async trx => {
    await lockLibrary(trx);
    const previous = await trx('policy_values').orderBy('revision', 'desc').first();
    if ((previous?.id || null) !== input.base_revision_id) reject('Policy values changed. Reload before issuing.', 409);
    if (previous && new Date(at) <= new Date(previous.effective_at)) reject('Effective date must follow the previous policy revision.');
    const [policy] = await trx('policy_values').insert({ revision: (previous?.revision || 0) + 1,
      values: JSON.stringify(values), effective_at: at, content_hash: hash(values), approved_by: actor.id }).returning('*');
    const documents = await trx('document_templates').where({ audience: 'staff' }).orderBy('id');
    const revised = [];
    for (const document of documents) {
      const issued = await trx('document_template_versions').where({ template_id: document.id }).whereNotNull('published_at').orderBy('effective_at', 'desc');
      const version = issued.find(item => new Date(item.effective_at) <= new Date(at));
      const scheduled = issued.filter(item => new Date(item.effective_at) >= new Date(at));
      // A scheduled unbound replacement must not hide the current bindings,
      // nor may an intervening bound version retain stale future values.
      if (![version, ...scheduled].some(item => item?.content_snapshot.used_variables.length)) continue;
      if (scheduled.length) reject(`Policy change must follow the scheduled version of ${document.name}.`, 409);
      const latest = await trx('document_template_versions').where({ template_id: document.id }).orderBy('version_number', 'desc').first('published_at');
      if (!latest.published_at) reject(`Issue the pending draft of ${document.name} before changing shared policy values.`, 409);
      const draft = await insertVersion(trx, document, sourceOf(version), actor);
      try {
        revised.push(await issueVersion(trx, document, draft, policy, at, actor));
      } catch (err) {
        if (err.status) reject(`${document.name}: ${err.message}`, err.status);
        throw err;
      }
    }
    await audit(trx, actor, 'policy_values_issued', policy.id, { previous_id: previous?.id || null, hash: policy.content_hash, versions: revised.map(v => v.id) });
    return { policy, revised_version_ids: revised.map(v => v.id) };
  });
}

async function list(actor, { at = new Date(), search = '', asOf = false } = {}) {
  if (!isAdmin(actor) && new Date(at) > new Date()) at = new Date();
  const documents = await db('document_templates').where({ audience: 'staff' }).modify(q => {
    if (!isAdmin(actor)) q.where('staff_access', 'staff');
  }).orderBy('name');
  if (!documents.length) return [];
  const versions = await db('document_template_versions').whereIn('template_id', documents.map(document => document.id))
    .distinctOn('template_id').orderBy('template_id').modify(q => {
      if (!isAdmin(actor) || asOf) q.whereNotNull('published_at').where('effective_at', '<=', at).orderBy('effective_at', 'desc');
    }).orderBy('version_number', 'desc');
  const byTemplate = new Map(versions.map(version => [version.template_id, version]));
  const result = [];
  for (const document of documents) {
    const version = byTemplate.get(document.id);
    if (!version) continue;
    const title = version.content_snapshot?.title || version.title;
    if (search && !`${title} ${version.content_snapshot?.body || version.body}`.toLowerCase().includes(search.toLowerCase())) continue;
    result.push({ ...document, requires_signature: versionRequiresSignature(document, version),
      version_id: version.id, title, version_number: version.version_number,
      effective_at: version.effective_at, review_on: version.staff_metadata.review_on, owner_role: version.staff_metadata.owner_role,
      issued: !!version.published_at });
  }
  return result;
}

async function detail(id, actor, versionId = null, at = null) {
  const document = await loadDocument(db, id, actor);
  const versions = await db('document_template_versions').where({ template_id: id }).modify(q => {
    if (!isAdmin(actor)) q.whereNotNull('published_at').where('effective_at', '<=', new Date());
  }).orderBy('version_number', 'desc');
  const inForceAt = at || new Date();
  const version = versionId ? versions.find(v => v.id === versionId) : versions.find(v => v.effective_at && new Date(v.effective_at) <= new Date(inForceAt)) || (isAdmin(actor) && !at ? versions[0] : null);
  if (!version) reject('Version not found', 404);
  const policy = await policyAt(db, version.effective_at || new Date());
  const rendered = version.content_snapshot || renderSource(sourceOf(version), policy?.values);
  const acknowledgments = await db('staff_document_acknowledgments').where({ version_id: version.id }).modify(q => { if (!isAdmin(actor)) q.where('technician_id', actor.id); });
  const records = await db('staff_document_records').where({ version_id: version.id }).modify(q => { if (!isAdmin(actor)) q.where('owner_id', actor.id); }).orderBy('created_at', 'desc');
  const staffIds = [...new Set([...acknowledgments.map(a => a.technician_id), ...records.map(r => r.owner_id)].filter(Boolean))];
  const namesById = staffIds.length
    ? new Map((await db('technicians').whereIn('id', staffIds).select('id', 'name')).map(row => [row.id, row.name]))
    : new Map();
  const currentVersion = versions.find(v => v.published_at && new Date(v.effective_at) <= new Date());
  return { document: { ...document, requires_signature: versionRequiresSignature(document, version) },
    version, rendered, current_version_id: currentVersion?.id || null,
    versions: versions.map(v => ({ id: v.id, number: v.version_number, effective_at: v.effective_at, hash: v.content_hash, issued: !!v.published_at })),
    acknowledgments: acknowledgments.map(a => ({ ...a, technician_name: namesById.get(a.technician_id) || null })),
    records: records.map(r => ({ ...r, owner_name: namesById.get(r.owner_id) || null })) };
}

async function recordableVersion(trx, id, actor, kind, { lock = true } = {}) {
  if (lock) await lockLibrary(trx);
  const now = new Date();
  const version = await trx('document_template_versions').where({ id }).whereNotNull('published_at').where('effective_at', '<=', now).first();
  if (!version) reject('Version not found', 404);
  const document = await loadDocument(trx, version.template_id, actor);
  const current = await trx('document_template_versions').where({ template_id: version.template_id })
    .whereNotNull('published_at').where('effective_at', '<=', now).orderBy('effective_at', 'desc').first('id');
  if (current.id !== version.id) reject('This version has been superseded. Open the current version to sign or record work.', 409);
  if (kind === 'acknowledgment' && document.staff_kind !== 'policy') reject('Only policies require acknowledgment.');
  if (kind === 'record' && document.staff_kind === 'policy') reject('Policies use acknowledgments.');
  return version;
}

async function acknowledge(versionId, input, actor, evidence = {}) {
  const signedName = parseSignedName(input.signed_name);
  if (input.accepted !== true || !signedName) reject('Type your full name (first and last) and confirm the acknowledgment.');
  return db.transaction(async trx => {
    const version = await recordableVersion(trx, versionId, actor, 'acknowledgment');
    if (input.content_hash !== version.content_hash) reject('The displayed hash does not match this version.', 409);
    const [row] = await trx('staff_document_acknowledgments').insert({ version_id: version.id, technician_id: actor.id,
      content_hash: version.content_hash, signed_name: signedName, statement: version.content_snapshot.acknowledgment_statement,
    }).onConflict(['version_id', 'technician_id']).ignore().returning('*');
    if (row) {
      await audit(trx, actor, 'acknowledged', version.template_id, {
        acknowledgment_id: row.id, version_id: version.id, hash: version.content_hash,
      }, evidence);
    }
    return row || trx('staff_document_acknowledgments').where({ version_id: version.id, technician_id: actor.id }).first();
  });
}

const ANSWER_FIELD_TYPES = {
  text: Joi.string().max(8000).allow(''),
  textarea: Joi.string().max(8000).allow(''),
  date: Joi.string().isoDate().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(''),
  checkbox: Joi.boolean(),
};

function answerSchema(fields, complete) {
  const shape = {};
  for (const field of fields) {
    let rule = ANSWER_FIELD_TYPES[field.type].label(field.label);
    if (complete && field.required) rule = field.type === 'checkbox' ? rule.valid(true).required() : rule.invalid('').trim().required();
    shape[field.id] = rule;
  }
  return Joi.object(shape).required();
}

function enforceSignatureAnswers(fields, answers, { complete, forOtherOwner }) {
  if (!hasSignatureField(fields)) return;
  if (forOtherOwner) {
    const hasPrefilledSig = Boolean(String(answers['signed-name'] || '').trim());
    const hasCheckedBox = fields.some(field => field.type === 'checkbox' && answers[field.id] === true);
    if (hasPrefilledSig || hasCheckedBox) reject('Leave signature and agreement boxes blank when saving a draft for another staff member.');
  }
  if (complete) {
    const parsedName = parseSignedName(answers['signed-name']);
    if (!parsedName) reject('Type your full name (first and last) to sign this agreement.');
    answers['signed-name'] = parsedName;
  }
}

function recordAnswers(version, input, { forOtherOwner = false } = {}) {
  const fields = version.staff_metadata.fields;
  const fieldById = new Map(fields.map(field => [field.id, field]));
  const rawAnswers = input.answers && typeof input.answers === 'object' && !Array.isArray(input.answers)
    ? Object.fromEntries(Object.entries(input.answers).map(([key, val]) => {
      const f = fieldById.get(key);
      if (typeof val === 'string' && f && (f.type === 'text' || f.type === 'textarea' || f.type === 'date')) return [key, val.trim()];
      return [key, val];
    }))
    : input.answers;
  const answers = validate(answerSchema(fields, input.complete), rawAnswers);
  enforceSignatureAnswers(fields, answers, { complete: input.complete, forOtherOwner });
  const ids = version.content_snapshot.sections.map(section => section.id);
  const steps = validate(Joi.array().items(Joi.string().valid(...ids)).unique().required(), input.completed_steps);
  if (input.complete && version.content_snapshot.kind === 'procedure' && steps.length !== ids.length) reject('Complete every procedure step.');
  return { answers: JSON.stringify(answers), completed_steps: JSON.stringify(steps) };
}

async function saveRecord(versionId, input, actor, evidence = {}) {
  return db.transaction(async trx => {
    const version = await recordableVersion(trx, versionId, actor, 'record');
    if (input.content_hash !== version.content_hash) reject('The displayed hash does not match this version.', 409);
    const owner = await activeOwner(trx, input.owner_id);
    await loadDocument(trx, version.template_id, owner);
    if (!isAdmin(actor) && input.owner_id !== actor.id) reject('Only an admin may assign a record to another staff member.', 403);
    if (input.complete && input.owner_id !== actor.id) reject('Only the assigned owner may complete this record.', 403);
    const values = { ...recordAnswers(version, input, { forOtherOwner: input.owner_id !== actor.id }), owner_id: input.owner_id, due_at: input.due_at,
      updated_at: trx.fn.now(), completed_at: input.complete ? trx.fn.now() : null };
    let row;
    if (input.id) {
      const existing = await trx('staff_document_records').where({ id: input.id, version_id: versionId }).forUpdate().first();
      if (!existing || (!isAdmin(actor) && existing.owner_id !== actor.id)) reject('Record not found', 404);
      if (existing.completed_at) reject('Completed records are immutable.', 409);
      if (new Date(existing.updated_at).toISOString() !== input.base_updated_at) reject('Record changed. Reload before saving.', 409);
      [row] = await trx('staff_document_records').where({ id: existing.id }).update(values).returning('*');
    } else {
      [row] = await trx('staff_document_records').insert({ ...values, version_id: versionId, content_hash: version.content_hash, created_by: actor.id }).returning('*');
    }
    await audit(trx, actor, input.complete ? 'record_completed' : 'record_saved', version.template_id, {
      record_id: row.id, version_id: version.id, owner_id: row.owner_id, due_at: row.due_at,
    }, input.complete ? evidence : {});
    return row;
  });
}

// Form prefill (GATE_STAFF_DOC_PREFILL): template_key -> field id -> technicians column.
// A form field gets a value only when it is listed here, exists on the version, is not a
// checkbox and is not a typed signature. Dates are date-only (YYYY-MM-DD).
const PREFILL_MAP = {
  'staff.vehicle-use-commuting-agreement': { vehicle: 'vehicle_name', 'home-address': 'address', 'start-date': 'hire_date' },
};
const NEVER_PREFILL_IDS = new Set(['signed-name']);

async function prefillAnswers(versionId, ownerId, actor) {
  const version = await recordableVersion(db, versionId, actor, 'record', { lock: false });
  const document = await loadDocument(db, version.template_id, actor);
  if (document.staff_kind !== 'form') reject('Only forms can be prefilled.');
  if (!isAdmin(actor) && ownerId !== actor.id) reject('Only an admin may prefill a record for another staff member.', 403);
  const owner = await activeOwner(db, ownerId);
  await loadDocument(db, version.template_id, owner);
  const map = PREFILL_MAP[document.template_key] || {};
  const wanted = prefillableFields(map, version.staff_metadata.fields);
  const source = wanted.length ? await db('technicians').where({ id: ownerId }).first(...new Set(wanted.map(field => map[field.id]))) : null;
  return prefillValues(map, wanted, source);
}

// Fields a map may fill: present on the version, never a checkbox, never a typed signature.
function prefillableFields(map, fields) {
  return fields.filter(field => map[field.id] && field.type !== 'checkbox' && !NEVER_PREFILL_IDS.has(field.id));
}

function prefillValues(map, fields, source) {
  const answers = {};
  for (const field of prefillableFields(map, fields)) {
    const raw = source?.[map[field.id]];
    const value = field.type === 'date' ? dateOnlyString(raw) : typeof raw === 'string' ? raw.trim() : null;
    if (value && (field.type !== 'date' || validDateOnly(value))) answers[field.id] = value;
  }
  return { answers, fields: Object.keys(answers) };
}

module.exports = { saveDraft, withdrawDraft, preview, publish, setOnboardingRequired, updatePolicy, list, detail, acknowledge, saveRecord, prefillAnswers, prefillValues, recordAnswers, parseSignedName, hasSignatureField, ACKNOWLEDGMENT };
