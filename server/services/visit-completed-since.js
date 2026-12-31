'use strict';

const { parseETDateTime } = require('../utils/datetime-et');

// A query condition: the visit (alias s) was marked completed on or after this ET date, whatever day it was scheduled
// for. It reads the status history, not completed_at: closing out an old visit puts the visit's own day in completed_at.
function completedSince(dateEt) {
  const since = parseETDateTime(`${dateEt}T00:00:00`);
  return (q) => q.whereRaw(`EXISTS (SELECT 1 FROM job_status_history h
    WHERE h.job_id = s.id AND h.to_status = 'completed' AND h.transitioned_at >= ?)`, [since]);
}

module.exports = { completedSince };
