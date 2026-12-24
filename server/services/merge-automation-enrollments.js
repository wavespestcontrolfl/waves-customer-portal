'use strict';

// Merging two customer records that are both in one email automation (automation_enrollments allows one row per template
// and customer). When both copies finished and sent, the one that sent last stays with the later start date, so the
// "already got this lately" windows still hold (automation-enroll.js), and the other copy's sends move onto it, so the
// customer's history shows them all. Anything else refuses the merge: ending a running copy could swallow a notice,
// letting it run could send a step twice, and a copy that failed or was cancelled is what later enrollments go by.

const CODE = 'automation_enrollment_conflict';
const COLUMNS = ['id', 'customer_id', 'template_key', 'status', 'enrolled_at', 'last_sent_at'];
const time = (value) => new Date(value || 0).getTime();

// Both records' rows -> one { templateKey, winner, loser } for each automation both are in.
function sharedEnrollments(rows, winnerId, loserId) {
  const own = new Map(rows.filter((r) => String(r.customer_id) === String(winnerId)).map((r) => [r.template_key, r]));
  return rows.filter((r) => String(r.customer_id) === String(loserId) && own.has(r.template_key))
    .map((loser) => ({ templateKey: loser.template_key, winner: own.get(loser.template_key), loser }));
}
const finished = (row) => row.status === 'completed' && !!row.last_sent_at;
// Equal = the kept customer's own.
const split = ({ winner, loser }) => (time(loser.last_sent_at) > time(winner.last_sent_at) ? { keep: loser, drop: winner } : { keep: winner, drop: loser });

function unfinishedConflict(rows, winnerId, loserId) {
  const open = sharedEnrollments(rows, winnerId, loserId).find(({ winner, loser }) => !finished(winner) || !finished(loser));
  return open ? {
    code: CODE,
    message: `both records are in the "${open.templateKey}" email automation and one of them has not finished it, so they cannot be merged now`,
  } : null;
}

// For dbLevelMergeConflict: the preview and the executor refuse alike.
async function automationMergeConflict(database, winnerId, loserId) {
  const rows = await database('automation_enrollments').whereIn('customer_id', [winnerId, loserId]).select(COLUMNS);
  return unfinishedConflict(Array.isArray(rows) ? rows : [], winnerId, loserId);
}

// For the merge preview: which enrollment stays and which is taken off, by the executor's own choice.
async function predictAutomationFolds(read, winnerId, loserId, details) {
  const rows = await read('automation_enrollments', COLUMNS);
  const folds = sharedEnrollments(Array.isArray(rows) ? rows : [], winnerId, loserId).map(split)
    .map(({ keep, drop }) => ({ automation: keep.template_key, kept_enrollment_id: String(keep.id), detached_enrollment_id: String(drop.id) }))
    .sort((a, b) => a.automation.localeCompare(b.automation));
  if (folds.length) details.automation_enrollments = { summary: 'both records finished the same email automation: one enrollment is kept with the sends of both', enrollments: folds };
}

// UNIQUE_COLLISION_HANDLERS entry (customer-dedupe.js): moves every enrollment of the retired record.
async function repointAutomationEnrollments(trx, _table, _column, winnerId, loserId) {
  const rows = await trx('automation_enrollments').whereIn('customer_id', [winnerId, loserId]).orderBy('id').forUpdate().select(COLUMNS);
  // Read again under the row locks: one may have restarted since the merge checked.
  const conflict = unfinishedConflict(rows, winnerId, loserId);
  if (conflict) throw Object.assign(new Error(conflict.message), { mergeConflictCode: conflict.code });
  const folds = sharedEnrollments(rows, winnerId, loserId).map(split);
  for (const { keep, drop } of folds) {
    await trx('automation_step_sends').where({ enrollment_id: drop.id }).update({ enrollment_id: keep.id });
    if (time(drop.enrolled_at) > time(keep.enrolled_at)) await trx('automation_enrollments').where({ id: keep.id }).update({ enrolled_at: drop.enrolled_at });
    await trx('automation_enrollments').where({ id: drop.id }).update({
      customer_id: null,
      metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ merged_into_enrollment: keep.id })]),
      updated_at: trx.fn.now(),
    });
  }
  const moved = await trx('automation_enrollments').where({ customer_id: loserId }).update({ customer_id: winnerId });
  return `moved ${moved}, joined ${folds.length} finished enrollment(s) in the same automation`;
}

module.exports = { repointAutomationEnrollments, automationMergeConflict, predictAutomationFolds };
