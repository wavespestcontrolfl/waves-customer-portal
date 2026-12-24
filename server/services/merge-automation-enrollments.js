'use strict';

// Merging two customer records that are both in the same email automation (automation_enrollments allows one row per
// template and customer). One enrollment stays on the kept customer exactly as it is: nothing restarts, and no step
// that either record already got is sent again. The other is taken off the customer, stopped, and kept for its send
// history (deleting it would delete its automation_step_sends too).

const sentAt = (row) => (row.last_sent_at ? new Date(row.last_sent_at).getTime() : 0);
// A stopped sequence stays stopped: the person already got it, or it was cancelled. One that failed before anything
// went out stops nothing.
const stopsTheOther = (row) => row.status !== 'active' && (row.status !== 'failed' || sentAt(row) > 0);

// The enrollment to keep. Equal on every count = the kept customer's own.
function enrollmentToKeep(winnerRow, loserRow) {
  const rank = (row) => [stopsTheOther(row) ? 1 : 0, row.status === 'active' ? 1 : 0,
    row.status === 'active' ? Number(row.current_step) || 0 : 0, sentAt(row)];
  const [w, l] = [rank(winnerRow), rank(loserRow)];
  const i = w.findIndex((value, n) => value !== l[n]);
  return i === -1 || w[i] > l[i] ? winnerRow : loserRow;
}

async function detach(trx, row, keptId) {
  const stop = row.status === 'active' ? { status: 'cancelled', next_send_at: null, completed_at: trx.fn.now() } : {};
  await trx('automation_enrollments').where({ id: row.id }).update({
    ...stop,
    customer_id: null,
    metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb",
      [JSON.stringify({ merged_into_enrollment: keptId, ...(stop.status ? { cancel_reason: 'customer_merged' } : {}) })]),
    updated_at: trx.fn.now(),
  });
}

// UNIQUE_COLLISION_HANDLERS entry (customer-dedupe.js): moves every enrollment of the retired record.
async function repointAutomationEnrollments(trx, _table, _column, winnerId, loserId) {
  const rows = await trx('automation_enrollments').whereIn('customer_id', [winnerId, loserId]).orderBy('id').forUpdate();
  const own = new Map(rows.filter((r) => r.customer_id === winnerId).map((r) => [r.template_key, r]));
  const moving = rows.filter((r) => r.customer_id === loserId);
  let detached = 0;
  for (const row of moving) {
    const winnerRow = own.get(row.template_key);
    const keep = winnerRow ? enrollmentToKeep(winnerRow, row) : row;
    if (winnerRow) {
      await detach(trx, keep === row ? winnerRow : row, keep.id);
      detached += 1;
    }
    if (keep === row) await trx('automation_enrollments').where({ id: row.id }).update({ customer_id: winnerId });
  }
  return `handled ${moving.length}, stopped or detached ${detached} second enrollment(s) in the same automation`;
}

module.exports = { repointAutomationEnrollments };
