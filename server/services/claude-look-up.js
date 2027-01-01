'use strict';

/**
 * One search for a Claude chat, so that looking costs less than guessing (owner 2027-01-01: "no guessing", "if stuff's already in the
 * portal ... they should be looking this up").
 *
 * look_up takes the owner's question and names the look-ups and screens that hold the answer: the bar's own ranking (action-registry.js)
 * over its look-ups, and find_admin_reads over the screens. report_missing_fact saves what the portal does not hold as a quiet gap row
 * (agent-gap-reports.js), which the nightly job works off (docs/claude-jobs/facts-nightly.md). proof_count keeps how many figures and
 * guesses a chat's answers had without a look-up behind them; scripts/agent-proof-check.js sends it when a turn ends.
 * None of them changes a business record.
 */
const db = require('../models/db');
const ActionRegistry = require('./intelligence-bar/action-registry');
const { NOT_FOR_CLAUDE, areasFor } = require('./claude-access-areas');
const { writeGapRows } = require('./agent-gap-reports');
const { recordToolEvent } = require('./intelligence-bar/tool-events');

const SCOPE = Object.freeze({ role: 'admin', context: 'platform', fullAccess: true });
const SHOWN = 6;
const SOURCE = 'claude-proof';
const DAYS = 14;
const MAX_QUOTES = 3;
// Words of a question that say nothing about where its answer is. The ranking drops the commonest ones itself.
const FILLER = new Set('much many who when where which why did does was were been now right still our ours us the there any about into per tell know say says size long big'.split(' '));

const plainWords = (text) => String(text).toLowerCase().replace(/['’]s\b/g, '').match(/[a-z0-9]+/g) || [];
// "trucks" also finds "truck", and "invoice" finds "invoices".
const bothForms = (word) => (word.length < 4 ? [word] : [word, word.endsWith('s') ? word.slice(0, -1) : `${word}s`]);

/** The question as the ranking should see it. All filler: the question as it was. */
function searchWords(question) {
  const words = plainWords(question).filter((word) => !FILLER.has(word));
  return (words.length ? words : plainWords(question)).flatMap(bothForms).join(' ');
}

const usable = (actor) => (action) => action.kind === 'read' && action.approval === null && !NOT_FOR_CLAUDE.has(action.id)
  && !areasFor(action).some((area) => actor.areasOff.includes(area));

async function lookUp(actor, { question }) {
  const query = searchWords(question);
  const tools = query ? ActionRegistry.rankCapabilities({ query }, SCOPE).filter(usable(actor)).slice(0, SHOWN) : [];
  const screens = query ? await ActionRegistry.execute('find_admin_reads', { query: query.slice(0, 200) }, { role: 'admin', context: 'platform', actionContext: { isAdmin: true, fullAccess: true } }) : {};
  return {
    look_ups: tools.map(({ id, definition }) => ({ tool: id, about: definition.description, takes: definition.input_schema })),
    screens: (screens.matches || []).slice(0, SHOWN).map(({ endpoint, params, query_keys: queryKeys }) => ({ endpoint, params, query_keys: queryKeys })),
    next: 'Call the look-up that fits, best first; read_admin_data reads a screen. Look in notes and specs too. Not there after that: report_missing_fact, and tell the owner it is not in the portal. Never fill it in with a guess.',
  };
}

async function reportMissing(actor, { fact, looked_in: lookedIn }) {
  const [saved] = await writeGapRows([{ source: 'claude', kind: 'missing_capability', summary: fact, attempted: lookedIn }], db, { quiet: true });
  return saved ? { saved: true, gap_id: saved.id, times_seen: saved.occurrences } : { error: 'That was not saved.', code: 'not_saved' };
}

const COUNTS = ['figures', 'unproven', 'guesses'];

async function proofTotals() {
  const rows = await db('tool_health_events').where({ source: SOURCE }).where('created_at', '>', db.raw('now() - make_interval(days => ?)', [DAYS]))
    .orderBy('created_at', 'desc').select('metadata', 'created_at');
  const total = (key) => rows.reduce((sum, { metadata }) => sum + (Number(metadata?.[key]) || 0), 0);
  return {
    days: DAYS, answers: rows.length, ...Object.fromEntries(COUNTS.map((key) => [key, total(key)])),
    not_proven: rows.filter(({ metadata }) => metadata?.quotes?.length).slice(0, 40).map(({ metadata, created_at: at }) => ({ at, quotes: metadata.quotes })),
  };
}

async function proofCount(actor, { counts, quotes = [] }) {
  if (!counts) return proofTotals();
  recordToolEvent({ source: SOURCE, context: 'claude', toolName: 'proof_count', success: true, metadata: { ...counts, quotes } });
  return { saved: true };
}

const input = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS = [
  {
    name: 'look_up',
    description: 'Start here for any question about the business: give the question in plain words, and it names the look-ups and screens that hold the answer. Use it before you tell the owner a figure, a date or a fact, and before you ask him for one. Name the kind of record, not the customer.',
    inputSchema: input({ question: { type: 'string', minLength: 2, maxLength: 200, description: 'Such as "what size is the van\'s gas tank".' } }, ['question']),
    run: lookUp,
  },
  {
    name: 'report_missing_fact',
    description: 'Save a fact you looked for and the portal does not hold, or holds only where no search finds it. A nightly job adds it or fixes the search. Call it after look_up and the look-ups it named. No customer names.',
    inputSchema: input({
      fact: { type: 'string', minLength: 4, maxLength: 200, description: 'The fact, such as "gas tank size of the second van".' },
      looked_in: { type: 'string', minLength: 2, maxLength: 200, description: 'The look-ups and screens you tried.' },
    }, ['fact', 'looked_in']),
    run: reportMissing,
  },
  {
    name: 'proof_count',
    description: `How often chats gave the owner a figure or a guess with no look-up behind it, over the last ${DAYS} days, with the sentences. With counts it saves one answer's numbers: a script does that when a turn ends, never you.`,
    inputSchema: input({
      counts: input(Object.fromEntries(COUNTS.map((key) => [key, { type: 'integer', minimum: 0, maximum: 1000 }])), COUNTS),
      quotes: { type: 'array', maxItems: MAX_QUOTES, items: { type: 'string', maxLength: 200 } },
    }, []),
    run: proofCount,
  },
];

module.exports = { TOOLS, searchWords };
