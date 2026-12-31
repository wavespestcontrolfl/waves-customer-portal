'use strict';

/**
 * Which of a customer's jobs that day are ONE VISIT (owner 2026-12-30: "if they're linked, shouldn't they be canceled
 * together?"). The one answer to "who goes with this job". linked-day-jobs.js loadDays puts it on each day as `visits`.
 *
 *  - Linked by itself: same customer, home (a saved one), technician and day, starting within two hours
 *    (same-driveway-siblings.js), or sharing one invoice at that home. Prepaid, other-payer, commercial and invoiced jobs too.
 *  - Linked by the office's own Link, whatever the home, technician or hour. Two homes are never one visit without it.
 *  - Unlink takes that one job out of its visit and off the shared invoice.
 *
 * This is not the shared invoice: who shares one stays with linkedSet() and its own rules. Each job keeps its own record.
 *
 * The answers (linked_day_choices) belong to the job, not to a screen, so any move carries them. An Unlink always holds, and
 * a hand-made visit holds wherever two of its jobs are on one day. The job's place on the shared invoice was said about the
 * jobs of that day: it holds on that day, and on another one while a job that the same tap put on the invoice is there too.
 * What a close-out saved by itself (nobody's name on it) holds on its own day only.
 */
const { partitionSameDrivewayStops, shareRequiredIdentity } = require('./same-driveway-siblings');

const idOf = (job) => String(job.id);

/**
 * Sets each job's `choice`, the office's answer about the invoice: true, false or null = none. `jobs`: one customer's day,
 * with said_invoice, said_by, said_at and said_here (given for this day) from the read.
 */
function applyInvoiceAnswers(jobs) {
  const tapOf = (job) => (job.said_by ? `${job.said_by}|${new Date(job.said_at).getTime()}` : null);
  const sameTap = (job) => Boolean(tapOf(job)) && jobs.some((other) => other !== job && other.said_invoice === true && tapOf(other) === tapOf(job));
  for (const job of jobs) {
    const said = job.said_here || sameTap(job) ? job.said_invoice ?? null : null;
    job.choice = job.unlinked ? false : said;
  }
}

/** Pure: the day's visits of two or more jobs, each a Set of ids. `onInvoice`: the ids that share one invoice. */
function visitsOf(jobs, onInvoice) {
  const free = jobs.filter((job) => !job.unlinked);
  let groups = partitionSameDrivewayStops(free).map((bucket) => new Set(bucket.map(idOf)));
  const join = (members) => {
    const touched = groups.filter((group) => members.some((job) => group.has(idOf(job))));
    groups = [...groups.filter((group) => !touched.includes(group)), new Set(touched.flatMap((group) => [...group]))];
  };
  const billed = free.filter((job) => onInvoice.has(idOf(job)) && !job.visit_id);
  for (const job of billed) join(billed.filter((other) => other === job || shareRequiredIdentity(job, other)));
  for (const job of free.filter((one) => one.visit_group)) join(free.filter((other) => other.visit_group === job.visit_group));
  return groups.filter((group) => group.size > 1);
}

/** The jobs of the visit `id` is in, itself included, or null when it goes alone. */
const visitWith = (day, id) => day?.visits.find((visit) => visit.has(String(id))) || null;

module.exports = { applyInvoiceAnswers, visitsOf, visitWith };
