/**
 * Staff documents for the Intelligence Bar (search_staff_documents).
 *
 * Owner 2026-12-26: Waves AI answers from the staff documents. It reads what this login can already open on the Staff
 * documents page, through that page's own list: issued and in force, and for a technician only the ones marked for all
 * staff. Never a draft, an old version, a signature or a filled-in form. Nothing is copied into the knowledge index,
 * which other readers share.
 */
const db = require('../../models/db');
const documents = require('../staff-documents');
const { gateEnvValue } = require('../../config/feature-gates');
const { etDateString } = require('../../utils/datetime-et');

const CLAUSES = 6;
const CLAUSE_CHARS = 2000;
const DOCUMENT_CHARS = 12000;
const COMMON_WORDS = new Set(['the', 'and', 'for', 'are', 'our', 'you', 'your', 'can', 'what', 'when', 'where', 'who', 'how', 'why', 'does',
  'did', 'with', 'about', 'this', 'that', 'have', 'has', 'get', 'got', 'from', 'should', 'would', 'there', 'policy', 'document', 'documents', 'say', 'says']);

const stem = (word) => (word.length > 4 ? word.replace(/(?:ing|ies|ed|es|s|y)$/, '') : word);
const words = (text) => (String(text || '').toLowerCase().match(/[a-z0-9]+/g) || []).map(stem);

async function documentsInForce(role) {
  // `asOf` gives an admin the issued version in force too, never a newer draft.
  const listed = await documents.list({ role }, { asOf: true });
  const versions = await db('document_template_versions').whereIn('id', listed.map((row) => row.version_id)).select('id', 'content_snapshot');
  const snapshots = new Map(versions.map((row) => [row.id, row.content_snapshot]));
  return listed.map((row) => ({
    document: row.title, kind: row.staff_kind, in_force_since: etDateString(new Date(row.effective_at)),
    sections: snapshots.get(row.version_id)?.sections || [],
  }));
}

// A word few sections use counts for more, and so does one in a title.
function bestSections(library, query) {
  const asked = [...new Set(words(query))].filter((word) => word.length > 1 && !COMMON_WORDS.has(word));
  const rows = library.flatMap(({ sections, ...from }) => sections.map((section) => ({
    ...from, section: section.title, text: section.text, named: new Set(words(`${from.document} ${section.title}`)), said: words(section.text),
  })));
  const score = (row, word) => (row.named.has(word) ? 3 : 0) + Math.min(row.said.filter((said) => said === word).length, 3);
  const weight = new Map(asked.map((word) => [word, Math.log(1 + rows.length / (1 + rows.filter((row) => score(row, word)).length))]));
  return rows
    .map((row) => ({ row, points: asked.reduce((sum, word) => sum + score(row, word) * weight.get(word), 0) }))
    .filter(({ points }) => points > 0)
    .sort((a, b) => b.points - a.points)
    .slice(0, CLAUSES)
    .map(({ row: { named, said, text, ...rest } }) => ({ ...rest, ...cut(text, CLAUSE_CHARS) }));
}

function cut(text, room) {
  const all = Array.from(String(text || ''));
  return all.length > room ? { text: all.slice(0, room).join(''), cut_short: true } : { text: all.join('') };
}

function wholeDocument(library, name) {
  const wanted = name.trim().toLowerCase();
  const found = library.find(({ document }) => document.toLowerCase() === wanted);
  if (!found) return { error: 'No staff document you can open has that title.', documents: library.map(({ document }) => document) };
  const { sections, ...from } = found;
  return { ...from, ...cut(sections.map(({ title, text }) => `${title}\n${text}`).join('\n\n'), DOCUMENT_CHARS) };
}

async function searchStaffDocuments({ query, document } = {}, { technician }) {
  if (!gateEnvValue('GATE_CONTROLLED_STAFF_DOCUMENTS')) return { error: 'Staff documents are turned off.' };
  const library = await documentsInForce(technician ? 'technician' : 'admin');
  if (document) return wholeDocument(library, String(document));
  const results = bestSections(library, query);
  // The question may use other words than the document does: the section titles say which one to read.
  return { results, documents: library.map((row) => (results.length ? row.document : { document: row.document, sections: row.sections.map(({ title }) => title) })) };
}

module.exports = { searchStaffDocuments };
