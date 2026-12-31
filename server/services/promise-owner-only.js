/**
 * Money, damage or a complaint: due in one day, and only the owner clears it (owner 2026-12-30). Nothing closes one by
 * itself, and a technician's "done" at a visit leaves a note instead. Only promises with no finish line of their own are
 * read here ("other" and a technician follow-up): a quote is kept by the quote, a call back by the call, a visit by the visit.
 * One definition, in SQL, over a call_commitments alias. No question mark in it: knex would read one as a binding.
 */
const WORDS = ['refund\\w*', 'reimburs\\w*', 'compensat\\w*', 'money back', 'credit(s|ed)*', 'over(paid|pay\\w*|charg\\w*)', 'waves will pay', 'damag\\w*', 'complain\\w*'];

const saysSoSql = (cc) => `replace(lower(${cc}.description), 'credit card', 'card') ~ '\\y(${WORDS.join('|')})\\y'`;
const complaintCallSql = (cc) => `EXISTS (SELECT 1 FROM call_log owner_call WHERE owner_call.id = ${cc}.call_log_id AND owner_call.disposition = 'complaint_escalated')`;
const ownerOnlySql = (cc = 'cc') => `(${cc}.party = 'waves' AND ${cc}.call_log_id IS NOT NULL AND ${cc}.kind IN ('other', 'technician_follow_up') AND (${saysSoSql(cc)} OR ${complaintCallSql(cc)}))`;

// Moving it to a new day and confirming it stay open to the office.
const CLEARS = new Set(['fulfill', 'dismiss', 'edit']);

const isOwnerOnly = async (conn, id) => Boolean(await conn('call_commitments as cc').where('cc.id', id).whereRaw(ownerOnlySql('cc')).first('cc.id'));

async function refuseUnlessOwner(conn, id, { action, moved = false, owner }) {
  if (owner || moved || !CLEARS.has(action) || !await isOwnerOnly(conn, id)) return;
  throw Object.assign(new Error('Only Adam can clear this promise'), { status: 403 });
}

module.exports = { ownerOnlySql, isOwnerOnly, refuseUnlessOwner };
