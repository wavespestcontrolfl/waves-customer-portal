const { createHash } = require('node:crypto');
const Joi = require('joi');
const { escape: escapeEntities } = require('entities');
const { parseETDateTime } = require('../utils/datetime-et');
const { renderDocumentText } = require('./document-template-library');

const anchor = Joi.string().pattern(/^[a-z][a-z0-9-]{1,79}$/);
const date = Joi.string().isoDate().pattern(/^\d{4}-\d{2}-\d{2}$/);
const field = Joi.object({
  id: anchor.required(), label: Joi.string().max(180).required(),
  type: Joi.string().valid('text', 'textarea', 'date', 'checkbox').required(),
  required: Joi.boolean().required(),
});
const sourceSchema = Joi.object({
  title: Joi.string().trim().max(180).required(),
  body: Joi.string().max(80000).required(),
  metadata: Joi.object({
    owner_role: Joi.string().trim().max(120).allow(null).required(),
    review_on: date.allow(null).required(),
    citations: Joi.array().max(60).items(Joi.object({
      anchor: anchor.required(), label: Joi.string().max(240).required(),
      url: Joi.string().uri({ scheme: ['https'] }).max(1000).required(),
      verified_on: date.required(), review_on: date.required(),
    })).required(),
    fields: Joi.array().items(field).max(40).unique('id').required(),
  }).required(),
});
// Unresolved author placeholders (closed or unterminated) that must be resolved before issuing.
const UNRESOLVED_MARKER_RE = /\[(?:DECISION|OWNER|CPA|LAWYER(?:\/CPA)?|ATTORNEY|TO WRITE|TBD)\s*:(?:[^\]]*\]|[^\n]*)|\[(?:DECISION|OWNER|CPA|LAWYER(?:\/CPA)?|ATTORNEY|TO WRITE|TBD|BAR)\]/gi;
const SUBHEADING_RE = /^###\s+(.+?)(?:\s+\{#[^}]*\})?\s*$/;
const RULE_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TOP_BULLET_RE = /^[-*]\s+(.*)$/;
const NESTED_BULLET_RE = /^(?: {2,}|\t+)[-*]\s+(.*)$/;
const TOP_ORDERED_RE = /^(\d{1,9})[.)]\s+(.*)$/;
const NESTED_ORDERED_RE = /^(?: {2,}|\t+)(\d{1,9})[.)]\s+(.*)$/;
const INLINE_RE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|\*(?!\s)([^*\n]*[^\s*])\*/g;
const EMPHASIS_INNER_RE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)/g;
const TABLE_BR_TOKEN_RE = /`[^`\n]+`|<br\s*\/?>/gi;
const TABLE_SEP_RE = /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/;
const MAX_TABLE_COLS = 12;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_CELLS = 1000;

const policySchema = Joi.object({
  pay_frequency: Joi.string().valid('weekly', 'biweekly', 'semi-monthly', 'monthly').required(),
  pay_schedule: Joi.string().trim().max(500).required(),
  pto_accrual: Joi.array().min(1).max(20).items(Joi.object({
    after_years: Joi.number().min(0).max(60).required(),
    hours_per_year: Joi.number().min(0).max(2080).required(),
  })).unique('after_years').required(),
  paid_holidays: Joi.array().max(30).items(Joi.string().trim().max(100)).unique().required(),
  unpaid_holidays: Joi.array().max(30).items(Joi.string().trim().max(100)).unique().required(),
  equipment_deduction_terms: Joi.string().trim().max(4000).required(),
}).custom((values, helpers) => {
  const serialized = JSON.stringify(values);
  if (/\{\{/.test(serialized) || findUnresolvedMarkers(serialized).length) {
    return helpers.message('Resolve placeholders before issuing shared policy values.');
  }
  return values;
});

function findUnresolvedMarkers(text) {
  return String(text || '').match(UNRESOLVED_MARKER_RE) || [];
}

function findTemplateBindings(text) {
  return String(text || '').match(/\{\{[^}\n]*\}\}|\{\{/g) || [];
}

function isRequiredSignatureField(field) {
  return Boolean(field && field.id === 'signed-name' && field.type === 'text' && field.required === true);
}

function hasSignatureField(fields) {
  return Array.isArray(fields) && fields.some(isRequiredSignatureField);
}

// Typed full name: string only, trimmed, 3 to 180 characters, at least two words (first + last name).
function parseSignedName(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 3 || cleaned.length > 180) return null;
  return /^\S+(\s+\S+)+$/.test(cleaned) ? cleaned : null;
}

function reject(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function validate(schema, input) {
  const { value, error } = schema.validate(input, { convert: false, abortEarly: true });
  if (error) reject(error.details[0].message);
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}
function hash(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
function escapeHtml(value) {
  return escapeEntities(String(value));
}

// Deliberately bounded Markdown: clauses, ### subheadings, paragraphs,
// bullet/numbered lists (with one nested level), pipe tables (with <br> line
// breaks in cells), inline code, emphasis and HTTPS links. No raw HTML,
// executable MDX, images, embeds or remote resources.
function inline(value, allowEmphasis = true) {
  const text = String(value);
  const re = allowEmphasis ? INLINE_RE : EMPHASIS_INNER_RE;
  let out = '';
  let last = 0;
  re.lastIndex = 0;
  for (let match = re.exec(text); match; match = re.exec(text)) {
    out += escapeHtml(text.slice(last, match.index));
    if (match[1] !== undefined) out += `<code>${escapeHtml(match[1])}</code>`;
    else if (match[2] !== undefined) out += `<a href="${escapeHtml(match[3])}" rel="noopener noreferrer">${escapeHtml(match[2])}</a>`;
    else if (match[4] !== undefined) out += `<strong>${inline(match[4], false)}</strong>`;
    else out += `<em>${inline(match[5], false)}</em>`;
    last = match.index + match[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

function splitTableCellBreaks(value) {
  const text = String(value);
  const parts = [];
  let last = 0;
  TABLE_BR_TOKEN_RE.lastIndex = 0;
  for (let match = TABLE_BR_TOKEN_RE.exec(text); match; match = TABLE_BR_TOKEN_RE.exec(text)) {
    if (match[0][0] === '`') continue;
    parts.push(text.slice(last, match.index));
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  return parts;
}

function inlineTableCell(value) {
  return splitTableCellBreaks(value).map(part => inline(part)).join('<br>');
}

function splitTableCells(line) {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const cells = [];
  let current = '';
  let endedWithUnescapedPipe = false;
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '\\' && inner[i + 1] === '|') {
      current += '|';
      endedWithUnescapedPipe = false;
      i += 1;
    } else if (inner[i] === '|') {
      cells.push(current.trim());
      current = '';
      endedWithUnescapedPipe = true;
    } else {
      current += inner[i];
      endedWithUnescapedPipe = false;
    }
  }
  if (!endedWithUnescapedPipe) cells.push(current.trim());
  return cells;
}

function isTableStart(lines, index) {
  if (index + 1 >= lines.length) return false;
  if (!lines[index].includes('|') || !TABLE_SEP_RE.test(lines[index + 1].trim())) return false;
  return splitTableCells(lines[index]).length >= 2;
}

function tableIssue(headers, rows, usedCells) {
  if (headers.length > MAX_TABLE_COLS) return `Table exceeds the maximum of ${MAX_TABLE_COLS} columns.`;
  if (rows.length > MAX_TABLE_ROWS) return `Table exceeds the maximum of ${MAX_TABLE_ROWS} rows.`;
  if (rows.some(row => row.length > headers.length)) return 'Table row has more cells than the header row.';
  if (usedCells + headers.length * (rows.length + 1) > MAX_TABLE_CELLS) {
    return `Document tables exceed the maximum of ${MAX_TABLE_CELLS} rendered cells.`;
  }
  return null;
}

function renderTable(lines, startIndex, budget) {
  const headers = splitTableCells(lines[startIndex]);
  const rows = [];
  let cursor = startIndex + 2;
  while (cursor < lines.length && lines[cursor].includes('|') && lines[cursor].trim()) {
    rows.push(splitTableCells(lines[cursor]));
    cursor += 1;
  }
  const issue = tableIssue(headers, rows, budget.cells);
  if (issue) {
    budget.issues.push(issue);
    return { html: `<p>${lines.slice(startIndex, cursor).map(line => inline(line)).join('<br>')}</p>`, nextIndex: cursor };
  }
  budget.cells += headers.length * (rows.length + 1);
  const headHtml = `<thead><tr>${headers.map(cell => `<th>${inlineTableCell(cell)}</th>`).join('')}</tr></thead>`;
  const bodyHtml = rows.length
    ? `<tbody>${rows.map(row => `<tr>${headers.map((_, idx) => `<td>${inlineTableCell(row[idx] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>`
    : '';
  return { html: `<div class="staff-table-wrap"><table>${headHtml}${bodyHtml}</table></div>`, nextIndex: cursor };
}

function parseListLine(line) {
  if (RULE_RE.test(line)) return null;
  let match = NESTED_BULLET_RE.exec(line);
  if (match) return { nested: true, type: 'ul', text: match[1] };
  match = NESTED_ORDERED_RE.exec(line);
  if (match) return { nested: true, type: 'ol', number: Number(match[1]), text: match[2] };
  match = TOP_BULLET_RE.exec(line);
  if (match) return { nested: false, type: 'ul', text: match[1] };
  match = TOP_ORDERED_RE.exec(line);
  if (match) return { nested: false, type: 'ol', number: Number(match[1]), text: match[2] };
  return null;
}

function appendSublistItem(parentItem, parsed) {
  const lastSub = parentItem.sublists[parentItem.sublists.length - 1];
  if (lastSub && lastSub.type === parsed.type) lastSub.items.push(parsed);
  else parentItem.sublists.push({ type: parsed.type, items: [parsed] });
}

function renderListHtml(list) {
  const renderItem = item => {
    const attr = list.type === 'ol' ? ` value="${item.number}"` : '';
    const subHtml = item.sublists.map(sub => {
      const subItems = sub.items.map(s => `<li${sub.type === 'ol' ? ` value="${s.number}"` : ''}>${inline(s.text)}</li>`).join('');
      return `<${sub.type}>${subItems}</${sub.type}>`;
    }).join('');
    return `<li${attr}>${inline(item.text)}${subHtml}</li>`;
  };
  return `<${list.type}>${list.items.map(renderItem).join('')}</${list.type}>`;
}

function parseListBlock(lines, startIndex) {
  const first = parseListLine(lines[startIndex]);
  const list = { type: first.type, items: [] };
  let i = startIndex;
  while (i < lines.length && !isTableStart(lines, i) && !SUBHEADING_RE.test(lines[i])) {
    const parsed = parseListLine(lines[i]);
    if (!parsed) break;
    if (parsed.nested && list.items.length > 0) {
      appendSublistItem(list.items[list.items.length - 1], parsed);
    } else if (parsed.type === list.type && (!parsed.nested || list.items.length === 0)) {
      list.items.push({ text: parsed.text, number: parsed.number, sublists: [] });
    } else {
      break;
    }
    i += 1;
  }
  return { html: renderListHtml(list), nextIndex: i };
}

function renderParagraphBlock(paragraph, budget) {
  const lines = paragraph.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const subheading = SUBHEADING_RE.exec(lines[i]);
    if (subheading) {
      out.push(`<h3>${inline(subheading[1])}</h3>`);
      i += 1;
    } else if (isTableStart(lines, i)) {
      const table = renderTable(lines, i, budget);
      out.push(table.html);
      i = table.nextIndex;
    } else if (RULE_RE.test(lines[i])) {
      out.push('<hr>');
      i += 1;
    } else if (parseListLine(lines[i])) {
      const list = parseListBlock(lines, i);
      out.push(list.html);
      i = list.nextIndex;
    } else {
      const plain = [];
      while (
        i < lines.length
        && !SUBHEADING_RE.test(lines[i])
        && !isTableStart(lines, i)
        && !RULE_RE.test(lines[i])
        && !parseListLine(lines[i])
      ) {
        plain.push(inline(lines[i]));
        i += 1;
      }
      out.push(`<p>${plain.join('<br>')}</p>`);
    }
  }
  return out.join('\n');
}

function sections(markdown, budget = { cells: 0, issues: [] }) {
  const result = [];
  for (const block of markdown.trim().split(/\n(?=## )/)) {
    const match = /^## (.+?) \{#([a-z][a-z0-9-]{1,79})\}\n([\s\S]*)$/.exec(block);
    if (!match) reject('Each clause must start with ## Title {#stable-anchor}, followed by its text.');
    const [, title, id, body] = match;
    if (result.some(section => section.id === id)) reject(`Duplicate clause anchor: ${id}`);
    const html = body.trim() ? body.trim().split(/\n\s*\n/).map(p => renderParagraphBlock(p, budget)).join('\n') : '';
    result.push({ id, number: result.length + 1, title, text: body.trim(), html });
  }
  if (result.length > 80) reject('Use at most 80 clauses per document.');
  return result;
}

function metadataPlaceholderText(metadata) {
  return [
    metadata.owner_role || '',
    ...(metadata.fields || []).map(f => f.label || ''),
    ...(metadata.citations || []).map(c => c.label || ''),
  ].join('\n');
}

function policyContext(values) {
  if (!values) return {};
  return { policy: {
    ...values,
    pto_accrual: values.pto_accrual.map(row => `${row.after_years} years of service: ${row.hours_per_year} hours per year`).join('; '),
    paid_holidays: values.paid_holidays.join(', ') || 'None',
    unpaid_holidays: values.unpaid_holidays.join(', ') || 'None',
  } };
}

function renderSource(source, policyValues) {
  const context = policyContext(policyValues);
  const rendered = renderDocumentText(source.body, context);
  const title = renderDocumentText(source.title, context);
  const used = [...new Set([...rendered.usedVariables, ...title.usedVariables])].sort();
  const budget = { cells: 0, issues: [] };
  const clauses = sections(rendered.rendered, budget);
  const unknown = used.filter(key => !/^policy\.(pay_frequency|pay_schedule|pto_accrual|paid_holidays|unpaid_holidays|equipment_deduction_terms)$/.test(key));
  if (unknown.length) reject(`Unsupported policy binding: ${unknown.join(', ')}`);
  for (const citation of source.metadata.citations) {
    if (!clauses.some(clause => clause.id === citation.anchor)) reject(`Citation has no matching clause: ${citation.anchor}`);
  }
  const metaText = metadataPlaceholderText(source.metadata);
  return {
    title: title.rendered, body: rendered.rendered, sections: clauses,
    metadata: source.metadata, used_variables: used,
    table_issues: [...new Set(budget.issues)],
    unresolved: [...new Set([...rendered.unresolvedVariables, ...title.unresolvedVariables,
      ...findUnresolvedMarkers(`${title.rendered}\n${rendered.rendered}\n${metaText}`),
      ...findTemplateBindings(`${title.rendered}\n${rendered.rendered}\n${metaText}`)])],
  };
}

function checkRelease(source, rendered, effectiveAt) {
  if (!source.metadata.owner_role || !source.metadata.review_on) reject('Choose a document owner role and next-review date before issuing.');
  if (rendered.unresolved.length) reject(`Resolve before issuing: ${rendered.unresolved.join('; ')}`);
  if (rendered.table_issues?.length) reject(rendered.table_issues[0]);
  const start = new Date(effectiveAt).getTime();
  const review = parseETDateTime(`${source.metadata.review_on}T23:59:59`).getTime();
  if (review <= start || review - start > 366 * 86400000) reject('Next review must be after the effective date and within one year.');
  for (const citation of source.metadata.citations) {
    const verified = parseETDateTime(`${citation.verified_on}T00:00:00`).getTime();
    const due = parseETDateTime(`${citation.review_on}T23:59:59`).getTime();
    // Compare civil date distances independently of the Eastern DST offset.
    const reviewDays = (Date.parse(citation.review_on) - Date.parse(citation.verified_on)) / 86400000;
    if (verified > Date.now() || due <= start || due <= verified || reviewDays > 90 || review > due) {
      reject('Verify each citation and schedule the document review within its 90-day citation review cycle.');
    }
  }
}

module.exports = {
  sourceSchema, policySchema, validate, reject, hash, escapeHtml, sections, renderSource, checkRelease,
  parseSignedName, isRequiredSignatureField, hasSignatureField, parseListLine,
};
