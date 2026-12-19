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

const TARGET_KEYS = Object.freeze([
  'service_agreement.bora_care',
  'service_agreement.commercial_pest',
  'service_agreement.lawn_ornamental',
  'service_agreement.residential_pest',
  'service_agreement.rodent_exclusion_guarantee',
  'service_agreement.termite_bond_repair',
  'service_agreement.termite_bond_retreatment',
]);

function splitParagraphBlocks(text) {
  const blocks = [];
  const sep = /\r?\n[ \t]*\r?\n+/g;
  let pos = 0;
  let m = sep.exec(text);
  while (m) {
    blocks.push({ start: pos, end: m.index, raw: text.slice(pos, m.index) });
    pos = m.index + m[0].length;
    m = sep.exec(text);
  }
  blocks.push({ start: pos, end: text.length, raw: text.slice(pos) });
  return blocks;
}

// Normalizes inline markdown, list/heading markers, and whitespace on one line so
// standalone or punctuated headings ("## Service documentation", "Service documentation : ...",
// "- **Service documentation:** ...") are matched without catching mid-sentence prose.
function lineHasHeading(line, label) {
  const cleaned = line
    .replace(/[*_`~]/g, '')
    .trim()
    .replace(/^(?:[-+•]|\d+[.)]|#{1,6})\s+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return cleaned === label
    || cleaned.startsWith(`${label}:`)
    || cleaned.startsWith(`${label} :`)
    || cleaned.startsWith(`${label} -`)
    || cleaned.startsWith(`${label} —`);
}

function linesWithHeading(text, label) {
  return text.split(/\r?\n/).filter((line) => lineHasHeading(line, label));
}

function blocksWithHeading(blocks, label) {
  return blocks.filter((b) => lineHasHeading(b.raw.split(/\r?\n/, 1)[0], label));
}

/**
 * Upgrade the exact legacy single-paragraph "Visit recap:" line in place, or splice
 * SERVICE_DOCUMENTATION_LINE as its own paragraph immediately after the complete
 * "Customer responsibilities:" paragraph (including multiline lists). Preserves line
 * endings and skips customized/bold/list/standalone disclosure clauses or ambiguous anchors.
 */
function spliceServiceDocumentationLine(body) {
  const text = String(body || '');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const blocks = splitParagraphBlocks(text);

  // Check EVERY line for a disclosure heading (mid-sentence prose like commercial_pest's
  // "with service documentation available" inside Service standards does not start a line).
  const docLines = linesWithHeading(text, 'service documentation');
  if (docLines.length > 0) {
    const exact = docLines.length === 1 && docLines[0].trim() === SERVICE_DOCUMENTATION_LINE;
    return { body: text, changed: false, reason: exact ? 'already_present' : 'custom_service_documentation_present' };
  }

  const recapLines = linesWithHeading(text, 'visit recap');
  if (recapLines.length > 0) {
    const recapBlocks = blocksWithHeading(blocks, 'visit recap');
    if (recapLines.length !== 1 || recapBlocks.length !== 1 || recapBlocks[0].raw.trimEnd() !== OLD_RECAP_CLIPS_LINE) {
      return { body: text, changed: false, reason: 'custom_visit_recap_present' };
    }
    const b = recapBlocks[0];
    return {
      body: `${text.slice(0, b.start)}${SERVICE_DOCUMENTATION_LINE}${text.slice(b.end)}`,
      changed: true,
      reason: 'replaced_recap',
    };
  }

  const anchors = blocksWithHeading(blocks, 'customer responsibilities');
  if (anchors.length === 0) return { body: text, changed: false, reason: 'anchor_missing' };
  if (anchors.length > 1) return { body: text, changed: false, reason: 'ambiguous_anchor' };

  const anchor = anchors[0];
  return {
    body: `${text.slice(0, anchor.end)}${eol}${eol}${SERVICE_DOCUMENTATION_LINE}${text.slice(anchor.end)}`,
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
