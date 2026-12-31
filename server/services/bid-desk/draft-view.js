'use strict';

/**
 * Bid drafting: what the page shows for one draft, worked out from the read (`result`), what the operator typed (`answers`)
 * and the Bid kit as it is now. Pure. A kit item answers only while it is signed off and valid through the due date
 * (packet-readiness.js decides that); everything else is missing, never a guess.
 */
const catalog = require('../../../shared/bid-kit-catalog.cjs');
const { evaluateSingleKitKey } = require('./packet-readiness');
const { wordsFor } = require('./apartment-wording');

const DONE = 'Done';
const HAND_RULES = { tax_id: 'Write it on the form by hand' };
const GAP_WORDS = {
  missing: 'Not in the kit', expired: 'Expired', needs_expiry: 'No expiry date', needs_permission: 'No permission date', unattested: 'Not signed off', expires_before_due: 'Expires before the due date',
};
// What a person does about each kind the kit does not answer: type it, or do it on paper and say so.
const STEP = { price: 'price', narrative: 'write', fact: 'write', other: 'write', document: 'done', signature: 'done' };
const dollars = (amount) => `$${Number(amount).toLocaleString('en-US')}`;

const place = ({ document, page }) => ({ document: document ?? null, page: page ?? null });
const gap = (req, fact, step, over = {}) => ({ id: req.id, name: req.label, fact, step, alert: false, ...place(req), ...over });
// A price carries its terms: two sites can both ask for a price "per visit".
const answerName = (req) => (req.kind === 'price' && req.detail ? `${req.label}, ${req.detail}` : req.label);
const filled = (req, value, source) => ({ id: req.id, name: answerName(req), value, source, long: req.kind === 'narrative', ...place(req) });

// How our certificate falls short of one limit, in the words the row shows; null when it is met.
function shortfall({ key, dollars: asked }, ours) {
  if (key === 'workersComp') return ours === 'statutory' ? null : `They ask for workers’ comp. Ours says ${ours || 'nothing'}.`;
  return Number(ours) >= asked ? null : `They ask for ${dollars(asked)}. Ours says ${Number(ours) ? dollars(ours) : 'nothing'}.`;
}

// The first limit our certificate does not reach, with that limit's page; null when every one is met.
function shortLimit(req, row) {
  const short = (req.limits || []).map((limit) => ({ fact: shortfall(limit, row.limits?.[limit.key]), ...place(limit) }));
  return short.find((limit) => limit.fact) || null;
}

function kitEntry(req, kit) {
  const row = kit.rows.find((item) => item.item_key === req.kit_key);
  const item = kit.itemId(row, req.kit_key);
  const state = evaluateSingleKitKey(req.kit_key, kit.rows, kit.today, kit.dueDay);
  if (!state.ok) return { gap: gap(req, GAP_WORDS[state.status] || 'Not ready', 'kit', { kit_item: item }) };
  if (req.kind === 'fact') return { answer: filled(req, row.value, 'kit') };
  const short = shortLimit(req, row);
  if (short) return { gap: gap(req, short.fact, 'kit', { ...short, kit_item: item, alert: true }) };
  if (state.per_bid) return { gap: gap(req, state.notarized ? 'Sign and notarize a new one for this bid' : 'Get a new one for this bid', 'done') };
  return { answer: filled(req, 'In the kit', 'paper') };
}

function referenceEntry(req, kit) {
  const rows = kit.rows.filter((row) => row.kind === 'reference');
  const usable = (day) => (row) => ['ready', 'expiring'].includes(catalog.itemStatus(row, { today: day }));
  const ready = rows.filter(usable(kit.today)).filter(usable(kit.dueDay || kit.today)).length;
  if (ready >= req.count) return { answer: filled(req, `${ready} in the kit`, 'paper') };
  const next = rows.find((row) => !usable(kit.today)(row));
  return { gap: gap(req, `${ready} of ${req.count} ready`, 'kit', { kit_item: kit.itemId(next, 'reference') }) };
}

// What they require comes first, then our approved words. When what they require could not be drafted, the line is missing and
// `start` puts our words in the box to finish.
function writtenEntry(req) {
  const words = wordsFor(req.topics);
  if (req.unfinished) return { gap: gap(req, req.detail, STEP[req.kind], { start: words }) };
  const value = [req.draft, words].filter(Boolean).join('\n\n');
  return value ? { answer: filled(req, value, 'draft') } : { gap: gap(req, req.detail, STEP[req.kind]) };
}

function entryFor(req, kit, answers) {
  const typed = answers[req.id];
  if (req.kind === 'reference') return referenceEntry(req, kit);
  if (req.kind === 'document' && req.kit_key) {
    // Done answers only "make a new one for this bid": a paper that later expires or falls short is missing again.
    const entry = kitEntry(req, kit);
    return typed && entry.gap?.step === 'done' ? { answer: filled(req, DONE, 'done') } : entry;
  }
  if (typed) return { answer: filled(req, typed.value, STEP[req.kind] === 'done' ? 'done' : 'typed') };
  if (req.kit_key) return kitEntry(req, kit);
  return writtenEntry(req);
}

const isAnswerable = (req) => !HAND_RULES[req.kind];

/** @returns {{ missing: object[], answers: object[], rules: object[] }} */
function buildDraftView({ result, answers = {}, kitRows, today, dueDay = null }) {
  const kit = { rows: kitRows.filter((row) => !row.archived_at), today, dueDay, itemId: (row, key) => row?.id || key };
  const entries = result.requirements.filter(isAnswerable).map((req) => entryFor(req, kit, answers));
  const known = new Set(result.requirements.map((req) => req.id));
  // Something typed on an earlier read that this one words differently is kept, so an addendum never loses typing.
  const kept = Object.entries(answers).filter(([id]) => !known.has(id)).map(([id, { value, label }]) => filled({ id, label }, value, value === DONE ? 'done' : 'typed'));
  const byHand = result.requirements.filter((req) => !isAnswerable(req))
    .map((req) => ({ label: req.label, value: HAND_RULES[req.kind], required: false, ...place(req) }));
  return {
    missing: entries.map((entry) => entry.gap).filter(Boolean),
    answers: [...entries.map((entry) => entry.answer).filter(Boolean), ...kept],
    rules: [...result.rules.map((rule) => ({ label: rule.label, value: rule.value, required: rule.required, ...place(rule) })), ...byHand],
  };
}

/** Whether the operator may type (or tick) an answer to this requirement: the kit's papers and references change in the kit. */
function acceptsAnswer(req, value) {
  if (req.kind === 'document' || req.kind === 'signature') return value === '' || value === DONE;
  return req.kind !== 'reference' && isAnswerable(req);
}

module.exports = { buildDraftView, acceptsAnswer, answerName, DONE };
