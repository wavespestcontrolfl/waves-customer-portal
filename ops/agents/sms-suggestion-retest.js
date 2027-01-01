#!/usr/bin/env node
// READ-ONLY (live model calls: spends money only with --execute)
//
// sms-suggestion-retest.js: the Suggested reply before and after, side by side, for a person to grade. "Before" is the draft stored when
// the customer texted. "After" is written now by this checkout's own code (sms-settled-texts settledTurn, estimate-conversion-agent's
// routing and hold rules, sms-person-check, sms-shadow-drafter generateGroundedDraft) from the facts as they stood then: the facts block
// stored with the practice draft (message_drafts.facts_block), plus the quotes and emails that were on file. Owner 2027-01-01 "go ahead
// and fix all 5". Nothing is sent and nothing is stored: the database session is read-only, and --execute refuses to start if it is not.
//
//   railway run --service Postgres -- railway run --service waves-customer-portal \
//     node ops/agents/sms-suggestion-retest.js [--days=30] [--until=<ISO time>] [--texts=120] [--cap=15] [--out=<new file outside the repo>] [--execute]
//
// Without --execute it calls no model: it prints how many texts, of which kinds, and the worst-case cost. --cap is the most one run may
// spend in dollars (15 at most). Each request to a provider, a retry or a backup provider's call included, is counted at the most it can
// bill before it goes out, and the run stops before the one that could pass the cap. The spend is not written to the call ledger and takes
// nothing from the live daily draft limit (sms-draft-spend.js), which counts only the ledger and its own counter.
//
// Pass the same --until to get the same list. One line is one customer turn: texts sent close together are one. Names, phones, addresses,
// emails, links and codes are masked, but it is still customer text: delete the file when done.
//
// Flags on a line: before_answered_last_text_only (the stored draft did not see the joined texts), open_quote_unknown (no stored decision
// says whether a quote was open), quote_left_out (a quote changed since, so how it stood then is not known), no_quotes_or_emails (not the
// account holder's phone, real answers off, or a failed read), no_live_position (asks where we are, and the facts of that minute hold no position).
if (require.main === module) {
  if (!process.env.DATABASE_PUBLIC_URL) {
    console.error('DATABASE_PUBLIC_URL is not set. Run: railway run --service Postgres -- railway run --service waves-customer-portal node ops/agents/sms-suggestion-retest.js');
    process.exit(2);
  }
  process.env.DATABASE_URL = process.env.DATABASE_PUBLIC_URL;
  if (!/sslmode=/.test(process.env.DATABASE_URL) && !process.env.PGSSLMODE) process.env.PGSSLMODE = 'no-verify';
  process.env.PGOPTIONS = '-c default_transaction_read_only=on';
  process.env.GATE_LLM_CALL_LEDGER = 'false';
  process.env.GATE_LLM_DISPATCH_METRICS = 'false';
  process.env.LOG_LEVEL = 'error';
}

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { assertOutsideRepo } = require('./waves-ai-replay');
const { pricesFor, wireOutputLimit } = require('./sms-draft-model-test');

const server = (relative) => path.join(__dirname, '..', '..', 'server', relative);
const MODELS = require(server('config/models'));
const agent = require(server('services/estimate-conversion-agent'));
const drafter = require(server('services/sms-shadow-drafter'));
const suggestMode = require(server('services/sms-suggest-mode'));
const { settledTurn, QUIET_MS } = require(server('services/sms-settled-texts'));
const { hasSchedulingIntent, isSmsReaction } = require(server('services/sms-intent'));
const { mediaCountFromMetadata } = require(server('services/sms-gratitude-context'));
const { priceFor, costUsd, promptTokens, ratesForCall } = require(server('services/llm-cost'));
const { extractUsage } = require(server('services/llm-dispatch-metrics'));
const { gateEnvValue } = require(server('config/feature-gates'));

const MAX_TEXTS = 120;
const MAX_CAP_USD = 15;
const AT_ONCE = 3;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOLD_MS = 3 * DAY_MS; // how far back a complaint holds the customer's texts for a person
const PHOTO_MS = HOUR_MS;
const STAFF_REPLY_MS = 2 * DAY_MS;
const QUOTE_MS = 120 * DAY_MS;
// A practice draft saved later than this was written from facts read too long after the text.
const FACTS_FRESH_MS = 5 * 60 * 1000;

const ms = (value) => new Date(value).getTime();
const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const parseJson = (value) => {
  if (typeof value !== 'string') return value || {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
};

function outFile(argv, file) {
  if (argv.includes('--out') || file === '') throw new Error('--out needs a file: --out=<new file outside the repo>');
  if (!file) return null;
  return path.join(assertOutsideRepo(path.dirname(path.resolve(file))), path.basename(file));
}

function parseArgs(argv, now) {
  const value = (name, fallback) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
  const whole = (name, fallback, most) => {
    const n = Number(value(name, fallback));
    if (!(Number.isInteger(n) && n >= 1 && n <= most)) throw new Error(`--${name} must be a whole number from 1 to ${most}`);
    return n;
  };
  const cap = Number(value('cap', MAX_CAP_USD));
  if (!(cap > 0 && cap <= MAX_CAP_USD)) throw new Error(`--cap must be a dollar amount above 0 and up to ${MAX_CAP_USD}`);
  const until = new Date(value('until', now.toISOString()));
  if (Number.isNaN(until.getTime())) throw new Error('--until must be a time');
  return { days: whole('days', 30, 60), texts: whole('texts', MAX_TEXTS, MAX_TEXTS), cap, until, out: outFile(argv, value('out')), execute: argv.includes('--execute') };
}

// ── The money stop ───────────────────────────────────────────────────

const PROVIDER_OF_HOST = { 'api.anthropic.com': MODELS.PROVIDER.ANTHROPIC, 'api.openai.com': MODELS.PROVIDER.OPENAI };
const REQUEST_OVERHEAD = 2000; // tokens: message framing and a schema

/** The most one request can bill, at the dearest rate listed for its model. A one-hour cache write costs twice plain input. */
function mostItBills(prices, model, inputTokens, outputTokens) {
  const price = priceFor(prices, model);
  if (!price || price.input == null || price.output == null) throw new Error(`no price on file for ${model}: the spending cap cannot be kept`);
  const rates = [price, ...(price.tiers || [])];
  const dearest = (read) => Math.max(...rates.map((rate) => read(rate) || 0));
  return (inputTokens * dearest((r) => Math.max(r.input * 2, r.cacheWrite || 0)) + outputTokens * dearest((r) => r.output)) / 1e6;
}

/** What an answered request billed, at the tier its prompt reached and the one-hour cache rate, or null when the answer does not say. */
async function billed(response, provider, price) {
  try {
    const usage = extractUsage(provider, await response.clone().json());
    if (usage.input_tokens == null || usage.output_tokens == null) return null;
    const rates = ratesForCall(price, promptTokens(provider, usage));
    return costUsd(provider, usage, { ...rates, cacheWrite: Math.max(rates.input * 2, rates.cacheWrite || 0) });
  } catch {
    return null;
  }
}

/**
 * Stands in for fetch, below every retry and backup call. A request's worst case is set aside before it goes out and replaced by its real
 * cost after; one that never says what it cost keeps the worst case. Once one is refused, all are. Any other host is refused too.
 */
function spendingStop({ cap, prices, send }) {
  const stop = { spent: 0, calls: 0, stopped: false };
  stop.fetch = async (url, init = {}) => {
    const provider = PROVIDER_OF_HOST[new URL(String(url)).hostname];
    if (!provider) throw new Error('the exam may call only the two AI providers');
    const { model, max_tokens: anthropicLimit, max_output_tokens: openaiLimit } = JSON.parse(init.body);
    const outputLimit = anthropicLimit || openaiLimit;
    if (!outputLimit) throw new Error('a request with no output limit has no worst case');
    const most = mostItBills(prices, model, Buffer.byteLength(init.body) + REQUEST_OVERHEAD, outputLimit); // a token is at least one byte
    if (stop.stopped || stop.spent + most > cap) {
      stop.stopped = true;
      throw new Error('spending cap reached');
    }
    stop.spent += most;
    stop.calls += 1;
    const response = await send(url, init);
    stop.spent += ((await billed(response, provider, priceFor(prices, model))) ?? most) - most;
    return response;
  };
  return stop;
}

/** Every call each text can make: the person check, then three drafts and three fact checks, each also tried at its backup provider. */
function worstCaseUsd(items, prices) {
  const { ROUTES, TEXT_POLICIES } = MODELS;
  const realAnswers = Boolean(gateEnvValue('GATE_SMS_REAL_ANSWERS'));
  const tokens = (...texts) => Math.ceil(texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) / 3) + REQUEST_OVERHEAD;
  const leg = (input, limit) => (route) => mostItBills(prices, route.model, input, wireOutputLimit(route, limit));
  const pair = ({ primary, fallback }, cost) => cost(primary) + cost(fallback);
  const draftRoutes = [ROUTES.smsDraftDefault, ROUTES.smsDraftSaveSale];
  const backups = [TEXT_POLICIES.highStakes.fallback, TEXT_POLICIES.fastStructured.fallback];
  const draftSystem = drafter.buildSystemPromptWithProfile('').system;
  const verifySystem = require(server('services/sms-draft-verifier')).buildVerifierSystemPrompt({ realAnswers });
  const checkSystem = require(server('services/sms-person-check')).SYSTEM;
  return items.reduce((sum, { body, factsBlock }) => {
    const draft = leg(tokens(draftSystem, factsBlock, body), 2000);
    const onePass = Math.max(...draftRoutes.map(draft)) + Math.max(...backups.map(draft)) + pair(TEXT_POLICIES.smsVerifier, leg(tokens(verifySystem, factsBlock, body), 4096));
    return sum + pair(TEXT_POLICIES.reviewPraiseClassifier, leg(tokens(checkSystem, body), 120)) + onePass * (drafter.MAX_REVISIONS + 1);
  }, 0);
}

function modelsUsed() {
  const { ROUTES, TEXT_POLICIES } = MODELS;
  const policies = [TEXT_POLICIES.smsVerifier, TEXT_POLICIES.reviewPraiseClassifier, TEXT_POLICIES.highStakes, TEXT_POLICIES.fastStructured];
  return [...new Set([ROUTES.smsDraftDefault, ROUTES.smsDraftSaveSale, ...policies.flatMap((p) => [p.primary, p.fallback])].map((route) => route.model))];
}

// ── The texts ────────────────────────────────────────────────────────

/** One practice draft per text, the first one written, with the customer as they are on file. */
async function loadDrafts(dbi, { days, until }) {
  const rows = await dbi('message_drafts as m').join('sms_log as s', 's.id', 'm.sms_log_id').join('customers as c', 'c.id', 'm.customer_id')
    .where({ 'm.drafter': drafter.DRAFTER, 's.direction': 'inbound' })
    .where('s.created_at', '<=', until).where('s.created_at', '>', new Date(until.getTime() - days * DAY_MS))
    .whereRaw("TRIM(COALESCE(m.facts_block, '')) <> ''")
    .orderBy('m.created_at').orderBy('m.id')
    .select('m.id', 'm.sms_log_id', 'm.customer_id', 'm.inbound_message', 'm.draft_response', 'm.intended_actions', 'm.facts_block', 'm.created_at',
      's.from_phone', 's.created_at as text_at', 'c.first_name', 'c.last_name', 'c.phone', 'c.email', 'c.address_line1');
  const seen = new Set();
  return rows.filter((row) => !seen.has(row.sms_log_id) && seen.add(row.sms_log_id));
}

/** Every text around the drafts, oldest first. The live joining rule reads the same rows. */
async function loadTexts(dbi, drafts) {
  if (!drafts.length) return [];
  const { excludeRecruitingSmsLog } = require(server('utils/recruiting-thread-scope'));
  const { excludeUnresolvedSendReservations } = require(server('services/messaging/review-ask-reservation'));
  const times = drafts.map((draft) => ms(draft.text_at));
  return excludeRecruitingSmsLog(excludeUnresolvedSendReservations(dbi('sms_log')))
    .where('created_at', '>=', new Date(Math.min(...times) - HOLD_MS)).where('created_at', '<=', new Date(Math.max(...times) + STAFF_REPLY_MS))
    .orderBy('created_at').orderBy('id')
    .select('id', 'customer_id', 'direction', 'from_phone', 'to_phone', 'message_body', 'message_type', 'status', 'metadata', 'person_check', 'created_at');
}

/** The Suggested reply card stored for each text, and what it was written from. */
async function loadCards(dbi, drafts) {
  const rows = await dbi('agent_decisions').whereIn('workflow', [agent.WORKFLOW, agent.SERVICE_SCHEDULING_WORKFLOW, agent.CUSTOMER_SMS_TRIAGE_WORKFLOW])
    .whereIn('sms_log_id', drafts.map((draft) => draft.sms_log_id)).orderBy('created_at', 'desc').orderBy('id')
    .select('sms_log_id', 'suggested_message', 'input_snapshot');
  return new Map(rows.map((row) => [row.sms_log_id, row]));
}

const staffSent = (row) => row.direction === 'outbound' && suggestMode.HUMAN_REPLY_TYPES.includes(row.message_type) && suggestMode.SENT_STATUSES.includes(row.status);

/** Why this draft is not a turn the live lane would answer today from facts we can trust, or null. */
function notATurn(draft, thread, turn) {
  const at = ms(draft.text_at);
  if (!turn) return 'joined_to_a_later_text';
  if (!turn.body || isSmsReaction(turn.body)) return 'no_words';
  const after = thread.filter((row) => ms(row.created_at) > at && row.id !== draft.sms_log_id);
  if (after.some((row) => staffSent(row) && ms(row.created_at) <= at + QUIET_MS)) return 'answered_within_90_seconds';
  // The stored facts were read between the text and the save: anything that happened in between may be in them.
  const saved = ms(draft.created_at);
  return saved - at > FACTS_FRESH_MS || after.some((row) => ms(row.created_at) <= saved) ? 'facts_may_hold_later_news' : null;
}

/** Why only a person may answer, by the live rules that cost nothing, or null. `earlier` is the customer's other texts of the last 3 days. */
function personWhy(turn, earlier, at) {
  const { needsPerson } = agent._test;
  if (needsPerson(turn.body)) return 'word_list';
  if (earlier.some((row) => row.person_check === 'yes' || (row.person_check !== 'no' && needsPerson(row.message_body)))) return 'an_earlier_text';
  const photo = (row) => at - ms(row.created_at) <= PHOTO_MS && mediaCountFromMetadata(row.metadata) !== 0;
  return turn.hasMedia || earlier.some(photo) ? 'photo' : null;
}

const ARRIVAL_RE = /\b(?:on (?:the|your|his|her|their) way|running (?:late|behind)|eta|where(?:'s| is| are) (?:you|he|she|they|the (?:tech|technician|guy))|here yet|almost here|still coming|(?:what time|when) (?:will|is|are) (?:you|he|she|they|someone|the tech\w*).{0,20}(?:here|arriv\w*|com(?:e|ing)|get))\b/i;
const PRICE_RE = /\b(?:quote|estimate|how much|price|prices|pricing|cost|costs)\b/i;
const KINDS = ['scheduling', 'arrival', 'price', 'billing', 'question', 'no_reply', 'sensitive'];
function kindOf(item) {
  if (item.noReply) return 'no_reply';
  if (item.why === 'word_list' || item.why === 'an_earlier_text') return 'sensitive';
  if (ARRIVAL_RE.test(item.body)) return 'arrival';
  if (PRICE_RE.test(item.body)) return 'price';
  if (agent.classifyCustomerSmsTriageIntent(item.body, { customer: {} }).intent === 'billing_question_needs_review') return 'billing';
  return hasSchedulingIntent(item.body) ? 'scheduling' : 'question';
}

function flagsOf(item, draft, card) {
  return [
    draft.inbound_message !== item.body && item.textsJoined > 1 && 'before_answered_last_text_only',
    !card && 'open_quote_unknown',
    item.kind === 'arrival' && !/LIVE (?:STATUS|ETA):|ROUTE STATUS/.test(item.factsBlock) && 'no_live_position',
  ].filter(Boolean);
}

/** What was stored then: the Suggested reply card when it held one, else the practice draft written from the same text. */
function beforeOf(draft, card) {
  if (card?.suggested_message) return { from: 'suggested_reply', reply: card.suggested_message };
  const { verify } = parseJson(draft.intended_actions);
  return { from: 'practice_draft', reply: draft.draft_response || '', passed_its_checks: Boolean(verify?.converged) };
}

function itemOf(draft, thread, customerTexts, card, turn) {
  const at = ms(draft.text_at);
  const earlier = customerTexts.filter((row) => row.direction === 'inbound' && ms(row.created_at) <= at && at - ms(row.created_at) <= HOLD_MS
    && row.id !== draft.sms_log_id && !turn.joinedIds.includes(row.id)).reverse();
  const recentSmsThread = thread.filter((row) => ms(row.created_at) <= at).slice(-8).map((row) => ({ direction: row.direction, body: row.message_body }));
  const { estimate = null, lead = null } = parseJson(card?.input_snapshot);
  const { decision } = agent.routeEstimateOrCustomerReply(turn.body, { customer: {}, estimate, lead, recentSmsThread });
  const reply = thread.find((row) => ms(row.created_at) > at && (row.direction === 'inbound' || staffSent(row)));
  const item = {
    id: draft.id, customer: draft, at: new Date(at), body: turn.body, textsJoined: turn.joinedIds.length + 1, decision, earlier,
    factsBlock: draft.facts_block, factsAt: draft.created_at, before: beforeOf(draft, card),
    noReply: agent._test.noReplyNeeded(decision, recentSmsThread, turn.body), why: personWhy(turn, earlier, at),
    staffReply: reply?.direction === 'outbound' && ms(reply.created_at) - at <= STAFF_REPLY_MS ? reply.message_body : null,
  };
  item.kind = kindOf(item);
  item.flags = flagsOf(item, draft, card);
  return item;
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) || []), row]);
  return groups;
}

function tally(names) {
  const counts = {};
  for (const name of names) counts[name] = (counts[name] || 0) + 1;
  return counts;
}

async function loadItems(dbi, args) {
  const drafts = await loadDrafts(dbi, args);
  const [texts, cards] = [await loadTexts(dbi, drafts), await loadCards(dbi, drafts)];
  const byPhone = groupBy(texts, (row) => last10(row.direction === 'inbound' ? row.from_phone : row.to_phone));
  const byCustomer = groupBy(texts, (row) => row.customer_id);
  const items = [];
  const leftOut = [];
  for (const draft of drafts) {
    const thread = byPhone.get(last10(draft.from_phone)) || [];
    const settled = thread.filter((row) => ms(row.created_at) <= ms(draft.text_at) + QUIET_MS);
    const turn = settledTurn(settled, settled.findIndex((row) => row.id === draft.sms_log_id));
    const why = notATurn(draft, thread, turn);
    if (why) leftOut.push(why);
    else items.push(itemOf(draft, thread, byCustomer.get(draft.customer_id) || [], cards.get(draft.sms_log_id), turn));
  }
  return { items, leftOut: tally(leftOut) };
}

/** An even spread: one of each kind in turn. Within a kind the order is a hash of the id, so it is fixed and not the newest first. */
function pickSpread(items, limit) {
  const order = (item) => crypto.createHash('sha256').update(String(item.id)).digest('hex');
  const queues = KINDS.map((kind) => items.filter((item) => item.kind === kind).sort((a, b) => order(a).localeCompare(order(b))));
  const picked = [];
  while (picked.length < limit && queues.some((queue) => queue.length)) {
    for (const queue of queues) if (queue.length && picked.length < limit) picked.push(queue.shift());
  }
  return picked;
}

// ── The reply written now ────────────────────────────────────────────

const QUOTE_CHANGED = 'GREATEST(updated_at, sent_at, viewed_at, accepted_at, declined_at, archived_at)';
// The tables sms-quotes-emails-facts.js reads, as they stood. A quote changed since is left out: what it said then is not kept. An email
// that had gone out then reads as sent; a bounce or an open counts only if it had happened.
const AS_OF_TABLES = {
  estimates: `(SELECT * FROM estimates WHERE created_at <= :at AND ${QUOTE_CHANGED} <= :at) AS estimates`,
  emails: '(SELECT * FROM emails WHERE received_at <= :at) AS emails',
  email_messages: `(SELECT (jsonb_populate_record(m, jsonb_build_object('status', 'sent',
      'delivered_at', CASE WHEN m.delivered_at <= :at THEN m.delivered_at END,
      'bounced_at', CASE WHEN m.bounced_at <= :at THEN m.bounced_at END,
      'opened_at', CASE WHEN m.opened_at <= :at THEN m.opened_at END))).*
    FROM email_messages m WHERE m.created_at <= :at AND m.sent_at <= :at) AS email_messages`,
};
const dbAsOf = (dbi, at) => (table) => {
  if (!AS_OF_TABLES[table]) throw new Error(`${table} cannot be read as it stood`);
  return dbi(dbi.raw(AS_OF_TABLES[table], { at }));
};

/** The stored facts with the quotes and emails of that minute, in the place the live block has them. */
async function factsThen(item, { dbi, quotes }) {
  const { customer, at } = item;
  const found = await quotes.loadQuotesAndEmails({ customer: { id: customer.customer_id, phone: customer.phone, email: customer.email }, phone: customer.from_phone, db: dbAsOf(dbi, at), now: at });
  const changed = await dbi('estimates').where({ customer_id: customer.customer_id }).where('created_at', '<=', at)
    .where('created_at', '>=', new Date(at.getTime() - QUOTE_MS)).whereRaw(`${QUOTE_CHANGED} > ?`, [at]).first('id');
  return {
    factsBlock: item.factsBlock.replace(/^ACCOUNT FLAGS:/m, (heading) => quotes.quotesEmailsSection(found) + heading),
    flags: [changed && 'quote_left_out', !found && 'no_quotes_or_emails'].filter(Boolean),
  };
}

/** The drafter shows the model real staff replies to other customers as examples. One of this customer's own could be the answer itself. */
async function ownReplyIsAnExample(item, dbi) {
  const examples = (excludeCustomerIds) => drafter.fetchVoiceExemplars({ intent: item.decision.intent, dbi, excludeCustomerIds, throwOnError: true });
  const [shown, others] = [await examples([]), await examples([item.customer.customer_id])];
  return JSON.stringify(shown) !== JSON.stringify(others);
}

function resultOf({ parsed, converged, passes }) {
  const reply = parsed?.reply || '';
  const unusable = suggestMode.hasRedactionPlaceholder(reply) || (!gateEnvValue('GATE_SMS_REAL_ANSWERS') && suggestMode.hasPriceQuote(reply));
  if (!parsed || !converged || unusable) return { result: 'failed its checks', passes };
  return { result: reply ? 'reply' : 'left to a person', ...(reply ? { reply } : { why: 'the drafter' }), missing: parsed.missing_info, passes };
}

/** The live lane's steps in its order, for one turn. */
async function answerNow(item, deps) {
  if (item.noReply) return { result: 'no reply needed' };
  if (item.why) return { result: 'left to a person', why: item.why };
  if (await ownReplyIsAnExample(item, deps.dbi)) return { result: 'not run', why: 'their own later reply is one of the examples' };
  const facts = await factsThen(item, deps);
  const verdict = await deps.personCheck(item.body, item.earlier.map((row) => row.message_body));
  if (verdict !== 'no') return { ...facts, result: 'left to a person', why: `person check: ${verdict}` };
  const draft = await deps.generate({
    laneId: 'estimate_followup',
    inboundMessage: item.body,
    inboundPhone: item.customer.from_phone,
    intent: { intent: item.decision.intent, confidence: item.decision.confidence },
    schedulingIntent: hasSchedulingIntent(item.body),
    factsBlock: facts.factsBlock,
    bankAt: new Date(item.factsAt),
  });
  return { ...facts, ...resultOf(draft) };
}

// Our texts carry links without https://, and a link opens the customer's page with no sign-in. A code is a document number, a token or a key.
const LINK_RE = /\b(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S+/gi;
const CODE_RE = /\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{8,}/gi;
function rowOf(item, { factsBlock, flags = [], ...after }) {
  const { redactAccessCodes } = require(server('services/context-aggregator'));
  const { redactCorpusText } = require(server('services/eval/waves-ai-replay'));
  const context = { customer: item.customer, names: [item.customer.address_line1] };
  // The plain pass runs first: a last name masked inside an email address would leave the rest of the address showing.
  const mask = (text) => (text ? redactCorpusText(redactCorpusText(redactAccessCodes(text)), context).replace(LINK_RE, '[link]').replace(CODE_RE, '[code]') : text ?? null);
  return {
    id: item.id, kind: item.kind, texts_joined: item.textsJoined, customer: mask(item.body), staff_reply: mask(item.staffReply),
    before: { ...item.before, reply: mask(item.before.reply) },
    after: { ...after, reply: mask(after.reply), missing: mask(after.missing) },
    facts: mask(factsBlock || item.factsBlock), flags: [...item.flags, ...flags],
  };
}

async function runExam(items, deps, stop, emit) {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const after = await answerNow(item, deps).catch((err) => ({ result: 'not run', why: err.message }));
      // A refused call ends a draft the way a failed one does, so nothing in hand when the money ran out is a result.
      const paid = !item.noReply && !item.why;
      emit(rowOf(item, stop.stopped && paid ? { factsBlock: after.factsBlock, flags: after.flags, result: 'not run', why: 'spending cap reached' } : after));
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
}

/** sms-quotes-emails-facts.js, or null in a checkout that does not have it. */
function quotesAndEmails() {
  const file = server('services/sms-quotes-emails-facts.js');
  return fs.existsSync(file) ? require(file) : null;
}

/** One suggestion, as the live lane calls for it. The client is made inside the run, so it uses the money stop. */
function draftWithAnthropic(input) {
  const Anthropic = require('@anthropic-ai/sdk');
  return drafter.generateGroundedDraft({ client: new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }), ...input });
}

async function execute({ items, args, prices, dbi, quotes, send, generate, personCheck, log }) {
  const fd = args.out ? fs.openSync(args.out, 'wx', 0o600) : null; // never over an existing file, or through a link
  const emit = (row) => (fd === null ? log(`RETEST ${JSON.stringify(row)}`) : fs.writeSync(fd, `${JSON.stringify(row)}\n`));
  const stop = spendingStop({ cap: args.cap, prices, send });
  const realFetch = globalThis.fetch;
  globalThis.fetch = stop.fetch;
  try {
    await runExam(items, { dbi, quotes, generate, personCheck }, stop, emit);
  } finally {
    globalThis.fetch = realFetch;
    if (fd !== null) fs.closeSync(fd);
  }
  const total = { spent_at_most_usd: Number(stop.spent.toFixed(2)), model_calls: stop.calls, stopped_at_the_cap: stop.stopped };
  log(`RETEST ${JSON.stringify(total)}`);
  return total;
}

async function run({ dbi, argv, now = new Date(), log = console.log, send = globalThis.fetch, fetchImpl = globalThis.fetch, quotes = quotesAndEmails(),
  generate = draftWithAnthropic, personCheck = require(server('services/sms-person-check')).personCheck }) {
  const args = parseArgs(argv, now);
  const { items, leftOut } = await loadItems(dbi, args);
  const picked = pickSpread(items, args.texts);
  const prices = await pricesFor(dbi, modelsUsed(), fetchImpl);
  const toDraft = picked.filter((item) => !item.noReply && !item.why);
  const worst = worstCaseUsd(toDraft, prices);
  log(`RETEST ${JSON.stringify({
    until: args.until.toISOString(), texts: picked.length, kinds: tally(picked.map((item) => item.kind)), to_draft: toDraft.length, not_taken: items.length - picked.length,
    left_out: leftOut, real_answers: Boolean(gateEnvValue('GATE_SMS_REAL_ANSWERS')), quotes_and_emails: Boolean(quotes),
    worst_case_usd: Number(worst.toFixed(2)), most_it_can_spend_usd: Number(Math.min(worst, args.cap).toFixed(2)),
  })}`);
  if (!args.execute) return null;
  if (!quotes) throw new Error('server/services/sms-quotes-emails-facts.js is not in this checkout, so "after" would not be the new reply. Merge it first');
  return execute({ items: picked, args, prices, dbi, quotes, send, generate, personCheck, log });
}

module.exports = { run, spendingStop, pickSpread };

async function main() {
  const db = require(server('models/db'));
  try {
    const { rows: [session] } = await db.raw('SHOW default_transaction_read_only');
    if (session.default_transaction_read_only !== 'on') throw new Error('the database session can write, so nothing was run');
    await run({ dbi: db, argv: process.argv.slice(2) });
  } finally {
    await db.destroy();
  }
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exitCode = 1; });
