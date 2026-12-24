'use strict';

// Merging two customer records that are both in one email automation (automation_enrollments allows one row per template
// and customer). While either copy is still running the merge refuses: stopping it could swallow a notice, and letting
// it run could send a step twice. When both are finished, the copy that sent last stays, so the "already got this
// lately" windows still hold, and the other copy's sends move onto it, so the customer's history shows them all.

const CODE = 'running_automation_conflict';
const COLUMNS = ['id', 'customer_id', 'template_key', 'status', 'last_sent_at'];
const sentAt = (row) => (row.last_sent_at ? new Date(row.last_sent_at).getTime() : 0);

// Both records' rows -> one { templateKey, winner, loser } for each automation both are in.
function sharedEnrollments(rows, winnerId, loserId) {
  const own = new Map(rows.filter((r) => String(r.customer_id) === String(winnerId)).map((r) => [r.template_key, r]));
  return rows.filter((r) => String(r.customer_id) === String(loserId) && own.has(r.template_key))
    .map((loser) => ({ templateKey: loser.template_key, winner: own.get(loser.template_key), loser }));
}
const isRunning = ({ winner, loser }) => winner.status === 'active' || loser.status === 'active';
// Equal = the kept customer's own.
const split = ({ winner, loser }) => (sentAt(loser) > sentAt(winner) ? { keep: loser, drop: winner } : { keep: winner, drop: loser });

function runningConflict(rows, winnerId, loserId) {
  const running = sharedEnrollments(rows, winnerId, loserId).find(isRunning);
  return running ? {
    code: CODE,
    message: `both records are in the "${running.templateKey}" email automation and one is still running. Merge them after it finishes`,
  } : null;
}

// For dbLevelMergeConflict: the preview and the executor refuse alike.
async function automationMergeConflict(database, winnerId, loserId) {
  const rows = await database('automation_enrollments').whereIn('customer_id', [winnerId, loserId]).select(COLUMNS);
  return runningConflict(Array.isArray(rows) ? rows : [], winnerId, loserId);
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
  // Read again under the row locks: one may have started since the merge checked.
  const conflict = runningConflict(rows, winnerId, loserId);
  if (conflict) throw Object.assign(new Error(conflict.message), { mergeConflictCode: conflict.code });
  const folds = sharedEnrollments(rows, winnerId, loserId).map(split);
  for (const { keep, drop } of folds) {
    await trx('automation_step_sends').where({ enrollment_id: drop.id }).update({ enrollment_id: keep.id });
    await trx('automation_enrollments').where({ id: drop.id }).update({
      customer_id: null,
      metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ merged_into_enrollment: keep.id })]),
      updated_at: trx.fn.now(),
    });
  }
  const moved = await trx('automation_enrollments').where({ customer_id: loserId }).update({ customer_id: winnerId });
  return `moved ${moved}, joined ${folds.length} finished enrollment(s) in the same automation`;
}

module.exports = { repointAutomationEnrollments, automationMergeConflict, predictAutomationFolds, RUNNING_AUTOMATION_CONFLICT: CODE };
