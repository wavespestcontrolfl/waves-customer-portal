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
 * An answer (linked_day_choices) belongs to its job, not to a screen, so any move carries it: an Unlink always holds. Any
 * other answer is about the jobs it was given with. It holds on its own day, and on another day while a job that the
 * same tap linked is there too.
 */
const { partitionSameDrivewayStops, shareRequiredIdentity } = require('./same-driveway-siblings');

const idOf = (job) => String(job.id);

/**
 * Sets each job's `choice` (invoice) and `visitChoice` (visit) from its saved row: true, false or null = no answer.
 * `jobs`: one customer's day, with said_invoice, said_visit, said_at and said_here (given for this day) from the read.
 */
function applyAnswers(jobs) {
  const sameTap = (job, answer) => Boolean(job.said_at) && jobs.some((other) => other !== job && other[answer] === true
    && other.said_at && new Date(other.said_at).getTime() === new Date(job.said_at).getTime());
  const said = (job, answer) => (job.said_here || sameTap(job, answer) ? job[answer] ?? null : null);
  for (const job of jobs) {
    const unlinked = job.said_visit === false;
    job.choice = unlinked ? false : said(job, 'said_invoice');
    job.visitChoice = unlinked ? false : said(job, 'said_visit');
  }
}

/** Pure: the day's visits of two or more jobs, each a Set of ids. `onInvoice`: the ids that share one invoice. */
function visitsOf(jobs, onInvoice) {
  const free = jobs.filter((job) => job.visitChoice !== false);
  let groups = partitionSameDrivewayStops(free).map((bucket) => new Set(bucket.map(idOf)));
  const join = (members) => {
    const touched = groups.filter((group) => members.some((job) => group.has(idOf(job))));
    groups = [...groups.filter((group) => !touched.includes(group)), new Set(touched.flatMap((group) => [...group]))];
  };
  const billed = free.filter((job) => onInvoice.has(idOf(job)) && !job.visit_id);
  for (const job of billed) join(billed.filter((other) => other === job || shareRequiredIdentity(job, other)));
  join(free.filter((job) => job.visitChoice === true));
  return groups.filter((group) => group.size > 1);
}

/** The jobs of the visit `id` is in, itself included, or null when it goes alone. */
const visitWith = (day, id) => day?.visits.find((visit) => visit.has(String(id))) || null;

module.exports = { applyAnswers, visitsOf, visitWith };
