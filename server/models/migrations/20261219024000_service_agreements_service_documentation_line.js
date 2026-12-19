'use strict';

// Service documentation disclosure across Waves' 7 customer service agreements
// (owner 2026-12-18, "ok option 1"): replaces the older pest-only "Visit recap:"
// line on service_agreement.residential_pest and adds the approved paragraph
// right after "Customer responsibilities:" on the other 6 customer agreements,
// leaving FDACS statutory builder-termite forms and already-issued contract
// snapshots untouched.
//
// Same read-modify-write + FOR UPDATE + next version_number + active_version_id
// repoint pattern as 20260930213000 and 20261101233000.
// down(): documented no-op (owner rule 2026-08-09); rollback of wording is
// published forward from the admin document library.

const SERVICE_DOCUMENTATION_LINE = 'Service documentation: Your technician may take photographs, record short silent exterior video clips of the work, and dictate solo closeout notes (never recording customer conversations) for your visit recap and service record.';
const OLD_RECAP_CLIPS_LINE = 'Visit recap: your technician may record short video clips of the work for your visit recap.';
const ANCHOR_PREFIX = 'Customer responsibilities:';
const VISIT_RECAP_PREFIX = 'Visit recap:';

const TARGET_KEYS = Object.freeze([
  'service_agreement.bora_care',
  'service_agreement.commercial_pest',
  'service_agreement.lawn_ornamental',
  'service_agreement.residential_pest',
  'service_agreement.rodent_exclusion_guarantee',
  'service_agreement.termite_bond_repair',
  'service_agreement.termite_bond_retreatment',
]);

function findParagraphStarts(text, prefix) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|\\n)[ \\t]*${escaped}`, 'gi');
  const hits = [];
  let m = re.exec(text);
  while (m) {
    hits.push(m.index + m[1].length);
    m = re.exec(text);
  }
  return hits;
}

function paragraphBounds(text, start) {
  const lf = text.indexOf('\n', start);
  const rawEnd = lf === -1 ? text.length : lf;
  const trimmedEnd = rawEnd > start && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
  return { rawEnd, trimmedEnd };
}

/**
 * Upgrade the old "Visit recap:" line in place or splice SERVICE_DOCUMENTATION_LINE
 * as its own paragraph immediately after "Customer responsibilities:".
 * Preserves the body's line endings and fails closed on custom Visit recap text
 * or missing/duplicate anchors.
 */
function spliceServiceDocumentationLine(body) {
  const text = String(body || '');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';

  // Paragraph-start match on "Service documentation:" so commercial_pest's lowercase
  // phrase "with service documentation available" never causes a false skip, while any
  // existing or customized "Service documentation:" paragraph is skipped cleanly so
  // conflicting clauses can never coexist.
  const docStarts = findParagraphStarts(text, 'Service documentation:');
  if (docStarts.length > 0) {
    const exact = docStarts.length === 1
      && text.slice(docStarts[0], paragraphBounds(text, docStarts[0]).trimmedEnd).trimEnd() === SERVICE_DOCUMENTATION_LINE;
    return { body: text, changed: false, reason: exact ? 'already_present' : 'custom_service_documentation_present' };
  }

  // Upgrade exact legacy "Visit recap:" line in place; skip if custom/multiple
  // Visit recap paragraphs exist so two conflicting video clauses never coexist.
  const recapStarts = findParagraphStarts(text, VISIT_RECAP_PREFIX);
  if (recapStarts.length > 0) {
    if (recapStarts.length !== 1) {
      return { body: text, changed: false, reason: 'custom_visit_recap_present' };
    }
    const pos = recapStarts[0];
    const { trimmedEnd } = paragraphBounds(text, pos);
    if (text.slice(pos, trimmedEnd).trimEnd() !== OLD_RECAP_CLIPS_LINE) {
      return { body: text, changed: false, reason: 'custom_visit_recap_present' };
    }
    return {
      body: `${text.slice(0, pos)}${SERVICE_DOCUMENTATION_LINE}${text.slice(trimmedEnd)}`,
      changed: true,
      reason: 'replaced_recap',
    };
  }

  const anchors = findParagraphStarts(text, ANCHOR_PREFIX);
  if (anchors.length === 0) return { body: text, changed: false, reason: 'anchor_missing' };
  if (anchors.length > 1) return { body: text, changed: false, reason: 'ambiguous_anchor' };

  const { trimmedEnd } = paragraphBounds(text, anchors[0]);
  return {
    body: `${text.slice(0, trimmedEnd)}${eol}${eol}${SERVICE_DOCUMENTATION_LINE}${text.slice(trimmedEnd)}`,
    changed: true,
    reason: 'spliced',
  };
}

function jsonColumn(value, fallback) {
  if (value == null) return JSON.stringify(fallback);
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function parseJsonValue(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function sameJson(a, b) {
  return JSON.stringify(parseJsonValue(a) ?? null) === JSON.stringify(parseJsonValue(b) ?? null);
}

function isCanonicalSplice(version, active, splicedBody) {
  return version.body === splicedBody
    && version.title === active.title
    && (version.signer_disclosure || null) === (active.signer_disclosure || null)
    && sameJson(version.variables, active.variables)
    && sameJson(version.required_fields, active.required_fields);
}

exports.up = async function up(knex) {
  const hasTemplates = await knex.schema.hasTable('document_templates');
  const hasVersions = await knex.schema.hasTable('document_template_versions');
  if (!hasTemplates || !hasVersions) return;

  // Lock all target template rows in deterministic id order to avoid deadlocks.
  const templates = await knex('document_templates')
    .whereIn('template_key', TARGET_KEYS)
    .orderBy('id', 'asc')
    .forUpdate();

  for (const template of templates) {
    if (!template.active_version_id) continue;
    const active = await knex('document_template_versions')
      .where({ id: template.active_version_id })
      .first();
    if (!active) continue;

    const spliced = spliceServiceDocumentationLine(active.body);
    if (!spliced.changed) continue;

    const versions = await knex('document_template_versions')
      .where({ template_id: template.id })
      .orderBy('version_number', 'asc');
    let next = versions.find((v) => isCanonicalSplice(v, active, spliced.body)) || null;
    if (!next) {
      const nextNumber = Math.max(0, ...versions.map((v) => Number(v.version_number) || 0)) + 1;
      [next] = await knex('document_template_versions').insert({
        template_id: template.id,
        version_number: nextNumber,
        title: active.title,
        body: spliced.body,
        signer_disclosure: active.signer_disclosure,
        variables: jsonColumn(active.variables, []),
        required_fields: jsonColumn(active.required_fields, ['initials', 'signedName']),
        created_by: null,
        published_at: knex.fn.now(),
      }).returning('*');
    } else {
      await knex('document_template_versions').where({ id: next.id }).update({ published_at: knex.fn.now() });
    }

    await knex('document_templates').where({ id: template.id }).update({
      active_version_id: next.id,
      updated_at: knex.fn.now(),
    });
  }
};

exports.down = async function down() {
  // Documented no-op (owner rule 2026-08-09): version rows are document history.
};

exports.SERVICE_DOCUMENTATION_LINE = SERVICE_DOCUMENTATION_LINE;
exports.OLD_RECAP_CLIPS_LINE = OLD_RECAP_CLIPS_LINE;
exports.TARGET_KEYS = TARGET_KEYS;
exports.spliceServiceDocumentationLine = spliceServiceDocumentationLine;
