#!/usr/bin/env node
// READ-ONLY
//
// lead-draft-review.js: what happened to the automatic text drafts for new leads (agent_decisions,
// workflow sms_rich_lead_draft), beside the text a person really sent. Owner 2026-12-28 ("look at past
// drafts and see if there's any errors"). No model call, no send, no write to the database.
//
//   railway run --service Postgres -- railway run --service waves-customer-portal \
//     node ops/agents/lead-draft-review.js [--days=30] [--json] [--out=<dir outside the repo>]
//
// stdout: counts only, never message text: sent as is, edited, staff wrote their own, no staff reply,
// held back (and why), and drafts that ask for something they should not (WORDING_CHECKS).
// --out writes <dir>/cases.jsonl: one redacted case per draft for a side-by-side read. Customer text, so
// the folder must be outside the repository; delete it when done.
// Not covered: drafts from the "AI Draft" button (never stored) and customer drafts (waves-ai-replay.js).
if (require.main === module) {
  if (!process.env.DATABASE_PUBLIC_URL) {
    console.error('DATABASE_PUBLIC_URL is not set. Run: railway run --service Postgres -- railway run --service waves-customer-portal node ops/agents/lead-draft-review.js');
    process.exit(2);
  }
  process.env.DATABASE_URL = process.env.DATABASE_PUBLIC_URL;
  if (!/sslmode=/.test(process.env.DATABASE_URL) && !process.env.PGSSLMODE) process.env.PGSSLMODE = 'no-verify';
  process.env.PGOPTIONS = '-c default_transaction_read_only=on';
  process.env.LOG_LEVEL = 'error';
}

const path = require('path');
const { assertOutsideRepo, writeCaseFile } = require('./waves-ai-replay');

const server = (relative) => path.join(__dirname, '..', '..', 'server', relative);
const { redactCorpusText } = require(server('services/eval/waves-ai-replay'));
const { HUMAN_REPLY_TYPES, SENT_STATUSES } = require(server('services/sms-suggest-mode'));

const WORKFLOW = 'sms_rich_lead_draft';
const REPLY_WINDOW_MS = 48 * 3600 * 1000;

// Wording a lead draft should not hold, each a mistake seen in a real draft or a rule in the prompt.
const WORDING_CHECKS = Object.freeze({
  asks_for_phone: /\b(?:best|good|your)\s+(?:phone\s+|contact\s+|callback\s+|cell\s+)?number\b|\bnumber\s+(?:to|where)\s+(?:reach|call|we)\b/i,
  asks_if_customer: /\b(?:are|were)\s+you\s+(?:already\s+|currently\s+)?(?:an?\s+)?(?:existing\s+|current\s+)?(?:waves\s+)?customer\b|\b(?:already|existing|current)\s+(?:waves\s+)?customer\b[^.!?]*\?/i,
  asks_for_photo: /\b(?:photos?|pictures?|pics?)\b/i,
  asks_for_email: /\bemail\b/i,
  asks_when_without_a_time: /\bwhat\s+(?:day|time)s?\b[^.!?]*\?|\bwhen\s+(?:would|works?|is\s+(?:good|best))\b[^.!?]*\?/i,
});

const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const ms = (value) => new Date(value).getTime();
const parseJson = (value) => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};

function parseArgs(argv) {
  const value = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const days = Number(value('days') ?? 30);
  if (!(Number.isInteger(days) && days >= 1 && days <= 365)) throw new Error('--days must be a whole number from 1 to 365');
  if (argv.includes('--out')) throw new Error('--out needs a folder: --out=<dir outside the repo>');
  const out = value('out');
  return { days, json: argv.includes('--json'), out: out ? assertOutsideRepo(out) : null };
}

// The staff reply to a draft: the send linked to it, else the first staff text in the same thread (the
// lead's phone and the Waves number they texted) within 48 hours and before the lead's next text.
const threadOf = (m) => (m.direction === 'outbound' ? [m.to_phone, m.from_phone] : [m.from_phone, m.to_phone]).map(last10).join('|');
function staffReplyFor(draft, messages) {
  const linked = messages.find((m) => m.direction === 'outbound' && m.decision_id === draft.id);
  if (linked) return linked;
  const thread = threadOf(draft);
  const start = ms(draft.inbound_at);
  const later = messages.filter((m) => ms(m.created_at) > start && threadOf(m) === thread);
  const first = later[0];
  return first && first.direction === 'outbound' && ms(first.created_at) - start <= REPLY_WINDOW_MS ? first : null;
}

function outcomeOf(draft, reply) {
  if (draft.status === 'withheld') return 'held_back';
  if (draft.status === 'accepted') return 'sent_as_is';
  if (draft.status === 'corrected') return 'edited_then_sent';
  if (!draft.suggested_message) return 'no_draft_written';
  return reply ? 'staff_wrote_their_own' : 'no_staff_reply';
}

function reviewDraft(draft, messages) {
  const reply = staffReplyFor(draft, messages);
  const text = draft.suggested_message || '';
  return {
    draft,
    reply,
    outcome: outcomeOf(draft, reply),
    held_for: draft.status === 'withheld' ? (parseJson(draft.safety_flags) || []) : [],
    wording: Object.keys(WORDING_CHECKS).filter((name) => WORDING_CHECKS[name].test(text)),
  };
}

function tally(names) {
  const counts = {};
  for (const name of names) counts[name] = (counts[name] || 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

function summarize(reviews) {
  const written = reviews.filter((r) => r.draft.suggested_message);
  return {
    attempts: reviews.length,
    drafts_written: written.length,
    outcomes: tally(reviews.map((r) => r.outcome)),
    held_back_for: tally(reviews.flatMap((r) => r.held_for)),
    wording: tally(written.flatMap((r) => r.wording)),
    by_version: tally(written.map((r) => r.draft.prompt_version || 'unknown')),
    by_model: tally(written.map((r) => r.draft.model || 'unknown')),
  };
}

function caseOf({ draft, reply, outcome, held_for: heldFor, wording }) {
  const context = { lead: { first_name: draft.first_name, last_name: draft.last_name } };
  const redact = (text) => (text ? redactCorpusText(text, context) : null);
  return {
    draft_id: draft.id,
    created_at: draft.created_at,
    outcome,
    held_for: heldFor,
    wording,
    lead_text: redact(draft.inbound_text),
    draft: redact(draft.suggested_message),
    staff_reply: redact(reply?.message_body),
  };
}

async function loadReviews(dbi, since) {
  const drafts = await dbi('agent_decisions as ad')
    .join('sms_log as s', 's.id', 'ad.sms_log_id')
    .leftJoin('leads as l', 'l.id', 'ad.lead_id')
    .where('ad.workflow', WORKFLOW)
    .where('ad.created_at', '>=', since)
    .orderBy('ad.created_at', 'desc')
    .select('ad.id', 'ad.status', 'ad.suggested_message', 'ad.safety_flags', 'ad.model', 'ad.prompt_version', 'ad.created_at',
      's.direction', 's.from_phone', 's.to_phone', 's.message_body as inbound_text', 's.created_at as inbound_at', 'l.first_name', 'l.last_name');
  if (!drafts.length) return [];
  const phones = [...new Set(drafts.map((d) => last10(d.from_phone)))];
  const from = new Date(Math.min(...drafts.map((d) => ms(d.inbound_at))));
  const messages = await dbi('sms_log')
    .where('created_at', '>=', from)
    .where((w) => w
      .where((i) => i.where('direction', 'inbound')
        .whereNotIn('message_type', ['opt_out', 'opt_in', 'sms_reaction'])
        .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ANY(?)", [phones]))
      .orWhere((o) => o.where('direction', 'outbound')
        .whereIn('message_type', HUMAN_REPLY_TYPES).whereIn('status', SENT_STATUSES)
        .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ANY(?)", [phones])))
    .orderBy('created_at', 'asc')
    .select('direction', 'from_phone', 'to_phone', 'message_body', 'created_at', dbi.raw("metadata->>'agent_decision_id' as decision_id"));
  return drafts.map((d) => reviewDraft(d, messages));
}

function formatReport(s, days) {
  const section = (title, counts) => ['', title, ...(Object.entries(counts).map(([k, n]) => `  ${k.padEnd(34)} ${String(n).padStart(5)}`)), ...(Object.keys(counts).length ? [] : ['  none'])];
  return [
    `Automatic text drafts for new leads, last ${days} days: ${s.attempts} tried, ${s.drafts_written} written`,
    ...section('What happened to them:', s.outcomes),
    ...section('Held back because:', s.held_back_for),
    ...section('Drafts whose wording needs a look (one draft can count twice):', s.wording),
    ...section('Drafter version:', s.by_version),
    ...section('Model:', s.by_model),
  ].join('\n');
}

async function run({ dbi, argv, now = new Date(), log = console.log }) {
  const args = parseArgs(argv);
  const reviews = await loadReviews(dbi, new Date(now.getTime() - args.days * 86400000));
  const summary = summarize(reviews);
  if (args.out) {
    const file = writeCaseFile(args.out, reviews.map((r) => `${JSON.stringify(caseOf(r))}\n`).join(''));
    console.error(`wrote ${reviews.length} redacted cases to ${file}. Customer text: delete the folder when done`);
  }
  log(args.json ? JSON.stringify(summary, null, 2) : formatReport(summary, args.days));
  return summary;
}

module.exports = { reviewDraft, summarize, caseOf, run };

if (require.main === module) {
  const db = require(server('models/db'));
  run({ dbi: db, argv: process.argv.slice(2) })
    .catch((err) => { console.error(err.message); process.exitCode = 1; })
    .finally(() => db.destroy());
}
