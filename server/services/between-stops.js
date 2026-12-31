// The owner's list between stops (owner 2026-12-23): the open decisions that take one tap. Read-only, no LLM. Each kind
// is read from where it already lives, and is decided through that screen's own route. A kind that cannot be read is
// named in `failed`, so a short list never reads as a finished one.
const db = require('../models/db');
const logger = require('./logger');
const { officeChatLive } = require('../config/feature-gates');
const { unsentEstimateDraftIds } = require('./dashboard-alerts');

// High enough that cards put off until tomorrow on the phone never hide the ones behind them.
const MOST = 200;

function parsed(value) {
  try {
    return (typeof value === 'string' ? JSON.parse(value) : value) || {};
  } catch {
    return {};
  }
}

// "Dana P.": the list is read on a phone in someone's driveway.
function shortName(...names) {
  const [first, ...rest] = names.filter(Boolean).join(' ').trim().split(/\s+/);
  if (!first) return 'Customer';
  return rest.length ? `${first} ${rest[rest.length - 1][0].toUpperCase()}.` : first;
}

// A technician's newest question, until it has an answer (the same rule as the thread list in Messages).
async function questions() {
  const { rows } = await db.raw(`
    SELECT q.id, q.technician_id, q.body, t.name FROM (
      SELECT DISTINCT ON (technician_id) id, technician_id, body, created_at FROM staff_chat_messages
      WHERE sender = 'technician' ORDER BY technician_id, created_at DESC, id DESC) q
    JOIN technicians t ON t.id = q.technician_id
    WHERE NOT EXISTS (SELECT 1 FROM staff_chat_messages a WHERE a.reply_to_id = q.id)
    ORDER BY q.created_at LIMIT ?`, [MOST]);
  return rows.map((row) => ({
    kind: 'question', id: row.id, technicianId: row.technician_id, name: row.name, text: row.body || 'Photo',
  }));
}

// Texts written for one customer: photo replies, questions a quote is missing, visits on hold. Campaigns wait on their own screen.
async function texts() {
  const rows = await db('message_drafts as d')
    .leftJoin('customers as c', 'c.id', 'd.customer_id')
    .where('d.status', 'pending')
    .whereNull('d.campaign_type')
    .whereRaw("TRIM(COALESCE(d.draft_response, '')) <> ''")
    .orderBy('d.created_at')
    .limit(MOST)
    .select('d.id', 'd.inbound_message', 'd.draft_response', 'c.first_name', 'c.last_name');
  return rows.map((row) => ({
    kind: 'text', id: row.id, name: shortName(row.first_name, row.last_name), asked: row.inbound_message || '', text: row.draft_response,
  }));
}

function invoiceIdOf(row) {
  const fromPayload = parsed(parsed(row.metadata).payload).invoiceId;
  return fromPayload || new URLSearchParams(String(row.link || '').split('?')[1] || '').get('invoice') || null;
}

// The bell's own failed-payment rows: they close by themselves once the money is in.
async function payments() {
  const rows = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'triggerKey' = 'payment_failed'")
    .orderBy('created_at')
    .limit(MOST)
    .select('id', 'title', 'body', 'link', 'metadata');
  return rows.map((row) => ({
    kind: 'payment', id: row.id, title: String(row.title).replace(/^Billing — /, ''), text: row.body, invoiceId: invoiceIdOf(row), link: row.link,
  }));
}

const money = (value) => `$${value.toFixed(2).replace(/\.00$/, '')}`;

function priceOf(row) {
  const monthly = Number(row.monthly_total) || 0;
  const once = Number(row.onetime_total) || 0;
  return [monthly > 0 && `${money(monthly)} a month`, once > 0 && `${money(once)} one time`].filter(Boolean).join(', ');
}

async function quotes() {
  const ids = await unsentEstimateDraftIds();
  if (!ids.length) return [];
  const rows = await db('estimates').whereIn('id', ids).orderBy('created_at').limit(MOST)
    .select('id', 'customer_name', 'service_interest', 'monthly_total', 'onetime_total');
  return rows.map((row) => ({
    kind: 'quote', id: row.id, name: shortName(row.customer_name), service: row.service_interest || '', text: priceOf(row),
  }));
}

async function listBetweenStops({ fullAccess = false } = {}) {
  const failed = [];
  const read = async (kind, load) => {
    try {
      return await load();
    } catch (err) {
      logger.error(`[between-stops] ${kind} failed: ${err.message}`);
      failed.push(kind);
      return [];
    }
  };
  // Questions go to the owner and nobody else (staff-chat.js).
  const asksOwner = fullAccess && officeChatLive();
  const lists = await Promise.all([
    asksOwner ? read('questions', questions) : [],
    read('texts', texts),
    read('payments', payments),
    read('quotes', quotes),
  ]);
  return { items: lists.flat(), failed };
}

module.exports = { listBetweenStops, priceOf, shortName };
