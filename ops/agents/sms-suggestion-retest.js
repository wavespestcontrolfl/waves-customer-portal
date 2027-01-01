#!/usr/bin/env node
// READ-ONLY (live model calls: spends money only with --run)
//
// sms-suggestion-retest.js: writes the Suggested reply again, with this checkout's instructions, for real texts that already have a
// practice draft (message_drafts, drafter house_voice: the customer's text and the facts as they stood that day), so old and new can be
// read side by side. Owner 2027-01-01 "go ahead and fix all 5". Nothing is sent and nothing is stored.
//
//   railway run --service Postgres -- railway run --service waves-customer-portal \
//     node ops/agents/sms-suggestion-retest.js [--days=30] [--until=<ISO time>] [--texts=80] [--run]
//
// Without --run it calls no model and only counts. A text costs at most three drafts and three fact checks, about 11 cents at the
// December 2026 prices, so 80 texts (the most it takes) stay under $9. Names, numbers, addresses, links and invoice numbers are masked in what it prints.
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

const path = require('path');

const server = (relative) => path.join(__dirname, '..', '..', 'server', relative);
const MAX_TEXTS = 80;
const AT_ONCE = 6;

function parseArgs(argv) {
  const value = (name, fallback) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
  const days = Number(value('days', 30));
  const texts = Number(value('texts', MAX_TEXTS));
  const until = new Date(value('until', new Date().toISOString()));
  if (!(Number.isInteger(days) && days >= 1 && days <= 60)) throw new Error('--days must be a whole number from 1 to 60');
  if (!(Number.isInteger(texts) && texts >= 1 && texts <= MAX_TEXTS)) throw new Error(`--texts must be a whole number from 1 to ${MAX_TEXTS}`);
  if (Number.isNaN(until.getTime())) throw new Error('--until must be a time');
  return { days, texts, until, run: argv.includes('--run') };
}

/** The practice drafts staff would have seen: written, passed the fact check, with their facts on file. */
async function loadDrafts(dbi, { days, until }) {
  const rows = await dbi('message_drafts as m').leftJoin('customers as c', 'c.id', 'm.customer_id')
    .where({ 'm.status': 'shadow', 'm.drafter': 'house_voice' })
    .where('m.created_at', '<=', until)
    .where('m.created_at', '>', new Date(until.getTime() - days * 24 * 60 * 60 * 1000))
    .whereRaw("TRIM(COALESCE(m.facts_block, '')) <> '' AND TRIM(COALESCE(m.draft_response, '')) <> ''")
    .whereRaw("m.intended_actions->'verify'->>'converged' = 'true'")
    .orderBy('m.created_at', 'desc').orderBy('m.id')
    .select('m.id', 'm.intent', 'm.inbound_message', 'm.draft_response', 'm.facts_block', 'm.created_at', 'c.first_name', 'c.last_name');
  return rows;
}

// Our texts carry links without https://, and a link opens the customer's page with no sign-in. A code is a document number, a token or a key.
const LINK_RE = /\b(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S+/gi;
const CODE_RE = /\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{8,}/gi;

// Our last text before this one, from the thread in the facts of that day: a "Yes" that answers our question is drafted, never skipped.
function lastFromUs(factsBlock) {
  const thread = factsBlock.split(/^RECENT SMS THREAD:$/m).pop();
  const ours = thread.split(/^(?=\[(?:CUSTOMER|WAVES)\] )/m).filter((line) => line.startsWith('[WAVES] ')).pop();
  return ours ? [{ direction: 'outbound', body: ours.slice('[WAVES] '.length).trim() }] : [];
}

/** What the live lane does before any paid draft: a closer is skipped, and the word list leaves some texts to a person. */
function splitByRule(rows, { noReplyNeeded, needsPerson, route }) {
  const outcome = (row) => {
    if (needsPerson(row.inbound_message)) return 'person';
    return noReplyNeeded(route(row.inbound_message, { customer: {} }).decision, lastFromUs(row.facts_block), row.inbound_message) ? 'skipped' : 'draft';
  };
  const labelled = rows.map((row) => ({ row, outcome: outcome(row) }));
  return (name) => labelled.filter((r) => r.outcome === name).map((r) => r.row);
}

async function redraft(row, generate) {
  const { parsed, passes, converged } = await generate({
    inboundMessage: row.inbound_message,
    intent: { intent: row.intent },
    schedulingIntent: require(server('services/sms-intent')).hasSchedulingIntent(row.inbound_message),
    factsBlock: row.facts_block,
    bankAt: row.created_at,
    laneId: 'sealed_eval',
  });
  if (!parsed || !converged) return { result: 'failed its checks', passes };
  return { result: parsed.reply ? 'reply' : 'left to a person', reply: parsed.reply, missing: parsed.missing_info, passes };
}

async function redraftAll(rows, generate, log) {
  const redact = (text, row) => require(server('services/eval/waves-ai-replay')).redactCorpusText(text || '', { customer: row }).replace(LINK_RE, '[link]').replace(CODE_RE, '[code]');
  const queue = [...rows];
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      const out = await redraft(row, generate).catch((err) => ({ result: `error: ${err.message}` }));
      log(`RETEST ${JSON.stringify({ id: row.id, text: redact(row.inbound_message, row), old: redact(row.draft_response, row), ...out, reply: redact(out.reply, row), missing: redact(out.missing, row) })}`);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
}

async function run({ dbi, argv, generate, log = console.log }) {
  const args = parseArgs(argv);
  const agent = require(server('services/estimate-conversion-agent'));
  const pick = splitByRule(await loadDrafts(dbi, args), { ...agent._test, route: agent.routeEstimateOrCustomerReply });
  const toDraft = pick('draft').slice(0, args.texts);
  log(`RETEST ${JSON.stringify({ skipped: pick('skipped').length, left_by_word_list: pick('person').length, to_draft: toDraft.length, not_taken: pick('draft').length - toDraft.length })}`);
  if (args.run) await redraftAll(toDraft, generate, log);
}

module.exports = { run };

if (require.main === module) {
  const db = require(server('models/db'));
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const { generateGroundedDraft } = require(server('services/sms-shadow-drafter'));
  run({ dbi: db, argv: process.argv.slice(2), generate: (input) => generateGroundedDraft({ client, ...input }) })
    .catch((err) => { console.error(err.message); process.exitCode = 1; })
    .finally(() => db.destroy());
}
