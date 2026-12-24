/**
 * Intelligence Bar — make a new document for a customer and send it
 * server/services/intelligence-bar/new-contract-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to office work, office logins). new_contract is the Contracts page's Send panel: its
 * create handler (POST /admin/document-templates/:key/contracts, in process, as a draft) and then its delivery.
 *
 * Always a confirm card, admin only, never owner-direct, platform path only, dark behind GATE_IB_NEW_CONTRACT. The customer
 * may sign what this makes, so nothing is guessed: the template's own renderer says which blanks are empty, each must be
 * given, and the card shows every value and the whole document.
 *
 *   unconfirmed -> a PREVIEW: nothing is made or sent. `_version` pins the document's text, the blanks and the recipient.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, makes the draft, checks its text is the
 *                  approved one, and sends it.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { nameOf, pretty, answerOf } = require('./send-contract-tools');

const OPEN = ['draft', 'sent', 'viewed'];
const HOW = { email: 'Email', sms: 'Text' };
const MONEY_BLANK = /price|per_application|fee|amount|total/;

const NEW_CONTRACT_TOOLS = [
  {
    name: 'new_contract',
    description: `Make ONE new document for a customer from a template (service agreement, termite bond, prep form, notice, treatment outline) and send it to them by email or text: the Send panel on the Contracts page. The first call makes and sends nothing; the operator approves on the confirmation card.
Find the customer first. Call without document to get the ones it can make, then with the document's key. It answers with the blanks that document needs. Ask the operator for each one they have not said.
NEVER fill in a price, date, term or name the operator did not say, and never work one out. Some agreements have no blank for a price: if the operator gave one, tell them the document will not show it.
channel: only when the operator said email or text. Left out, it goes by email, or by text when there is no email.
To send a document that already exists, or remind them about one, use send_contract.
Use for: "send Dana a pest agreement starting January 5", "make Mr. Smith a termite bond".`,
    input_schema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string', format: 'uuid' },
        document: { type: 'string', maxLength: 120, description: 'The key of the document, from the list this returns' },
        blanks: {
          type: 'array',
          maxItems: 20,
          description: 'Only what the operator said, one entry for each blank the tool asked for',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', maxLength: 80, description: 'The blank, exactly as the tool named it' },
              value: { type: 'string', maxLength: 160, description: 'Dates as YYYY-MM-DD, prices as a number' },
            },
            required: ['name', 'value'],
          },
        },
        channel: { type: 'string', enum: ['email', 'sms'] },
      },
      required: ['customer_id'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const templates = () => require('../../routes/admin-document-templates');
const labelOf = (key) => { const words = key.split(/[._]/).join(' '); return words[0].toUpperCase() + words.slice(1); };

// Made from a certificate, an estimate or a builder's file, or sent under marketing consent: never from said details.
function madeElsewhere(template) {
  const warranty = require('../new-construction-warranty');
  const { PROGRAM_TEMPLATE_KEYS } = require('../termite-program-agreement');
  const keys = [warranty.NEW_CONSTRUCTION_WARRANTY_KEY, warranty.BUILDER_MASTER_AGREEMENT_KEY, warranty.BUILDER_LOT_ORDER_KEY, ...PROGRAM_TEMPLATE_KEYS];
  return template.category === 'marketing' || keys.includes(template.template_key);
}

const offered = () => db('document_templates').where({ status: 'active' }).whereNot('audience', 'staff').whereNotNull('active_version_id');

async function chooseDocument() {
  const rows = await offered().orderBy('name').select('template_key', 'name', 'category');
  return refusal('Which document? Call again with the key of the one the operator means, or ask if it is not clear.', 'choose_document', {
    documents: rows.filter((row) => !madeElsewhere(row)).map((row) => ({ document: row.template_key, name: row.name })),
  });
}

function readDate(text) {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T12:00:00Z`) : null;
  return at && !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text ? text : null;
}

function readMoney(text) {
  const plain = /^\$?\d{1,3}(,?\d{3})*(\.\d{1,2})?$/.test(text) ? Number(text.replace(/[$,]/g, '')) : 0;
  if (!(plain > 0)) return null;
  return `$${plain.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(plain) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

const kindOf = (key) => {
  if (/(^|[._])date$/.test(key)) return 'date';
  return MONEY_BLANK.test(key.split('.').at(-1)) ? 'price' : 'text';
};

function readBlank(key, value) {
  const text = String(value ?? '').trim();
  const kind = kindOf(key);
  if (kind === 'date') return readDate(text);
  if (kind === 'price') return readMoney(text);
  return text && !/[\r\n{}]/.test(text) ? text : null;
}

const nested = (given) => {
  const values = {};
  for (const [key, value] of given) {
    const parts = key.split('.');
    const last = parts.pop();
    let node = values;
    for (const part of parts) { node[part] ??= {}; node = node[part]; }
    node[last] = value;
  }
  return values;
};

// What the operator has to give: whatever the renderer finds empty, and the service name, which it would otherwise make up.
function blanksOf(rendered) {
  const named = rendered.usedVariables.includes('service.name') ? ['service.name'] : [];
  return [...new Set([...named, ...rendered.unresolvedVariables])];
}

function readBlanks(asked, blanks) {
  const said = new Map((blanks || []).map((blank) => [blank.name, blank.value]));
  const extra = [...said.keys()].filter((key) => !asked.includes(key));
  if (extra.length) return refusal(`This document has no blank for ${extra.map(labelOf).join(', ')}, so it would not show. Tell the operator, and leave it out.`, 'no_such_blank', { blanks: asked });
  const filled = asked.map((key) => [key, said.has(key) ? readBlank(key, said.get(key)) : null]);
  const missing = filled.filter(([, value]) => value === null).map(([key]) => ({ name: key, label: labelOf(key), kind: kindOf(key), ...(said.has(key) ? { problem: 'not a valid value' } : {}) }));
  if (missing.length) return refusal(`Ask the operator for: ${missing.map((row) => row.label).join(', ')}. Do not fill any in yourself.`, 'missing_details', { missing });
  return { filled };
}

// What Waves fills in by itself that the operator should see: the property, and the standard payment terms.
function ownValues({ rendered, context }) {
  const rows = [['customer.address', 'Address', context.customer?.address], ['agreement.payment_terms', 'Payment terms (standard)', context.agreement?.payment_terms]];
  return rows.filter(([key]) => rendered.usedVariables.includes(key)).map(([, label, value]) => ({ label, value }));
}

async function findCustomer(input) {
  if (!UUID_RE.test(String(input.customer_id || ''))) return refusal('Find the customer first, then pass customer_id.', 'invalid_input');
  if (input.channel && !HOW[input.channel]) return refusal('channel must be email or sms.', 'invalid_input');
  const customer = await db('customers').where({ id: input.customer_id }).whereNull('deleted_at').first();
  if (!customer) return refusal('That customer was not found.', 'not_found');
  if (customer.active === false) return refusal(`${nameOf(customer)} is inactive. Activate their profile before sending a new document.`, 'customer_inactive');
  return customer;
}

// The staff member who signs for Waves, as the login does on the page.
async function staffRequest(technicianId) {
  const technician = technicianId ? await db('technicians').where({ id: technicianId }).first('id', 'name') : null;
  return { technicianId: technicianId || null, technician: technician || null, ip: null, get: () => 'intelligence-bar' };
}

async function fillIn({ input, customer, req }) {
  const template = await offered().where({ template_key: input.document }).first('template_key', 'name', 'category');
  if (template && madeElsewhere(template)) return refusal(`${template.name} is not made from the bar. It is made from its own page.`, 'made_elsewhere');
  const render = (values) => templates().renderContractForBar({ templateKey: input.document, customer, values, req });
  const empty = template && await render({});
  if (!empty) return refusal('That document was not found, or it is not active. Call again without document for the list.', 'not_found');
  if (empty.rendered.usedVariables.includes('customer.address') && !customer.address_line1) return refusal(`${nameOf(customer)} has no address on file, and this document prints it.`, 'no_address');
  const asked = blanksOf(empty.rendered);
  const ours = asked.filter((key) => /^(customer|business|issuer|estimate)\./.test(key));
  if (ours.length) return refusal(`${labelOf(ours[0])} is missing from Waves’ records, so this document can’t be made from here.`, 'record_incomplete');
  const read = readBlanks(asked, input.blanks);
  if (read.error) return read;
  const values = nested(read.filled);
  const made = await render(values);
  if (made.rendered.unresolvedVariables.length) return refusal('This document still has empty blanks, so it was not prepared.', 'missing_details');
  return { ...made, values, filled: read.filled };
}

// The request row the create handler will write, as far as the delivery's checks and wording read it.
const rowFor = (customer, made) => ({
  customer_id: customer.id, contract_type: 'document_template', recipient_type: 'customer', status: 'draft', title: made.title,
  recipient_name: nameOf(customer), recipient_email: customer.email || null, recipient_phone: customer.phone || null,
  requires_signature_snapshot: made.template.requires_signature !== false, document_render_summary: {},
  document_template_category: made.template.category, document_template_document_type: made.template.document_type,
  customer_first_name: customer.first_name, customer_last_name: customer.last_name, customer_company_name: customer.company_name,
  customer_email: customer.email, customer_phone: customer.phone,
});

const textId = (title, body) => crypto.createHash('sha256').update(`${title}\n${body}`).digest('hex');

async function buildPlan(input, req) {
  const customer = await findCustomer(input);
  if (customer.error) return customer;
  if (!input.document) return chooseDocument();
  const made = await fillIn({ input, customer, req });
  if (made.error) return made;
  const { rendered, template, activeVersion } = made;
  const title = rendered.title || activeVersion.title || template.name;
  const channel = input.channel || (customer.email ? 'email' : 'sms');
  const [found, open] = await Promise.all([
    require('../document-contract-delivery').previewNewDocumentDelivery(rowFor(customer, { ...made, title }), { channel }),
    db('customer_contracts').where({ customer_id: customer.id, document_template_key: template.template_key }).whereIn('status', OPEN).orderBy('created_at').select('id', 'created_at'),
  ]);
  return {
    preview: true,
    tool: 'new_contract',
    name: nameOf(customer),
    title,
    needs_signature: template.requires_signature !== false,
    filled_in: [...ownValues(made), ...made.filled.map(([key, value]) => ({ label: labelOf(key), value }))],
    channel,
    recipient: found.recipient,
    message: found.text,
    document_text: rendered.body,
    already_open: open.length,
    values: made.values,
    _version: {
      customer: customer.id, name: nameOf(customer), document: template.template_key, text: textId(title, rendered.body), filled: made.filled,
      channel, recipient: found.recipient, message: found.text, open: open.map((row) => row.id),
    },
    note: 'PREVIEW ONLY: nothing was made or sent.',
  };
}

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const to = preview.channel === 'sms' ? pretty(preview.recipient) : preview.recipient;
  const { already_open: open } = preview;
  const lines = [
    { kind: 'comms', text: `Makes a new "${preview.title}" for ${preview.name} and sends it` },
    ...preview.filled_in.map((row) => ({ kind: 'operational', text: `Filled in: ${row.label}: ${row.value}` })),
    { kind: 'comms', text: `${HOW[preview.channel]} to ${to}: ${String(preview.message).replace(/\s+/g, ' ').trim()}` },
    { kind: 'operational', text: preview.needs_signature ? 'They are asked to sign it' : 'They can read it. It asks for no signature' },
    open > 0 && { kind: 'operational', text: `They already have ${open === 1 ? 'one of these' : `${open} of these`} open. This makes another` },
    { kind: 'operational', text: `The whole document:\n${preview.document_text}`, more: true },
  ];
  return lines.filter(Boolean);
}

const UNKNOWN = { outcome_unknown: true, code: 'execution_interrupted', error: 'The document may or may not have been made and sent. Check their documents on the Contracts page before trying again.' };
const LEFT_UNSENT = 'It is saved in their open documents, unsent.';

async function makeAndSend(plan, req) {
  const { document: templateKey, customer: customerId } = plan._version;
  const { status, json } = await templates().createDraftContractFromBar({ templateKey, customerId, values: plan.values, req });
  if (status !== 201 || !json?.contract?.id) return { failed: true, code: 'not_made', error: `Nothing was made or sent: ${json?.error || 'the document was refused'}` };
  const contractId = json.contract.id;
  // The handler renders again from the live record: send only the text on the card.
  if (textId(json.contract.title, json.rendered?.body) !== plan._version.text) {
    return { failed: true, code: 'text_changed', contract_id: contractId, error: `The document came out different from the card, so it was not sent. ${LEFT_UNSENT} Read it on the Contracts page.` };
  }
  const { recipientKey } = require('../estimate-accept-effects');
  const result = await require('../document-contract-delivery').deliverDocumentRequestChannels(contractId, req, {
    channels: [plan.channel], action: 'send', expectedRecipientKeys: { [plan.channel]: recipientKey(plan.recipient) },
  });
  const answer = answerOf(plan, result);
  return { ...answer, contract_id: contractId, ...(answer.failed ? { error: `${answer.error} ${LEFT_UNSENT}` } : {}) };
}

async function checkAndSend(input, req) {
  const pinned = input._verified_new_contract_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input, req);
  if (plan.error) return refusal(`Nothing was made or sent: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('Something changed after the card was shown, so nothing was made or sent. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  try {
    return await makeAndSend(plan, req);
  } catch (err) {
    logger.error(`[intelligence-bar:new-contract] failed after approval (${err.code || err.name || 'error'})`);
    return UNKNOWN;
  }
}

// A second card for the same customer and document waits for nobody: it is refused, so they never get two.
async function commit(input, req) {
  let answer = null;
  try {
    await db.transaction(async (trx) => {
      const { rows } = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS free', ['ib.new_contract', `${String(input.customer_id).toLowerCase()}:${input.document}`]);
      answer = rows[0].free
        ? await checkAndSend(input, req)
        : refusal('That document is being made from another card right now, so this one did nothing.', 'preview_changed', { preview_changed: true });
    });
  } catch (err) {
    // Losing the lock's own connection afterwards does not change what happened.
    if (!answer) throw err;
  }
  return answer;
}

async function executeNewContractTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'new_contract') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.isAdmin === false || (input.confirmed === true && actionContext.isAdmin !== true)) return refusal('Making documents from the bar needs an office login.', 'permission_denied');
  if (!require('../../config/feature-gates').ibNewContractLive()) return refusal('Making documents from the bar is switched off.', 'gate_off');
  try {
    const req = await staffRequest(actionContext.technicianId);
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input, req) : await buildPlan(input, req);
  } catch (err) {
    // The page's own refusals (an opted-out email, a missing phone) carry a status.
    if (err.status) return refusal(err.message, String(err.code || 'cannot_send').toLowerCase());
    logger.error(`[intelligence-bar:new-contract] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_made', error: 'The document could not be checked, so nothing was made or sent.' }
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { NEW_CONTRACT_TOOLS, executeNewContractTool, cardLines };
