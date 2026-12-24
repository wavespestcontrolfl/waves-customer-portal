/**
 * Intelligence Bar — send, or remind about, paperwork that already exists
 * server/services/intelligence-bar/send-contract-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to office work, office logins; "start with paperwork that already exists").
 * send_contract delivers ONE document already made for ONE customer with the function behind the Email, SMS and Remind
 * buttons (services/document-contract-delivery.js). It never creates a document or changes a word of one.
 *
 * Always a confirm card, admin only, never owner-direct, platform path only, dark behind GATE_IB_SEND_CONTRACT. Narrower
 * than the pages: only to the customer's own email or phone on file, never to a third party.
 *
 *   unconfirmed -> a PREVIEW: nothing is sent or saved. `_version` pins the document, the recipient and the message.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then delivers once.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');

const CLOSED = ['signed', 'cancelled', 'voided'];
const HOW = { email: 'Email', sms: 'Text' };

const SEND_CONTRACT_TOOLS = [
  {
    name: 'send_contract',
    description: `Send ONE document that already exists for a customer (service agreement, termite bond, prep form, notice, treatment outline), or remind them about it. The customer gets a new link by email or text, from the same buttons as the Contracts page. The first call sends nothing; the operator approves on the confirmation card.
Find the customer first. Call with customer_id and no contract_id to get their open documents, then call again with the contract_id of the one the operator means. If more than one could be meant, ask which. Never pick one.
action: send for a first send or to send it again, remind for a nudge about one already sent.
channel: only when the operator said email or text. Left out, it goes by email, or by text when there is no email.
It cannot make a new document (new_contract does, when it is in your tools), change one, or send to anyone but the customer.
Use for: "remind Dana to sign the pest agreement", "send Mr. Smith's termite bond again", "text her the prep form".`,
    input_schema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string', format: 'uuid' },
        contract_id: { type: 'string', format: 'uuid', description: "The document, from this customer's open documents" },
        action: { type: 'string', enum: ['send', 'remind'] },
        channel: { type: 'string', enum: ['email', 'sms'] },
      },
      required: ['customer_id', 'action'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const delivery = () => require('../document-contract-delivery');
const lower = (value) => String(value || '').trim().toLowerCase();
const isId = (value) => UUID_RE.test(String(value || ''));

function readInput(input) {
  if (!isId(input.customer_id)) return refusal('Find the customer first, then pass customer_id.', 'invalid_input');
  if (input.contract_id && !isId(input.contract_id)) return refusal('contract_id must come from the customer’s open documents.', 'invalid_input');
  if (!['send', 'remind'].includes(input.action)) return refusal('action must be send or remind.', 'invalid_input');
  if (input.channel && !HOW[input.channel]) return refusal('channel must be email or sms.', 'invalid_input');
  return null;
}

async function openDocuments(customer) {
  const rows = await db('customer_contracts')
    .where({ customer_id: customer.id, contract_type: 'document_template' })
    .whereNotIn('status', CLOSED)
    .orderBy('created_at', 'desc')
    .limit(20)
    .select('id', 'title', 'status', 'share_token_expires_at');
  if (!rows.length) return refusal(`${nameOf(customer)} has no document waiting to be sent or signed. A new one is made on the Contracts page.`, 'no_open_documents');
  return refusal('Which document? Call again with the contract_id of the one the operator means, or ask if it is not clear.', 'choose_document', {
    open_documents: rows.map((row) => ({ contract_id: row.id, title: row.title, status: delivery().requestStatus(row) })),
  });
}

const nameOf = (customer) => [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || customer.company_name || 'This customer';

async function lastDelivery(contractId) {
  return db('customer_contract_events').where({ contract_id: contractId }).whereIn('event_type', ['email_sent', 'sms_sent'])
    .orderBy('created_at', 'desc').first('event_type', 'created_at');
}

// The delivery's own refusals carry a status; anything else is a fault, not an answer.
async function previewOf(contractId, options) {
  try {
    return await delivery().previewDocumentDelivery(contractId, options);
  } catch (err) {
    if (!err.status) throw err;
    return refusal(err.message, String(err.code || 'cannot_send').toLowerCase());
  }
}

function documentRefusal(contract, customer) {
  if (!contract) return refusal(`That document was not found on ${nameOf(customer)}’s record.`, 'not_found');
  if (require('../../config/contract-third-party').isNonCustomerContract(contract)) {
    return refusal('That document goes to someone other than the customer, so it is sent from the Contracts page.', 'not_the_customer');
  }
  return null;
}

async function buildPlan(input) {
  const bad = readInput(input);
  if (bad) return bad;
  const customer = await db('customers').where({ id: input.customer_id }).whereNull('deleted_at').first('id', 'first_name', 'last_name', 'company_name', 'email', 'phone');
  if (!customer) return refusal('That customer was not found.', 'not_found');
  if (!input.contract_id) return openDocuments(customer);
  const row = await db('customer_contracts').where({ id: input.contract_id, customer_id: customer.id }).first();
  const refused = documentRefusal(row, customer);
  if (refused) return refused;
  const channel = input.channel || (customer.email ? 'email' : 'sms');
  const action = input.action === 'remind' ? 'reminder' : 'send';
  const [found, last] = await Promise.all([previewOf(row.id, { channel, action }), lastDelivery(row.id)]);
  if (found.error) return found;
  if (channel === 'email' && found.recipient !== lower(customer.email)) {
    return refusal(`That document is addressed to ${found.recipient}, which is not ${nameOf(customer)}’s email on file. Send it from the Contracts page, or correct the email first.`, 'recipient_not_on_file');
  }
  if (action === 'reminder' && !last) return refusal('That document has not been sent yet, so there is nothing to remind them about. Send it instead.', 'never_sent');
  return cardFor({ customer, channel, action, found, last });
}

function cardFor({ customer, channel, action, found, last }) {
  const { contract, recipient, subject, text } = found;
  return {
    preview: true,
    tool: 'send_contract',
    name: nameOf(customer),
    title: contract.title,
    action: action === 'reminder' ? 'remind' : 'send',
    channel,
    recipient,
    subject,
    message: text,
    opened: contract.status === 'viewed',
    last_sent: last ? { by: last.event_type === 'email_sent' ? 'email' : 'text', on: new Date(last.created_at).toISOString() } : null,
    _version: {
      id: contract.id, customer: customer.id, name: nameOf(customer), title: contract.title, status: contract.status,
      changed: new Date(contract.updated_at).toISOString(), action, channel, recipient, subject, text,
    },
    note: 'PREVIEW ONLY: nothing was sent.',
  };
}

const pretty = (to) => String(to).replace(/^\+?1?(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
const dayOf = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(iso));

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const { channel, last_sent: last } = preview;
  const to = channel === 'sms' ? pretty(preview.recipient) : preview.recipient;
  const lines = [
    ['comms', `${preview.action === 'remind' ? 'Reminds' : 'Sends'} ${preview.name} ${preview.action === 'remind' ? 'about' : 'the document'} "${preview.title}"`],
    ['comms', `${HOW[channel]} to ${to}${preview.subject ? `, subject: ${preview.subject}` : ''}`],
    ['comms', `Message: ${String(preview.message).replace(/\s+/g, ' ').trim()}`],
    ['operational', last ? `Last sent by ${last.by} on ${dayOf(last.on)}` : 'Not sent to them before'],
    ['operational', preview.opened && 'They have opened it and not finished it'],
    ['operational', 'It carries a new link. Any link they already have stops working'],
  ];
  return lines.filter(([, text]) => text).map(([kind, text]) => ({ kind, text }));
}

const UNKNOWN = { outcome_unknown: true, code: 'execution_interrupted', error: 'It may or may not have gone out. Check the document on the Contracts page before trying again.' };

function answerOf(plan, result) {
  const how = HOW[plan.channel].toLowerCase();
  const sent = (result?.deliveries || []).find((d) => d.channel === plan.channel);
  // No provider id: texting is switched off, or the receipt was lost. Never report that as sent.
  if (sent?.ok && plan.channel === 'sms' && !sent.providerMessageId) {
    return { outcome_unknown: true, code: 'no_receipt', error: 'The phone company gave no receipt for the text: texting may be switched off, or it may have gone out. Check their messages. Their earlier link no longer works, so if nothing arrived, send this by email.' };
  }
  if (sent?.ok) return { success: true, name: plan.name, note: `The ${how} went to ${plan.name} with a new link to "${plan.title}".` };
  // A failed delivery puts the earlier link back, so a message that slipped through opens nothing.
  return { failed: true, code: 'not_sent', error: `The ${how} was not sent: ${sent?.error || 'the delivery was refused'} If a message did reach them, its link will not open.` };
}

async function checkAndSend(input, actionContext) {
  const pinned = input._verified_contract_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was sent: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('Something changed after the card was shown, so nothing was sent. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  const { recipientKey } = require('../estimate-accept-effects');
  const req = { technicianId: actionContext.technicianId || null, ip: null, get: () => 'intelligence-bar' };
  try {
    return answerOf(plan, await delivery().deliverDocumentRequestChannels(plan._version.id, req, {
      channels: [plan.channel], action: plan._version.action, expectedRecipientKeys: { [plan.channel]: recipientKey(plan.recipient) },
    }));
  } catch (err) {
    logger.error(`[intelligence-bar:send-contract] delivery failed (${err.code || err.name || 'error'})`);
    // The delivery throws its own refusals before anything is handed to a provider.
    return err.status ? { failed: true, code: 'not_sent', error: `Nothing was sent: ${err.message}` } : UNKNOWN;
  }
}

// A second card for the same document waits for nobody: it is refused, so the customer is never sent two links at once.
async function commit(input, actionContext) {
  let answer = null;
  try {
    await db.transaction(async (trx) => {
      const { rows } = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS free', ['ib.send_contract', lower(input.contract_id)]);
      answer = rows[0].free
        ? await checkAndSend(input, actionContext)
        : refusal('That document is being sent from another card right now, so this one sent nothing.', 'preview_changed', { preview_changed: true });
    });
  } catch (err) {
    // Losing the lock's own connection afterwards does not change what the delivery answered.
    if (!answer) throw err;
  }
  return answer;
}

async function executeSendContractTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'send_contract') return { error: `Unknown tool: ${toolName}` };
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) return refusal('Sending documents from the bar needs an office login.', 'permission_denied');
  if (!require('../../config/feature-gates').ibSendContractLive()) return refusal('Sending documents from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input, actionContext) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:send-contract] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_sent', error: 'The document could not be checked, so nothing was sent.' }
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { SEND_CONTRACT_TOOLS, executeSendContractTool, cardLines, nameOf, pretty, answerOf };
