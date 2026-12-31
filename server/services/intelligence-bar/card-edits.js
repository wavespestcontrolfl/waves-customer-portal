'use strict';

/**
 * What the owner can change on one of Claude's cards before he decides it (owner "Okay, go." 2026-12-30): a short list for
 * each kind, and nothing for a kind that is not here. An edit never changes a card. It makes a new proposal from the records as
 * they are now (POST /waiting/edit), so what he confirms is what that new card shows. Who or what a card is about is never on
 * the list, and a card that found its record by words alone cannot be edited: the new one could find another record.
 */
const { LEAD_STAGE } = require('./plain-card');

const MAX_LINE = 200;
const MAX_TEXT = 4000;
const line = (key, label, required = false) => ({ key, label, type: 'line', max: MAX_LINE, required });
const words = (key, label, max = MAX_TEXT) => ({ key, label, type: 'text', max, required: true });
// Kept to the letter, spaces too. Nothing at all takes the old words out.
const wording = (key, label) => ({ key, label, type: 'text', max: MAX_TEXT, required: false, exact: true });
const has = (value) => value !== undefined && value !== null && value !== '';

// Handled is set by the portal alone. Lost needs its reason, which is not a field here: it is offered only where the card already has one.
const stages = ({ new_status: now, lost_reason: reason }) => Object.entries(LEAD_STAGE)
  .filter(([value]) => value !== 'handled' && (value !== 'lost' || now === 'lost' || has(reason))).map(([value, label]) => ({ value, label }));
const message = () => [words('message', 'Message', 1600)];

// `target`: what names the record. One of them must be on the card. `record`: the id on the card (plain-card.js), where the name is only a title.
const KINDS = {
  // The reason belongs to Lost alone.
  update_lead_status: { target: ['lead_id'], after: (next) => { if (next.new_status !== 'lost') delete next.lost_reason; }, fields: (input) => [{ key: 'new_status', label: 'Status', type: 'choice', options: stages(input), required: true }] },
  create_customer: { fields: () => [line('first_name', 'First name', true), line('last_name', 'Last name'), line('phone', 'Phone', true), line('address_line1', 'Street'), line('city', 'City'), line('zip', 'ZIP')] },
  adjust_stock: { target: ['product_id'], fields: (input) => [{ key: has(input.set_total) ? 'set_total' : 'quantity', label: 'Amount', type: 'number', required: true }] },
  draft_staff_document: { target: ['document'], record: 'document_id', fields: ({ edits = [] }) => edits.map((edit, n) => wording(`edits.${n}.new_text`, edits.length > 1 ? `Wording ${n + 1}` : 'Wording')) },
  send_sms: { target: ['customer_id', 'phone'], fields: message },
  schedule_sms: { target: ['customer_id'], fields: message },
  reply_via_sms: { target: ['customer_id'], fields: message },
  compose_email: { target: ['customer_id', 'email_address'], fields: () => [line('subject', 'Subject', true), words('body', 'Message', 500)] },
  send_email_reply: { target: ['email_id'], fields: () => [words('body', 'Message')] },
};

const at = (input, key) => key.split('.').reduce((value, part) => value?.[part], input);

const kindOf = (tool) => (Object.hasOwn(KINDS, tool) ? KINDS[tool] : null);
const fieldsOf = (tool, input) => kindOf(tool)?.fields(input).map((field) => ({ ...field, value: at(input, field.key) ?? '' })) || [];

/** The fields of this card he can change, each with its value now. */
function editable(tool, input) {
  const target = kindOf(tool)?.target;
  return input && (!target || target.some((key) => has(input[key]))) ? fieldsOf(tool, input) : [];
}

// Each new value as the tool takes it, or undefined when it does not fit its field.
const TAKES = {
  // A minus sign means something only where the card already had one.
  number: (value, field) => {
    const amount = typeof value === 'string' && value.trim() ? Number(value) : value;
    return Number.isFinite(amount) && (amount >= 0 || Number(field.value) < 0) ? amount : undefined;
  },
  choice: (value, field) => (field.options.some((option) => option.value === value) ? value : undefined),
  line: (value, field) => {
    if (typeof value !== 'string') return undefined;
    const said = field.exact ? value : value.trim();
    return said.length <= field.max && (said || !field.required) ? said : undefined;
  },
};
TAKES.text = TAKES.line;

/** The card's input with his changes in it, or what is wrong with them. The input itself is not touched. */
function withChanges(tool, input, changes, from = editable) {
  const fields = new Map(from(tool, input).map((field) => [field.key, field]));
  const keys = changes && typeof changes === 'object' && !Array.isArray(changes) ? Object.keys(changes) : [];
  if (!keys.length || keys.some((key) => !fields.has(key))) return { error: 'That cannot be changed on this card.', code: 'not_editable' };
  const next = structuredClone(input);
  for (const key of keys) {
    const field = fields.get(key);
    const value = TAKES[field.type](changes[key], field);
    if (value === undefined) return { error: `Check this one: ${field.label}.`, code: 'invalid_value' };
    const parts = key.split('.');
    const last = parts.pop();
    const holder = at(next, parts.join('.')) || next;
    if (value === '' && !field.exact) delete holder[last]; else holder[last] = value;
  }
  KINDS[tool].after?.(next);
  return { input: next };
}

/** What the request asks for after his change: the same change put into the chat's own input, so a repeat of it is known
 * (claude-changes.js). A chat can have named the record by words: the card found it, so here that is no reason to refuse. */
function nowAsks(tool, request, changes, input) {
  return withChanges(tool, request.edited || request.asked || {}, changes, fieldsOf).input || input;
}

/** Whether a card made again is about the record the first one was: a title can have moved to another document. */
function sameRecord(tool, before, after) {
  const id = before?.plain?.[kindOf(tool)?.record];
  return !id || id === after?.plain?.[kindOf(tool).record];
}

module.exports = { editable, withChanges, nowAsks, sameRecord };
