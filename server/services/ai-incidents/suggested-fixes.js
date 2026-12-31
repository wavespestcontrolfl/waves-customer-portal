'use strict';

/**
 * Suggested fixes for mistakes the AI keeps making (owner 2026-12-30, replacing "no Agents UI" of 2026-10-02). The Sunday
 * proposer names a repeated mistake (fix-proposals.js). A Claude chat writes the fix in a pull request, tests it on the old
 * mistakes and saves it here in plain words. The owner approves or drops it in Agents, Waiting. Nothing here calls a model,
 * and a yes merges nothing by itself: a chat reads it with list_fixes and ships that exact commit.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { OPEN_STATUSES, transitionProposal } = require('./fix-proposals');

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const COMMIT = /^[0-9a-f]{40}$/;
const text = (value, max) => (typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : null);
const count = (value, most) => Number.isInteger(value) && value >= 0 && value <= most;
const waits = (conn) => conn('ai_fix_proposals').where({ status: 'pr_open' }).whereNotNull('suggestion').whereNull('owner_answer');
const keyOf = (row) => `fix:${row.id}:${row.suggestion.commit}`;

/** The ones waiting on the owner, as rows of the board. */
async function waiting(conn = db) {
  const rows = await waits(conn).orderBy('created_at').select('id', 'evidence_count', 'suggestion');
  return rows.map((row) => ({
    key: keyOf(row), kind: 'fix', title: row.suggestion.title, fact: `${row.evidence_count} mistakes`, from: row.suggestion.from, to: row.suggestion.to,
    rows: [{ label: 'Old mistakes it now gets right', value: `${row.suggestion.right} of ${row.suggestion.tested}` }],
  }));
}

const anyWaits = async (conn = db) => Boolean(await waits(conn).first('id'));

/** His tap, on exactly the commit he was shown. False when that one is not open anymore. */
async function answer(technicianId, { key, answer: said }, conn = db) {
  const [, id, commit] = String(key).split(':');
  if (!['yes', 'no'].includes(said) || !UUID.test(id) || !COMMIT.test(commit)) return false;
  return conn.transaction(async (trx) => {
    const saved = await waits(trx).where({ id }).whereRaw("suggestion->>'commit' = ?", [commit]).update({ owner_answer: said, owner_answered_at: new Date() });
    if (saved && said === 'no') await transitionProposal({ dbi: trx, id, to: 'dismissed', by: technicianId });
    return saved > 0;
  });
}

async function listFixes(_actor, _input, conn = db) {
  const rows = await conn('ai_fix_proposals').whereIn('status', OPEN_STATUSES).orderBy('created_at')
    .select('id', 'area', 'surface', 'failure_mode', 'status', 'evidence_count', 'dev_incident_keys', 'proposal', 'pr_number', 'suggestion', 'owner_answer');
  return { fixes: rows, next: 'owner_answer "yes" means the owner approved suggestion.commit of suggestion.pr_number and nothing newer.' };
}

const wrong = (error) => ({ error, code: 'invalid_input' });

function readSuggestion({ title, from, to, tested, right, pr_number: pr, commit }) {
  const said = { title: text(title, 90), from: text(from, 120), to: text(to, 120) };
  if (!said.title || !said.from || !said.to) return wrong('Give title (a question, 90 characters), from and to (120 each) in words the owner would say.');
  if (!count(tested, 1000) || !tested || !count(right, tested)) return wrong('tested is how many old mistakes you ran the fix on (at least 1), right how many it now gets right.');
  if (!count(pr, 1e7) || !pr || !COMMIT.test(String(commit))) return wrong('Give pr_number and commit, the full id of the commit you tested.');
  return { ...said, tested, right, pr_number: pr, commit };
}

async function suggestFix(actor, { id, ...input }, conn = db) {
  const suggestion = readSuggestion(input);
  if (suggestion.error) return suggestion;
  const row = UUID.test(String(id)) && await conn('ai_fix_proposals').where({ id }).whereIn('status', OPEN_STATUSES).first('id', 'status');
  if (!row) return { error: 'There is no open fix with that id. Use list_fixes.', code: 'not_found' };
  try {
    await conn.transaction(async (trx) => {
      await transitionProposal({ dbi: trx, id, to: 'pr_open', fields: { pr_number: suggestion.pr_number }, by: 'claude:suggest_fix' });
      await trx('ai_fix_proposals').where({ id }).update({ suggestion: JSON.stringify(suggestion), owner_answer: null, owner_answered_at: null });
    });
  } catch (err) {
    logger.warn(`[suggested-fixes] not saved: ${err.code || err.name}`);
    return { error: 'That was not saved. Read list_fixes again.', code: 'not_saved' };
  }
  // Loaded here: the bell reads this file to know what still waits.
  await require('../intelligence-bar/approvals-bell').ring(actor.id, `fix:${id}:${suggestion.commit}`);
  return { saved: true, next: 'It waits for the owner under Agents. Merge nothing until list_fixes says owner_answer "yes" for this commit.' };
}

async function fixShipped(_actor, { id }, conn = db) {
  // Held while it is marked, so a newer suggestion cannot take this one's yes.
  const shipped = UUID.test(String(id)) && await conn.transaction(async (trx) => {
    const row = await trx('ai_fix_proposals').where({ id, status: 'pr_open', owner_answer: 'yes' }).forUpdate().first('suggestion');
    if (!row) return false;
    const { commit } = row.suggestion;
    await transitionProposal({ dbi: trx, id, to: 'shipped', fields: { reviewed_commit: commit, shipped_version: commit.slice(0, 12) }, by: 'claude:fix_shipped' });
    return true;
  });
  return shipped ? { saved: true } : { error: 'The owner has not approved an open fix with that id. Use list_fixes.', code: 'not_found' };
}

const input = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS = [
  {
    name: 'list_fixes',
    description: 'Mistakes the AI keeps making that have no shipped fix yet: what goes wrong, how often, the records to look at, and what the owner said to a suggested fix.',
    inputSchema: input({}, []),
    run: listFixes,
  },
  {
    name: 'suggest_fix',
    description: 'Show the owner a fix for one of list_fixes, after you built it in a pull request and tested it on the old mistakes. He approves or drops it in the portal under Agents. Changes nothing else.',
    inputSchema: input({
      id: { type: 'string', description: 'The id from list_fixes.' },
      title: { type: 'string', maxLength: 90, description: 'The change as a question, such as "Stop making a second lead for one caller?" No names or numbers of customers.' },
      from: { type: 'string', maxLength: 120, description: 'What happens now, in his words.' },
      to: { type: 'string', maxLength: 120, description: 'What will happen instead.' },
      tested: { type: 'integer', description: 'How many old mistakes you ran the fix on.' },
      right: { type: 'integer', description: 'How many of them it now gets right.' },
      pr_number: { type: 'integer' },
      commit: { type: 'string', description: 'The full id of the commit you tested.' },
    }, ['id', 'title', 'from', 'to', 'tested', 'right', 'pr_number', 'commit']),
    run: suggestFix,
  },
  {
    name: 'fix_shipped',
    description: 'Say that a fix the owner approved is merged and live, so the same mistake is counted afresh from here. Only after live-check says LIVE.',
    inputSchema: input({ id: { type: 'string', description: 'The id from list_fixes.' } }, ['id']),
    run: fixShipped,
  },
];

module.exports = { waiting, anyWaits, answer, listFixes, suggestFix, fixShipped, TOOLS };
