/**
 * Intelligence Bar — change the amounts on one existing unpaid invoice
 * server/services/intelligence-bar/invoice-amounts-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to money actions; reverses the earlier "never change an amount on an existing
 * invoice" rule for the owner login only). change_invoice_amounts runs the Invoices page's own save (PUT
 * /admin/invoices/:id, admin-invoices.js editInvoiceFromBar): set a charge line's amount, add a charge, remove a line.
 *
 * Always a confirm card, owner login only (FULL_ACCESS_TWO_STEP_TOOL_NAMES), never owner-direct, platform path only,
 * dark behind GATE_IB_INVOICE_AMOUNTS.
 *
 *   unconfirmed -> a PREVIEW from InvoiceService.update itself, stopped before it writes, so every refusal, discount, tax
 *                  and total on the card is the page's own.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then saves with the invoice version
 *                  and the exact resulting lines and totals the card showed (services/invoice-bar-expected.js).
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { editResultOf } = require('../invoice-bar-expected');
const { editRefusal, editEffects, setupFeeAlertTied, actorOf, handlerFailure } = require('./invoice-edit-tools');

const MAX_CHANGES = 10;
const DESCRIPTION_LIMIT = 200;
const lineNumber = { type: 'integer', minimum: 1, description: 'The line’s number on the invoice, counting from 1' };
const lineAmount = { type: 'number', description: 'The whole line’s amount in dollars, more than 0' };

const INVOICE_AMOUNTS_TOOLS = [
  {
    name: 'change_invoice_amounts',
    description: `Change the amounts on ONE existing unpaid invoice: the Invoices page "Edit", for its lines. The first call returns a PREVIEW and changes nothing; the owner approves on the confirmation card. Owner login only.
Give invoice_id; when the owner names an invoice by number or customer, look it up first. Call it with invoice_id alone to get the numbered lines, then pass any of change_lines, add_lines and remove_lines. Never guess which line or what amount: ask when it is not clear.
Discounts and tax are worked out again by the invoice's own rules and shown on the card. Removing a charge removes the discounts attached to it.
Refused: an invoice that is paid, partly paid, prepaid, processing or void, or has credit or a deposit on it, a payment started, a dispute, a payment plan or an annual plan. The new total must be more than $0.
Effects: the invoice's lines and total change. Nothing is sent, and no card is charged.
Use for: "change that invoice to $120", "take the trip charge off", "add $35 for the extra bait station to her invoice".`,
    input_schema: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', format: 'uuid', description: 'The invoice to change' },
        change_lines: { type: 'array', maxItems: MAX_CHANGES, description: 'Charge lines to give a new amount', items: { type: 'object', properties: { line: lineNumber, amount: lineAmount }, required: ['line', 'amount'] } },
        add_lines: { type: 'array', maxItems: MAX_CHANGES, description: 'New charges to add', items: { type: 'object', properties: { description: { type: 'string', description: 'What the customer reads on the invoice' }, amount: lineAmount }, required: ['description', 'amount'] } },
        remove_lines: { type: 'array', maxItems: MAX_CHANGES, description: 'Numbers of the lines to remove', items: lineNumber },
      },
      required: ['invoice_id'],
    },
    _sideEffects: true,
  },
];

const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const toCents = (value) => Math.round((Number(value) || 0) * 100);
const dollars = (cents) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`;
const centsOf = (line) => toCents(line.amount ?? (Number(line.quantity) || 1) * (Number(line.unit_price) || 0));
const nameOf = (line) => String(line.description || 'Line').replace(/\s+/g, ' ').trim();

// A dollar amount above zero with no part-cents, in cents, or null.
function amountCents(value) {
  const cents = Math.round(Number(value) * 100);
  return typeof value === 'number' && cents > 0 && Math.abs(value * 100 - cents) < 1e-6 ? cents : null;
}

function storedLines(invoice) {
  const lines = typeof invoice.line_items === 'string' ? JSON.parse(invoice.line_items) : invoice.line_items;
  return Array.isArray(lines) ? lines : [];
}

// change_lines: the new amount as a unit price for the line's own quantity.
function repriced(line, change) {
  const cents = amountCents(change.amount);
  if (!cents) return refusal('Each amount must be in dollars and cents, more than $0. To take a charge off, remove the line.', 'invalid_amount');
  if (centsOf(line) < 0) return refusal(`Line ${change.line} is a discount. The bar can remove it, but not change it.`, 'discount_line');
  const quantity = Number(line.quantity) || 1;
  if (!Number.isInteger(cents / quantity)) {
    return refusal(`Line ${change.line} has a quantity of ${quantity}, and ${dollars(cents)} does not divide evenly by it.`, 'uneven_amount');
  }
  return { line: { ...line, quantity, unit_price: cents / quantity / 100, amount: cents / 100 } };
}

function addedLine(invoice, add, index) {
  const description = nameOf({ description: add?.description || ' ' });
  const cents = amountCents(add?.amount);
  if (!description || description.length > DESCRIPTION_LIMIT) return refusal(`Each added charge needs a description of up to ${DESCRIPTION_LIMIT} characters.`, 'invalid_description');
  if (!cents) return refusal('Each amount must be in dollars and cents, more than $0.', 'invalid_amount');
  // Derived, not random: the card and the confirmed run must build the same line.
  const seed = `${invoice.id}:${new Date(invoice.updated_at).getTime()}:${index}`;
  return { line: {
    client_id: `li_bar_${digest(seed).slice(0, 12)}`,
    description, quantity: 1, unit_price: cents / 100, amount: cents / 100,
  } };
}

const listOf = (value) => (Array.isArray(value) ? value : []);

// Which stored lines are named, each once and all real, or a refusal.
function namedLines(input, count) {
  const changes = new Map(listOf(input.change_lines).map((c) => [c?.line, c]));
  const removed = new Set(listOf(input.remove_lines));
  const named = [...listOf(input.change_lines).map((c) => c?.line), ...listOf(input.remove_lines)];
  if (named.some((n) => !Number.isInteger(n) || n < 1 || n > count)) return refusal(`This invoice has ${count} lines; use their numbers.`, 'invalid_line');
  if (new Set(named).size !== named.length) return refusal('A line is named more than once.', 'invalid_line');
  if (named.length + listOf(input.add_lines).length > MAX_CHANGES) return refusal(`Change up to ${MAX_CHANGES} lines at a time.`, 'too_many_changes');
  return { changes, removed };
}

// The lines to save, each with the stored line it came from (null = added), as the page's form would build them.
function buildLines(invoice, stored, input) {
  const named = namedLines(input, stored.length);
  if (named.error) return named;
  const gone = new Set([...named.removed].map((n) => stored[n - 1].client_id).filter(Boolean).map(String));
  const rows = [];
  for (const [i, line] of stored.entries()) {
    // As the page: removing a charge removes the discounts attached to it.
    if (named.removed.has(i + 1) || (line.discount_for && gone.has(String(line.discount_for)))) continue;
    const change = named.changes.get(i + 1);
    const next = change ? repriced(line, change) : { line };
    if (next.error) return next;
    rows.push({ line: next.line, from: i });
  }
  for (const [i, add] of listOf(input.add_lines).entries()) {
    const next = addedLine(invoice, add, i);
    if (next.error) return next;
    rows.push({ line: next.line, from: null });
  }
  return { rows };
}

// Before -> after for every line the save changes. `saved` is what the page's own save would store, in the same order.
function lineChanges(stored, rows, saved) {
  const kept = new Set(rows.map((row) => row.from));
  const removed = stored.filter((_line, i) => !kept.has(i)).map((line) => ({ text: `Remove ${nameOf(line)}: ${dollars(centsOf(line))}` }));
  const changed = rows.flatMap((row, i) => {
    const after = centsOf(saved[i]);
    if (row.from === null) return [{ text: `Add ${nameOf(row.line)}: ${dollars(after)}` }];
    const before = centsOf(stored[row.from]);
    return before === after ? [] : [{ text: `${nameOf(row.line)}: ${dollars(before)} to ${dollars(after)}` }];
  });
  return [...changed, ...removed].map((change) => change.text);
}

// The save rebuilds every line from its unit price; a charge that would not keep the amount asked for (or its own) is not offered.
const chargesHold = (rows, saved) => saved.length === rows.length
  && rows.every((row, i) => centsOf(row.line) < 0 || centsOf(row.line) === centsOf(saved[i]));

// What the page's save would produce, or its refusal.
async function previewSave(invoice, rows) {
  const body = { line_items: rows.map((row) => row.line) };
  const { status, json } = await require('../../routes/admin-invoices').previewInvoiceEditFromBar({ invoiceId: invoice.id, body });
  if (status !== 200) return refusal(json?.error || 'The Invoices page refused it.', 'refused_by_page');
  const saved = storedLines(json);
  if (!chargesHold(rows, saved)) return refusal('A line on this invoice needs the Invoices page: its price and amount do not agree.', 'needs_invoices_page');
  if (toCents(json.total) <= 0) return refusal('The new total would be $0. Void the invoice instead.', 'zero_total');
  return { body, json, saved };
}

async function buildPlan(input) {
  if (!UUID_RE.test(String(input.invoice_id))) return refusal('A valid invoice_id is required', 'invalid_target');
  const invoice = await db('invoices').where({ id: input.invoice_id }).first();
  if (!invoice) return refusal('Invoice not found', 'invoice_not_found');
  const refused = await editRefusal(invoice);
  if (refused) return refused;
  const stored = storedLines(invoice);
  if (![input.change_lines, input.add_lines, input.remove_lines].some((list) => listOf(list).length)) {
    return refusal('Say which line to change, add or remove, and the amount.', 'nothing_to_change', {
      invoice_number: invoice.invoice_number, total: dollars(toCents(invoice.total)),
      lines: stored.map((line, i) => ({ line: i + 1, description: nameOf(line), amount: dollars(centsOf(line)) })),
    });
  }
  const built = buildLines(invoice, stored, input);
  if (built.error) return built;
  const next = await previewSave(invoice, built.rows);
  if (next.error) return next;
  const changes = lineChanges(stored, built.rows, next.saved);
  if (!changes.length) return refusal('The invoice already has those amounts. Nothing was changed.', 'no_change');
  return planOf(invoice, { ...next, changes, setupFeeTied: await setupFeeAlertTied(invoice) });
}

async function planOf(invoice, { body, json, changes, setupFeeTied }) {
  const customer = await db('customers').where({ id: invoice.customer_id }).first('first_name', 'last_name', 'company_name');
  const expected = {
    status: invoice.status, updatedAt: new Date(invoice.updated_at).getTime(), total: Number(invoice.total), creditApplied: 0,
    paymentIntentId: null, customerId: invoice.customer_id, payer: [invoice.payer_id, invoice.payer_statement_id], result: editResultOf(json),
  };
  const taxes = [toCents(invoice.tax_amount), toCents(json.tax_amount)];
  return {
    preview: true,
    tool: 'change_invoice_amounts',
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number,
    customer_id: invoice.customer_id,
    customer_name: [customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || customer?.company_name || null,
    status: invoice.status,
    total_before: dollars(toCents(invoice.total)),
    total_after: dollars(toCents(json.total)),
    tax: taxes.some(Boolean) ? taxes.map(dollars) : null,
    changes,
    payer_billed: Boolean(invoice.payer_id || invoice.payer_statement_id),
    effects: editEffects({ status: String(invoice.status).toLowerCase(), dueChanged: false, setupFeeTied }),
    _body: body,
    _expected: expected,
    _version: {
      invoice_id: invoice.id, status: invoice.status, updated_at: expected.updatedAt, customer_id: invoice.customer_id,
      setup_fee_tied: setupFeeTied, saves: digest([body, expected]),
    },
    note: 'PREVIEW ONLY: nothing was changed. Confirm saves exactly these lines and this total.',
  };
}

async function commitChange(input, actionContext) {
  const pinned = input._verified_invoice_amounts_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`The invoice was not changed: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The invoice changed after the card was shown, so nothing was saved. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  const actor = await actorOf(actionContext);
  const base = { invoice_id: plan.invoice_id, invoice_number: plan.invoice_number };
  let result;
  try {
    result = await require('../../routes/admin-invoices').editInvoiceFromBar({ invoiceId: plan.invoice_id, body: plan._body, actor, expected: plan._expected });
  } catch (err) {
    logger.error(`[intelligence-bar:invoice-amounts] save on invoice ${plan.invoice_id} threw (${err.code || err.name || 'error'})`);
    return { ...base, outcome_unknown: true, code: 'execution_interrupted', error: 'The change may or may not have been saved. Check this invoice before trying again.' };
  }
  if (result.status !== 200) return handlerFailure(plan, result, 'The invoice was not changed');
  logger.info(`[intelligence-bar:invoice-amounts] changed the amounts on invoice ${plan.invoice_id}`);
  return { ...base, success: true, total: dollars(toCents(result.json.total)), sent_to_customer: false,
    note: `Invoice ${plan.invoice_number} is now ${dollars(toCents(result.json.total))}. Nothing was sent.` };
}

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const billing = [
    `Invoice ${preview.invoice_number} for ${preview.customer_name || 'this customer'}: the total goes from ${preview.total_before} to ${preview.total_after}`,
    ...preview.changes,
    preview.tax && `Tax: ${preview.tax[0]} to ${preview.tax[1]}`,
    preview.payer_billed && 'This invoice is billed to a payer. If it is on an open statement, that statement’s total changes too.',
  ];
  return [...billing.filter(Boolean).map((text) => ({ kind: 'billing', text })), ...preview.effects];
}

async function executeInvoiceAmountsTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'change_invoice_amounts') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Changing invoice amounts from the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibInvoiceAmountsLive()) return refusal('Changing invoice amounts from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commitChange(input, actionContext) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:invoice-amounts] ${toolName} failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'change_failed', error: 'This could not be checked, so nothing was saved.' }
      : { error: 'Could not prepare this' };
  }
}

module.exports = { INVOICE_AMOUNTS_TOOLS, executeInvoiceAmountsTool, cardLines };
