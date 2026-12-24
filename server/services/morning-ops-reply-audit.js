'use strict';

/**
 * Who wrote or called us, who got an answer from a person, and who still waits (owner 2026-12-24: "we need to have an
 * agent audit for this"). Feeds the 5:30 AM Morning Ops email through morning-ops-alert-audit.js. Read-only, $0.
 *
 * What counts as waiting is the repo's own definition: loadPendingSmsConversations for texts, the unworked-comms-watcher
 * loaders for promised call backs, web leads and portal requests, and the contact alert's own close for a missed call,
 * a voicemail or a customer email. An answer is a person's: a staff text that was delivered, a call that connected, a
 * staff email, or a quote that reached them. An automatic text is not one, and neither is an unsent draft.
 */
const { phoneIdentityKey } = require('../utils/phone');
const { isInternalTestContact } = require('./internal-test-customers');
const { isCourtesyOnly, outboundAsksForReply } = require('./sms-intent');
const {
  NON_ACTIONABLE_INBOUND_TYPES, STAFF_ACTION_CONFIRMATION_SMS_TYPES, inboundNeedsResponse, loadPriorOutboundBodies, phoneIdentitySql,
} = require('./sms-response-policy');
const {
  STAFF_CALL_SOURCES, operatorReplySql, withoutProactiveDraftSql, smsDeliveredSql, personCallBackSql, connectedOutboundCallSql,
} = require('./staff-contact');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { personSentFilter, extractEmailAddresses } = require('./email/email-customer-link');
const { loadAutoSentGmailIds, visitsCompletedAfterBell } = require('./admin-alert-contact-witnesses');
const { alertRecordRefs } = require('./admin-alert-customer');
const { parseMeta } = require('./admin-alert-relevance');
const { fullName } = require('./admin-alert-names');

const DIGITAL_LEAD_TYPES = ['form_submission', 'email_inquiry', 'voicemail', 'quote_wizard'];
const SETTLED_LEAD_STATUSES = new Set(['duplicate', 'disqualified', 'lost', 'unqualified', 'spam']);
const REQUEST_DONE = new Set(['resolved', 'closed', 'cancelled']);
const AUTO_REPLY_TYPES = ['ai_assistant', 'ai_assistant_reply'];
const QUOTE_TEXT_TYPES = STAFF_ACTION_CONFIRMATION_SMS_TYPES.filter((t) => t.startsWith('estimate_'));
// A close that says nobody worked the alert: it only got old.
const AGED_OUT_BY = new Set(['quiet-72h', 'retention']);

// A sign-off the shared courtesy rule is too strict for ("Thanks see you soon", "Yes we have. And thank you"). It counts
// only with no sign of a request or a problem in it; a bare yes counts only when our last text asked nothing. For this
// report alone: the Messages list keeps the strict rule.
const THANKS_RE = /\b(thanks?|thank (you|u)|thx|see (you|ya)|merry christmas|happy (new year|holidays))\b/i;
const YES_RE = /\b(ok|okay|yes|yep|yeah|yea|yessir|sounds good|(will|would) work|works for (me|us))\b/i;
const REQUEST_RE = /[?\d]|n['’]t\b|\b(can|could|when|what|where|why|how|who|need|want|please|call|send|schedul\w*|reschedul\w*|cancel\w*|quotes?|estimates?|prices?|costs?|invoice\w*|bills?|pay\w*|charg\w*|still|again|never|not|nobody|problems?|issues?|wrong|help|asap|let (me|us) know|questions?)\b/i;
const isSignOff = (body, prior) => {
  const text = String(body || '');
  if (!text || text.length > 120 || REQUEST_RE.test(text)) return false;
  return THANKS_RE.test(text) || (YES_RE.test(text) && !outboundAsksForReply(prior || ''));
};
// "Yep! We're here" to a question of ours: it waits only until the visit it was about is done.
const isPlainYes = (body) => String(body || '').length <= 120 && YES_RE.test(body || '') && !REQUEST_RE.test(body || '');

// The log's copy and the Messages copy of one text are written within this long of each other.
const TWIN_MS = 2 * 60000;
const ms = (v) => new Date(v).getTime();
const uniq = (list) => [...new Set(list.filter(Boolean))];
const idOf = (v) => (v ? String(v) : null);
const emailsOf = (...values) => uniq(values.flatMap((v) => extractEmailAddresses(v)));
const inList = (list) => list.map(() => '?').join(', ');

// One thing a person asked. state: 'open' (nobody worked it), 'settled' (staff closed or handled it), 'skip' (nothing
// was due yet). `at` is when they asked.
function ask(kind, at, state, { customerId, phone, email, name, leadId } = {}) {
  return { kind, leadId: idOf(leadId), at: ms(at), state, customerId: idOf(customerId), phone: phoneIdentityKey(phone) || null, emails: emailsOf(email), name: String(name || '').trim() };
}

async function loadTextAsks(conn, from, to) {
  const { loadPendingSmsConversations } = require('./sms-pending-conversations');
  const [rows, pending, autoReplies] = await Promise.all([
    excludeUnresolvedSendReservations(conn('sms_log').where('direction', 'inbound'))
      .where('created_at', '>=', from).where('created_at', '<', to)
      .whereRaw(`COALESCE(message_type, '') NOT IN (${inList(NON_ACTIONABLE_INBOUND_TYPES)})`, NON_ACTIONABLE_INBOUND_TYPES)
      .whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
      .select('id', 'customer_id', 'from_phone', 'to_phone', 'message_body', 'metadata', 'created_at'),
    loadPendingSmsConversations({ dbh: conn, includeLegacyOnly: true, limit: null, since: from.toISOString() }),
    excludeUnresolvedSendReservations(conn('sms_log').where('direction', 'outbound')).whereIn('message_type', AUTO_REPLY_TYPES)
      .where('created_at', '>=', from).select('to_phone', 'created_at'),
  ]);
  const prior = await loadPriorOutboundBodies(conn, rows.map((r) => ({
    id: r.id, direction: 'inbound', created_at: r.created_at, contact_phone: r.from_phone, our_endpoint_id: r.to_phone,
  })));
  const waiting = new Set(pending.map((r) => r.peer));
  const visited = await visitsCompletedAfterBell(conn, rows.filter((r) => isPlainYes(r.message_body))
    .map((r) => ({ id: r.id, customerId: r.customer_id, bellAt: r.created_at })));
  const asks = rows.filter((r) => {
    const priorOutboundBody = prior.get(String(r.id)) ?? null;
    if (!inboundNeedsResponse({ direction: 'inbound', body: r.message_body, metadata: r.metadata, priorOutboundBody })) return false;
    if (parseMeta(r.metadata).media?.length > 0) return true;
    return !isSignOff(r.message_body, priorOutboundBody) && !(priorOutboundBody == null && isCourtesyOnly(r.message_body, { awaitingAnswer: false }));
  }).map((r) => {
    const peer = phoneIdentityKey(r.from_phone);
    // The Messages reader takes our AI's own reply as an answer; here it is an automatic text.
    const autoOnly = autoReplies.some((a) => phoneIdentityKey(a.to_phone) === peer && ms(a.created_at) > ms(r.created_at));
    const open = (waiting.has(peer) || autoOnly) && !visited.has(String(r.id));
    return ask('text', r.created_at, open ? 'open' : 'settled', { customerId: r.customer_id, phone: r.from_phone });
  });
  // A waiting text the log rows above do not hold (its only copy is in Messages) still waits.
  const words = (v) => String(v || '').trim();
  const inLog = (p) => rows.some((r) => String(r.id) === String(p.id) || (phoneIdentityKey(r.from_phone) === p.peer
    && Math.abs(ms(r.created_at) - ms(p.created_at)) < TWIN_MS && words(r.message_body) === words(p.message_body)));
  return asks.concat(pending.filter((r) => !inLog(r) && ms(r.created_at) >= from.getTime() && ms(r.created_at) < to.getTime())
    .map((r) => ask('text', r.created_at, 'open', { customerId: r.customer_id, phone: r.peer, name: r.customer_name })));
}

// Missed calls, voicemails and customer emails: the contact alert is the screened list (no spam, vendors or robocalls).
async function loadAlertedAsks(conn, from, to) {
  const rows = await conn('notifications').where({ recipient_type: 'admin' })
    .where('created_at', '>=', from).where('created_at', '<', to)
    .where((q) => q.whereIn('category', ['voicemail_callback', 'inbound_email'])
      .orWhereRaw("category = 'missed_call' AND COALESCE(metadata->>'triggerKey', '') <> 'promise_chaser'"))
    .select('id', 'category', 'link', 'metadata', 'created_at', 'done_at', 'done_by');
  const refs = rows.map((r) => ({ r, callId: alertRecordRefs(r).callId, emailId: parseMeta(parseMeta(r.metadata).payload).emailId || null }));
  const read = async (table, ids, columns) => new Map((ids.length ? await conn(table).whereIn('id', ids).select(columns) : []).map((x) => [String(x.id), x]));
  const [calls, emails] = await Promise.all([
    read('call_log', uniq(refs.map((x) => x.callId)), ['id', 'customer_id', 'from_phone', 'created_at']),
    read('emails', uniq(refs.map((x) => x.emailId)), ['id', 'customer_id', 'from_address', 'from_name', 'received_at']),
  ]);
  return refs.flatMap(({ r, callId, emailId }) => {
    const state = r.done_at && !AGED_OUT_BY.has(r.done_by) ? 'settled' : 'open';
    const payload = parseMeta(parseMeta(r.metadata).payload);
    if (r.category === 'inbound_email') {
      const e = emails.get(String(emailId));
      return e ? [ask('email', e.received_at, state, { customerId: e.customer_id || payload.customerId, email: e.from_address, name: e.from_name })] : [];
    }
    const c = calls.get(String(callId));
    return c ? [ask('call', c.created_at, state, { customerId: c.customer_id || payload.customerId, phone: c.from_phone, name: payload.name })] : [];
  });
}

const PERSON_CLOSED_RE = /^(\d+|claude|owner.*|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const KINDS_OF_CATEGORY = { inbound_sms: ['text'], new_lead: ['lead', 'text'], lead: ['lead'], live_call_next_step: ['callback'], missed_call: ['callback'], voicemail_callback: ['callback'] };

/** Alerts about a text, a lead or a call back that a person marked done: that person's say settles what came before it. */
async function loadPersonCloses(conn, from) {
  const rows = (await conn('notifications').where({ recipient_type: 'admin' }).whereIn('category', Object.keys(KINDS_OF_CATEGORY))
    .where('done_at', '>=', from).select('id', 'category', 'link', 'metadata', 'done_at', 'done_by')).filter((r) => PERSON_CLOSED_RE.test(r.done_by || ''));
  const refs = rows.map((r) => ({ r, ...alertRecordRefs(r) }));
  const callIds = uniq(refs.map((x) => x.callId));
  const calls = new Map((callIds.length ? await conn('call_log').whereIn('id', callIds).select('id', 'customer_id', 'direction', 'from_phone', 'to_phone') : [])
    .map((c) => [String(c.id), c]));
  return refs.map(({ r, customerId, leadId, callId }) => {
    const c = calls.get(String(callId));
    return {
      kinds: KINDS_OF_CATEGORY[r.category], at: ms(r.done_at), leadId: idOf(leadId), customerId: idOf(customerId || c?.customer_id),
      phone: phoneIdentityKey(c?.direction === 'outbound' ? c.to_phone : c?.from_phone) || null, emails: [],
    };
  });
}

const settledBy = (closes, item) => closes.some((c) => c.kinds.includes(item.kind) && c.at > item.at
  && (item.leadId && c.leadId ? c.leadId === item.leadId : samePerson(c, item)));

async function loadCallBackAsks(conn, from, to, now) {
  const { loadCallbackCalls } = require('./unworked-comms-watcher')._private;
  const due = await loadCallbackCalls(now);
  const cardIds = due.find((r) => r.callback_card_summary)?.all_ids || [];
  const cardCalls = cardIds.length ? await conn('call_commitments').whereIn('id', cardIds).pluck('call_log_id') : [];
  const dueCalls = new Set([...(due.find((r) => !r.callback_card_summary)?.all_ids || []), ...cardCalls].map(String));
  // A due callback card counts whatever its call was filed as.
  const calls = await conn('call_log').where((q) => q.where({ disposition: 'callback_task_created' }).orWhereIn('id', cardCalls)).modify((q) => whereNotSandboxCall(q))
    .where('created_at', '>=', from).where('created_at', '<', to)
    .select('id', 'customer_id', 'direction', 'from_phone', 'to_phone', 'duration_seconds', 'created_at');
  // They start to wait when the call that promised the call back ended.
  return calls.map((c) => ask('callback', ms(c.created_at) + Number(c.duration_seconds || 0) * 1000, dueCalls.has(String(c.id)) ? 'open' : 'skip',
    { customerId: c.customer_id, phone: c.direction === 'outbound' ? c.to_phone : c.from_phone }));
}

async function loadLeadAndRequestAsks(conn, from, to, now) {
  const { loadUnworkedDigitalLeads, loadOpenServiceRequests } = require('./unworked-comms-watcher')._private;
  const [unworked, openRequests, leads, requests] = await Promise.all([
    loadUnworkedDigitalLeads(now), loadOpenServiceRequests(now),
    conn('leads').whereNull('deleted_at').whereIn('lead_type', DIGITAL_LEAD_TYPES)
      .where('first_contact_at', '>=', from).where('first_contact_at', '<', to)
      .select('id', 'customer_id', 'first_name', 'last_name', 'phone', 'email', 'status', 'first_contact_at'),
    conn('service_requests').where('created_at', '>=', from).where('created_at', '<', to).select('id', 'customer_id', 'status', 'created_at'),
  ]);
  const waitingLeads = new Set((unworked[0]?.all_ids || []).map(String));
  const waitingRequests = new Set((openRequests[0]?.all_ids || []).map(String));
  return [
    ...leads.filter((l) => !SETTLED_LEAD_STATUSES.has(l.status))
      .map((l) => ask('lead', l.first_contact_at, waitingLeads.has(String(l.id)) ? 'open' : 'settled',
        { customerId: l.customer_id, phone: l.phone, email: l.email, name: fullName(l), leadId: l.id })),
    // Still open but inside its answer window (2 hours urgent, 24 hours routine): not due, so not settled either.
    ...requests.map((r) => ask('request', r.created_at, waitingRequests.has(String(r.id)) ? 'open' : (REQUEST_DONE.has(r.status) ? 'settled' : 'skip'), { customerId: r.customer_id })),
  ];
}

/** Every answer a person gave since `from`: { at, customerId, phone, emails }. */
async function loadAnswers(conn, from) {
  const [texts, calls, mails, quotes] = await Promise.all([
    excludeUnresolvedSendReservations(conn('sms_log').where('direction', 'outbound')).where('created_at', '>=', from).whereRaw(smsDeliveredSql())
      .whereRaw(`((${operatorReplySql()} AND ${withoutProactiveDraftSql()})
        OR COALESCE(metadata->>'staff_action_confirmation', '') = 'true'
        OR message_type IN (${inList(QUOTE_TEXT_TYPES)}))`, QUOTE_TEXT_TYPES)
      .select('customer_id', 'to_phone', 'created_at'),
    conn('call_log').where('created_at', '>=', from).where('status', 'completed').modify((q) => whereNotSandboxCall(q))
      .whereRaw(`((direction = 'outbound' AND COALESCE(answered_by, '') <> 'voicemail' AND source IN (${inList(STAFF_CALL_SOURCES)})
          AND (${personCallBackSql()} OR ${connectedOutboundCallSql()}))
        OR (direction = 'inbound' AND answered_by = 'human'))`, STAFF_CALL_SOURCES)
      .select('customer_id', 'direction', 'from_phone', 'to_phone', 'created_at'),
    conn('emails as er').whereRaw(personSentFilter('er')).where('er.received_at', '>=', from)
      .select('er.gmail_id', 'er.gmail_thread_id', 'er.to_address', 'er.cc_address', 'er.bcc_address', 'er.received_at'),
    conn('email_messages as em').join('estimates as e', 'e.id', 'em.estimate_id').where('em.delivered_at', '>=', from)
      .select('e.customer_id', 'e.customer_phone', 'e.customer_email', 'em.delivered_at'),
  ]);
  const autoSent = await loadAutoSentGmailIds(conn, uniq(mails.map((m) => m.gmail_thread_id)));
  const answer = (at, customerId, phone, emails) => ({ at: ms(at), customerId: idOf(customerId), phone: phoneIdentityKey(phone) || null, emails });
  return [
    ...texts.map((t) => answer(t.created_at, t.customer_id, t.to_phone, [])),
    ...calls.map((c) => answer(c.created_at, c.customer_id, c.direction === 'outbound' ? c.to_phone : c.from_phone, [])),
    ...mails.filter((m) => !autoSent.has(String(m.gmail_id))).map((m) => answer(m.received_at, null, null, emailsOf(m.to_address, m.cc_address, m.bcc_address))),
    ...quotes.map((q) => answer(q.delivered_at, q.customer_id, q.customer_phone, emailsOf(q.customer_email))),
  ];
}

// Two records name one person. Two different customer ids never do, whatever phone they share.
function samePerson(a, b) {
  if (a.customerId && b.customerId) return a.customerId === b.customerId;
  return Boolean((a.phone && a.phone === b.phone) || a.emails.some((e) => b.emails.includes(e)));
}

// The name on file for a number no customer id came with: one customer, else one lead. Two different names name nobody.
async function namesByPhone(conn, phones) {
  const names = new Map();
  if (!phones.length) return names;
  for (const table of ['leads', 'customers']) {
    const peer = phoneIdentitySql(`${table}.phone`);
    const rows = await conn(table).whereNull('deleted_at').whereRaw(`${peer} = ANY(?)`, [phones]).select('first_name', 'last_name', conn.raw(`${peer} AS peer`));
    for (const phone of phones) {
      const onPhone = uniq(rows.filter((r) => r.peer === phone).map(fullName));
      if (onPhone.length === 1) names.set(phone, onPhone[0]);
    }
  }
  return names;
}

/** The people the alert agent named, each with the phone and email on file: its row carries ids, not contact details. */
async function contactsOf(conn, people) {
  const byId = async (table, ids, columns) => new Map((ids.length ? await conn(table).whereIn('id', ids).select(columns) : []).map((x) => [String(x.id), x]));
  const leads = await byId('leads', uniq(people.map((p) => p.leadId)), ['id', 'customer_id', 'phone', 'email']);
  const customerOf = (p) => idOf(p.customerId || leads.get(String(p.leadId))?.customer_id);
  const customers = await byId('customers', uniq(people.map(customerOf)), ['id', 'phone', 'email']);
  return people.map((p) => {
    const customerId = customerOf(p);
    const [lead, customer] = [leads.get(String(p.leadId)), customers.get(customerId)];
    return { customerId, phone: phoneIdentityKey(p.phone || customer?.phone || lead?.phone) || null, emails: emailsOf(p.email, customer?.email, lead?.email) };
  });
}

/** Gives every ask its customer's own phone, email and name, so an email can answer a text and a text an email. */
async function addCustomerDetails(conn, asks) {
  const ids = uniq(asks.map((a) => a.customerId));
  const customers = new Map((ids.length ? await conn('customers').whereIn('id', ids).select('id', 'first_name', 'last_name', 'phone', 'email') : [])
    .map((c) => [String(c.id), c]));
  const phoneNames = await namesByPhone(conn, uniq(asks.filter((a) => !a.customerId && !a.name).map((a) => a.phone)));
  const staffPhones = new Set((await conn('technicians').whereNotNull('phone').pluck('phone')).map((p) => phoneIdentityKey(p)).filter(Boolean));
  return asks.map((a) => {
    const c = customers.get(a.customerId);
    if (!c) return a;
    return { ...a, phone: a.phone || phoneIdentityKey(c.phone) || null, emails: uniq([...a.emails, ...emailsOf(c.email)]), name: fullName(c) || a.name };
  }).map((a) => (a.name ? a : { ...a, name: phoneNames.get(a.phone) || '' })).filter((a) => !staffPhones.has(a.phone) && !isInternalTestContact({ customerId: a.customerId, firstName: a.name, phone: a.phone, email: a.emails[0] }));
}

/** One entry per person: their asks, each with the first answer after it. Pure. */
function groupPeople(asks, answers) {
  const people = [];
  for (const item of [...asks].sort((a, b) => a.at - b.at)) {
    if (item.state === 'skip' && !answers.some((x) => x.at > item.at && samePerson(x, item))) continue;
    const answeredAt = Math.min(...answers.filter((x) => x.at > item.at && samePerson(x, item)).map((x) => x.at));
    const judged = { ...item, answeredAt: Number.isFinite(answeredAt) ? answeredAt : null };
    // An ask with no customer id must not tie two customers who share a phone.
    const person = people.find((p) => !(item.customerId && p.asks.some((a) => a.customerId && a.customerId !== item.customerId))
      && p.asks.some((a) => samePerson(a, item)));
    if (person) person.asks.push(judged); else people.push({ asks: [judged] });
  }
  for (const p of people) {
    const known = p.asks.find((a) => a.name);
    const phone = p.asks.find((a) => a.phone)?.phone;
    p.name = known?.name || (phone ? `Number ending ${phone.slice(-4)}` : p.asks.find((a) => a.emails[0])?.emails[0] || 'Unknown person');
    p.open = p.asks.filter((a) => a.state === 'open' && !a.answeredAt);
  }
  return people;
}

/** Yesterday's score and the people who still wait. Pure. `day` = { start, end } in ms. */
function scoreReplies(people, day) {
  const inDay = (a) => a.at >= day.start && a.at < day.end;
  const asked = people.filter((p) => p.asks.some(inDay));
  const unanswered = asked.filter((p) => p.open.some(inDay));
  // Settled with no reply on record: the visit went ahead, or a person marked the alert done.
  const answered = asked.filter((p) => !unanswered.includes(p) && p.asks.some((a) => inDay(a) && a.answeredAt));
  const waits = answered.map((p) => p.asks.find((a) => inDay(a) && a.answeredAt)).map((a) => a.answeredAt - a.at).sort((a, b) => a - b);
  const mid = Math.floor(waits.length / 2);
  const typicalWait = waits.length ? (waits.length % 2 ? waits[mid] : (waits[mid - 1] + waits[mid]) / 2) : null;
  const waiting = people.filter((p) => p.open.length).map((p) => ({ name: p.name, kind: p.open[p.open.length - 1].kind, since: p.open[0].at }))
    .sort((a, b) => a.since - b.since);
  return {
    asked: asked.length, answered: answered.length, settled: asked.length - answered.length - unanswered.length, missed: unanswered.map((p) => p.name), typicalWait, waiting,
  };
}

/** Everything the reply lines and the alert agent's grade read. `from` = start of the 7 days. */
async function loadReplies(conn, { from, now }) {
  const [found, answers, closes] = await Promise.all([
    Promise.all([loadTextAsks(conn, from, now), loadAlertedAsks(conn, from, now), loadCallBackAsks(conn, from, now, now), loadLeadAndRequestAsks(conn, from, now, now)]),
    loadAnswers(conn, from), loadPersonCloses(conn, from),
  ]);
  const asks = (await addCustomerDetails(conn, found.flat()))
    .map((a) => (a.state === 'open' && settledBy(closes, a) ? { ...a, state: 'settled' } : a));
  return { people: groupPeople(asks, answers), answers };
}

module.exports = { loadReplies, scoreReplies, groupPeople, samePerson, contactsOf, _private: { ask, isSignOff, isPlainYes, settledBy, loadTextAsks, loadAlertedAsks, addCustomerDetails } };
