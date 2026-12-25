'use strict';

/**
 * People at each home (home_people): two customer records that are DIFFERENT people at one home, and what the second one
 * is there (owner 2026-12-24). The only reader and writer of that table.
 *
 * A tie is a label. It moves no records and sends nothing, and it never touches a contact, a permission to text, a login
 * or a payer. Readers get a name, a phone, a stage and a role: never the other person's bills, notes or codes.
 *
 * A tie also answers "is this a duplicate?" with no, in the duplicate list's own table (customer_duplicate_dismissals),
 * so the page, the alerts and the nightly merge all leave the pair alone. Removing the tie takes that answer back: the
 * pair is on the page again for a person, and never merges by itself (the same standing as an undone merge).
 *
 * The agent (`source: 'agent'`) never changes what a person set, removed or answered.
 */

const db = require('../models/db');
const { fullName } = require('./admin-alert-names');

const ROLES = {
  owner: 'Owner', tenant: 'Tenant', household: 'Family or household', property_manager: 'Property manager',
  realtor: 'Realtor', lender: 'Lender', past_resident: 'Past resident', other: 'Other',
};
const ANSWER = 'home_tie';
const BY_MERGE = 'merge';

class HomePeopleError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new HomePeopleError(code, message); };

// The time now, not when the transaction began: a change that waited for a merge must read as later than that merge.
const now = (conn) => conn.raw('clock_timestamp()');

const ordered = (a, b) => (a < b ? [a, b] : [b, a]);
const pairRows = (conn, a, b) => conn('home_people').where((q) => q
  .where({ customer_id: a, person_customer_id: b }).orWhere({ customer_id: b, person_customer_id: a }));

// Both records, locked against a merge, in the merge's own order: customer rows by id, then the pair's answer lock.
async function lockPair(trx, a, b) {
  const rows = await trx('customers').whereIn('id', ordered(a, b)).whereNull('deleted_at').orderBy('id').forShare().select('id');
  if (rows.length !== 2) refuse('gone', 'One of these two customers was merged or deleted.');
  await require('./customer-dedupe').acquirePairAdjudicationLock(trx, a, b);
}

const undone = () => require('./customer-dedupe').UNDO_MERGE_DISMISSAL_REASON;

async function answerNotADuplicate(trx, a, b, by) {
  const [first, second] = ordered(a, b);
  // A person's own "not a duplicate" stays as they wrote it.
  await trx('customer_duplicate_dismissals')
    .insert({ customer_id_a: first, customer_id_b: second, reason: ANSWER, created_by: by })
    .onConflict(['customer_id_a', 'customer_id_b']).merge(['reason', 'created_by'])
    .where('customer_duplicate_dismissals.reason', undone());
}

// The home's saved property that is also the other person's address. Two of them = nobody said which, so none.
async function sharedProperty(trx, homeId, personId) {
  const shared = await trx('customer_properties as h').join('customer_properties as p', 'p.address_key', 'h.address_key')
    .where({ 'h.customer_id': homeId, 'h.active': true, 'p.customer_id': personId, 'p.active': true })
    .whereRaw("COALESCE(h.address_key, '') <> ''").distinct('h.id').limit(2);
  return shared.length === 1 ? shared[0].id : null;
}

async function checkAgentMay(trx, a, b, history) {
  if (history.some((row) => row.source === 'person' || row.removed_at)) refuse('person_decided', 'A person already set or removed this.');
  const [first, second] = ordered(a, b);
  const answer = await trx('customer_duplicate_dismissals').where({ customer_id_a: first, customer_id_b: second }).first('reason');
  if (answer && answer.reason !== ANSWER) refuse('person_decided', 'This pair was already answered.');
}

/** Tie `personId` to `homeId`'s home, or change the role of a tie that is there. Returns the live row. */
async function setHomePerson({ homeId, personId, role, source = 'person', setBy, quote = null, evidence = null }, conn = db) {
  if (!Object.hasOwn(ROLES, role)) refuse('bad_role', 'Pick what this person is at the home.');
  if (homeId === personId) refuse('same_record', 'Pick two different customers.');
  return conn.transaction(async (trx) => {
    await lockPair(trx, homeId, personId);
    const history = await pairRows(trx, homeId, personId).orderBy('created_at').forUpdate();
    if (source === 'agent') await checkAgentMay(trx, homeId, personId, history);
    const values = {
      customer_id: homeId, person_customer_id: personId, role, source, set_by: setBy, quote,
      evidence: evidence ? JSON.stringify(evidence) : null, updated_at: now(trx),
    };
    const live = history.find((row) => !row.removed_at);
    // A new role at the same home keeps the address it was tied at, even after the person moved.
    if (live?.customer_id !== homeId || !live.property_id) values.property_id = await sharedProperty(trx, homeId, personId);
    const [row] = live
      ? await trx('home_people').where({ id: live.id }).update(values).returning('*')
      : await trx('home_people').insert(values).returning('*');
    await answerNotADuplicate(trx, homeId, personId, setBy);
    return row;
  });
}

/** Take the tie away. The pair is back on the Duplicates page unless a person had already answered it. */
async function removeHomePerson({ customerId, otherId, removedBy }, conn = db) {
  return conn.transaction(async (trx) => {
    await lockPair(trx, customerId, otherId);
    const removed = await pairRows(trx, customerId, otherId).whereNull('removed_at')
      .update({ removed_at: now(trx), removed_by: removedBy, updated_at: now(trx) });
    if (!removed) refuse('not_tied', 'These two are not tied to one home.');
    const [first, second] = ordered(customerId, otherId);
    await trx('customer_duplicate_dismissals').where({ customer_id_a: first, customer_id_b: second, reason: ANSWER })
      .update({ reason: undone(), created_by: removedBy });
  });
}

const customerCard = (row) => ({ customerId: row.id, name: fullName(row) || '(no name)', phone: row.phone || null, stage: row.pipeline_stage || null });

/**
 * Everyone tied to this customer. `isHome` true: they are a person at THIS customer's home, `role` is theirs. False: this
 * customer is a person at THEIR home, and `role` is this customer's.
 */
async function listHomePeople(customerId, conn = db) {
  const rows = await conn('home_people as h')
    .join('customers as c', (j) => j.on('c.id', '=', conn.raw('CASE WHEN h.customer_id = ? THEN h.person_customer_id ELSE h.customer_id END', [customerId])))
    .leftJoin('customer_properties as p', 'p.id', 'h.property_id')
    .where((q) => q.where('h.customer_id', customerId).orWhere('h.person_customer_id', customerId))
    .whereNull('h.removed_at').whereNull('c.deleted_at').orderBy('h.created_at').orderBy('h.id')
    .select('c.id', 'c.first_name', 'c.last_name', 'c.phone', 'c.pipeline_stage', 'h.customer_id as home_id', 'h.role', 'h.source', 'p.address_line1');
  return rows.map((row) => ({
    ...customerCard(row), isHome: row.home_id === customerId, role: row.role, roleLabel: ROLES[row.role],
    setByAgent: row.source === 'agent', address: row.address_line1 || null,
  }));
}

const other = (row, id) => (row.customer_id === id ? row.person_customer_id : row.customer_id);

// The kept customer's pair with `personId` takes the retired record's standing: tied (no duplicate), or a tie a person took
// away (never merges by itself). A person's own answer stays. Returns what to put back if the merge is undone.
async function carryAnswer(trx, winnerId, personId, reason) {
  const [a, b] = ordered(winnerId, personId);
  const pair = { customer_id_a: a, customer_id_b: b };
  const before = await trx('customer_duplicate_dismissals').where(pair).forUpdate().first('reason', 'created_by');
  const fromTies = [ANSWER, undone()];
  if (before && (!fromTies.includes(before.reason) || before.reason === reason)) return null;
  await trx('customer_duplicate_dismissals').insert({ ...pair, reason, created_by: BY_MERGE })
    .onConflict(['customer_id_a', 'customer_id_b']).merge(['reason', 'created_by']).whereIn('customer_duplicate_dismissals.reason', fromTies);
  return { pair, reason, before: before || null };
}

// A merge ends a tie without touching its updated_at: no person changed it, so no undo reads it as a change.
const endedByMerge = (row) => row.removed_at && row.removed_by === BY_MERGE;
const removedByPerson = (row) => row.removed_at && row.removed_by !== BY_MERGE;

// The one of `open` that stands among all the `ties` between two customers: a person's first. The agent's stands only where
// no person ever took a tie between them away.
const tieThatStands = (open, ties) => open.find((row) => row.source === 'person') || (ties.some(removedByPerson) ? null : open[0]) || null;

/**
 * A merge, before its sweep moves the retired record's rows (customer-dedupe.js). A tie between the two being merged ends,
 * and where both were tied to one person one tie stays (tieThatStands). The record it returns goes in the merge's journal.
 */
async function endTiesBeforeMerge(trx, winnerId, loserId) {
  const both = [winnerId, loserId];
  const rows = await trx('home_people').where((q) => q.whereIn('customer_id', both).orWhereIn('person_customer_id', both)).orderBy('id').forUpdate();
  const pairs = new Map();
  for (const row of rows) {
    const side = [row.customer_id, row.person_customer_id].includes(winnerId) ? winnerId : loserId;
    const personId = other(row, side);
    pairs.set(personId, [...(pairs.get(personId) || []), { ...row, side }]);
  }
  const ended = [];
  const answers = [];
  for (const [personId, ties] of pairs) {
    // The kept customer's own tie before the retired record's.
    const live = ties.filter((row) => !row.removed_at).sort((a, b) => (b.side === winnerId) - (a.side === winnerId));
    const stays = both.includes(personId) ? null : tieThatStands(live, ties);
    ended.push(...live.filter((row) => row !== stays).map(({ id }) => id));
    if (!both.includes(personId)) answers.push(await carryAnswer(trx, winnerId, personId, stays ? ANSWER : undone()));
  }
  if (ended.length) await trx('home_people').whereIn('id', ended).update({ removed_at: now(trx), removed_by: BY_MERGE });
  return { answers: answers.filter(Boolean) };
}

// The live tie between two customers. With none left, the one a merge had ended is live again, unless a person took their
// tie away since.
async function standingTie(trx, ties) {
  const live = ties.find((row) => !row.removed_at);
  if (live) return live;
  const back = tieThatStands(ties.filter((row) => endedByMerge(row) && !ties.some((gone) => removedByPerson(gone) && gone.removed_at > row.updated_at)), ties);
  if (back) await trx('home_people').where({ id: back.id }).update({ removed_at: null, removed_by: null });
  return back;
}

// A home's address never stays on a tie once it is another customer's again.
async function rematchAddress(trx, tie) {
  const home = tie.property_id && await trx('customer_properties').where({ id: tie.property_id }).first('customer_id');
  if (home && home.customer_id !== tie.customer_id) {
    await trx('home_people').where({ id: tie.id }).update({ property_id: await sharedProperty(trx, tie.customer_id, tie.person_customer_id) });
  }
}

/**
 * The merge undone, after its rows moved back. Another merge or undo in between can have changed who a tie names, so what
 * merges wrote about these two is worked out again from the ties themselves, still as a merge's writing so the next undo
 * works it out again too. A person's own answer is never touched.
 */
async function restoreTiesAfterUndo(trx, both, { answers = [] } = {}) {
  await trx('customer_duplicate_dismissals').where({ created_by: BY_MERGE }).where((q) => q.whereIn('customer_id_a', both).orWhereIn('customer_id_b', both)).del();
  const keep = (row) => trx('customer_duplicate_dismissals').insert(row).onConflict(['customer_id_a', 'customer_id_b']).ignore();
  for (const { pair, before } of answers) if (before) await keep({ ...pair, ...before });
  const rows = await trx('home_people').where((q) => q.whereIn('customer_id', both).orWhereIn('person_customer_id', both)).orderBy('created_at').orderBy('id');
  const pairs = new Map();
  for (const row of rows) {
    const key = ordered(row.customer_id, row.person_customer_id).join(':');
    if (row.customer_id !== row.person_customer_id) pairs.set(key, [...(pairs.get(key) || []), row]);
  }
  for (const [key, ties] of pairs) {
    const [a, b] = key.split(':');
    if (await standingTie(trx, ties)) await answerNotADuplicate(trx, a, b, BY_MERGE);
    else if (ties.some(removedByPerson)) await keep({ customer_id_a: a, customer_id_b: b, reason: undone(), created_by: BY_MERGE });
  }
  for (const tie of rows) await rematchAddress(trx, tie);
}

module.exports = { ROLES, ANSWER, HomePeopleError, setHomePerson, removeHomePerson, listHomePeople, endTiesBeforeMerge, restoreTiesAfterUndo };
