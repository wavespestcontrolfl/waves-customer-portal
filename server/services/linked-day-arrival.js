'use strict';

/**
 * Which linked jobs the truck's GPS watches (gps-arrival-detector.js, owner 2026-12-27): one En route tap covers the
 * group, so the home the technician parks at is marked, tapped or not, until the last one is done. Read only.
 */
const { linkedJobsLive, loadDays } = require('./linked-day-jobs');
const { firstStopRunTextLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');

/**
 * Ids of this technician's jobs today that are linked with `currentJobId`; between two jobs (null), of every linked group
 * they have today. Empty with either gate off, and while the current job is not a linked one.
 */
async function linkedIdsToWatch(conn, technicianId, currentJobId = null) {
  if (!technicianId || !linkedJobsLive() || !firstStopRunTextLive()) return [];
  const today = etDateString();
  const jobs = await conn('scheduled_services').where({ technician_id: technicianId, scheduled_date: today })
    .whereNotNull('customer_id').select('id', 'customer_id');
  const customers = [...new Set(jobs.filter((job) => !currentJobId || job.id === currentJobId).map((job) => job.customer_id))]
    .filter((id) => jobs.filter((job) => job.customer_id === id).length > 1);
  const watched = [];
  for (const customerId of customers) {
    const [day] = await loadDays(conn, [today], customerId);
    const ids = jobs.map((job) => job.id).filter((id) => day?.linked.has(id));
    if (ids.length > 1 && (!currentJobId || ids.includes(currentJobId))) watched.push(...ids);
  }
  return watched;
}

module.exports = { linkedIdsToWatch };
