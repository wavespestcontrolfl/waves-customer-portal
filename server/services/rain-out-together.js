'use strict';

/**
 * One text for linked jobs the rain mover moved (owner 2026-12-30: one text naming both). GATE_LINKED_VISITS_TOGETHER.
 *
 * rain-out-batch.js moves one job at a time, each under its own claim. A customer's moved jobs wait here until the last of
 * them had its turn. Those that are one visit where they landed get one text, about the first arrival; every other job its own.
 *  - Sent now: the first job sends it under a key of its own (`noticeKey`), saved on every claim first, so a retry after a
 *    crash sees that all of them were told.
 *  - Held until 7:30: each job still queues its own text. The first one's names them all and goes out that way only while all
 *    of them are where the customer is told; the others then stay unsent. If one changed overnight, each sends its own.
 */
const logger = require('./logger');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');

const SAME_ARRIVAL_MIN = 120;
// The first job's held text leaves before the others ask whether it did.
const AFTER_FIRST_MS = 2 * 60 * 1000;
const TOLD = ['queued', 'accepted', 'sent', 'delivered'];
const PENDING = ['scheduled', 'sending'];
const same = (a, b) => String(a) === String(b);
const clock = (value) => String(value || '').slice(0, 5);
const startOf = ({ moved }) => Number(clock(moved.newWindow.start).slice(0, 2)) * 60 + Number(clock(moved.newWindow.start).slice(3));
const membersOf = (visit) => visit.map(({ id, job, moved }) => ({ id, customer_id: job.customer_id, date: moved.newDate, start: clock(moved.newWindow.start) }));
const standsAt = (row, { date, start }) => dateOnlyString(row.scheduled_date) === date && clock(row.window_start) === start;

/** The moved jobs as the texts to send: [[first, ...others]], in time order. */
async function visitsOf(entries, { conn, loadLinkedFn }) {
  let rest = [...entries].sort((a, b) => a.moved.newDate.localeCompare(b.moved.newDate) || startOf(a) - startOf(b));
  const visits = [];
  while (rest.length) {
    const [first, ...others] = rest;
    const linked = !others.length ? [] : await loadLinkedFn(conn, first.id).catch((err) => {
      logger.warn(`[rain-out-together] linked jobs of ${first.id} not read: ${err.message}`);
      return [];
    });
    const [at] = membersOf([first]);
    const goesAlong = (entry) => {
      const [member] = membersOf([entry]);
      return member.date === at.date && startOf(entry) - startOf(first) < SAME_ARRIVAL_MIN
        && linked.some((row) => same(row.id, entry.id) && standsAt(row, member));
    };
    const along = others.filter(goesAlong);
    visits.push([first, ...along]);
    rest = others.filter((entry) => !along.includes(entry));
  }
  return visits;
}

/** What rain-out-batch.js needs to text about the whole visit, for its first job and for the others. */
function oneTextAbout(visit, { label, noticeKey, firstKey }) {
  const [{ job }] = visit;
  const ids = visit.map(({ id }) => id);
  const send = {
    job: { ...job, service_type: label, dayText: { ids, link: null } },
    day: { stamp: () => ({ linked_scheduled_service_ids: ids }) },
  };
  const members = membersOf(visit);
  let held = true;
  const first = {
    send: { ...send, notificationEventKey: noticeKey },
    // `own`: the same text about the first job alone, already written.
    async heldText(render, own) {
      const all = await render(send);
      // One text cannot promise a day while the other promises an hour: then each job keeps its own.
      const promise = (text) => Boolean(text.dayRungSendArgs?.promisedWindowUnknown);
      held = Boolean(all?.rendered && all.body) && promise(all) === promise(own);
      return held ? { body: all.body, meta: { told_members: members, alone_body: own.body } } : { body: own.body };
    },
  };
  const other = {
    async heldText(_render, own) {
      return held ? { body: own.body, meta: { told_members: members, told_with_key: firstKey }, delayMs: AFTER_FIRST_MS } : { body: own.body };
    },
  };
  return { first, other, isHeld: () => held };
}

/**
 * tell(entry): finishes the job now, or keeps it until the customer's last job had its turn. after(id, result): the results
 * to report once job `id` had its turn. `finish`, `hold` and `keyOf` are rain-out-batch.js's own.
 */
function createTeller({ requestedIds, liveById, notifyCustomer, conn, finish, hold, keyOf, readNow, loadLinkedFn, labelFn }) {
  const load = loadLinkedFn || require('./linked-visits-cancel').openLinkedJobs;
  const labelOf = labelFn || require('./linked-visits-move').labelOf;
  const lastOf = new Map();
  const severalFor = new Set();
  for (const id of linkedVisitsTogetherLive() && notifyCustomer !== false ? requestedIds : []) {
    const customer = liveById.get(id)?.customer_id;
    if (!customer) continue;
    if (lastOf.has(customer)) severalFor.add(customer);
    lastOf.set(customer, id);
  }
  const waiting = [];

  async function tellVisit(visit) {
    const ids = visit.map(({ id }) => id);
    const label = visit.length > 1 && await labelOf(ids).catch((err) => { logger.warn(`[rain-out-together] no name for ${ids.join(', ')}: ${err.message}`); return null; });
    if (!label) return eachAlone(visit);
    const noticeKey = keyOf(ids.join('+'));
    // Somebody else took one of them over meanwhile: that run tells the customer about it.
    for (const entry of visit) if (!await hold(entry, noticeKey)) return eachAlone(visit);
    const text = oneTextAbout(visit, { label, noticeKey, firstKey: keyOf(ids[0]) });
    const at = readNow();
    const [first, ...others] = visit;
    const told = await finish({ ...first, together: text.first, at });
    const results = [told];
    for (const entry of others) results.push(await tellOther(entry, { told, text, at, first }));
    return results;
  }

  async function tellOther(entry, { told, text, at, first }) {
    const toldWith = { toldWith: first.id };
    if (told.smsSent) return { ...await finish({ ...entry, at, told: { smsSent: true, smsDeferred: false, smsReason: null } }), ...toldWith };
    if (!told.smsDeferred || !text.isHeld()) return finish({ ...entry, at });
    return { ...await finish({ ...entry, at, together: text.other }), ...toldWith };
  }

  async function eachAlone(visit) {
    const results = [];
    for (const entry of visit) results.push(await finish(entry));
    return results;
  }

  return {
    tell(entry) {
      if (entry.job.visit_id || !severalFor.has(entry.job.customer_id)) return finish(entry);
      waiting.push(entry);
      return null;
    },
    async after(id, result) {
      const results = result ? [result] : [];
      const customer = liveById.get(id)?.customer_id;
      if (lastOf.get(customer) !== id) return results;
      const mine = waiting.filter((entry) => entry.job.customer_id === customer);
      for (const visit of await visitsOf(mine, { conn, loadLinkedFn: load })) results.push(...await tellVisit(visit));
      return results;
    },
  };
}

// Are the jobs a held text names all still where it says?
async function allStand(members, conn) {
  const rows = await conn('scheduled_services').whereIn('id', members.map(({ id }) => id))
    .whereIn('status', require('./rain-out').MOVABLE_STATUSES).select('id', 'customer_id', 'scheduled_date', 'window_start');
  return members.every((member) => rows.some((row) => same(row.id, member.id) && same(row.customer_id, member.customer_id) && standsAt(row, member)));
}

/** The held text as it leaves: { body, metadata }. Throws when the jobs cannot be read. */
async function heldBodyNow(meta, conn) {
  if (!meta.alone_body) return { body: meta.message_body, metadata: {} };
  return await allStand(meta.told_members, conn)
    ? { body: meta.message_body, metadata: { linked_scheduled_service_ids: meta.told_members.map(({ id }) => id) } }
    : { body: meta.alone_body, metadata: {} };
}

/** For the 7:30 sender: why this job's own held text must not go (now), or null. */
async function toldByFirst(meta, conn) {
  if (!meta.told_with_key) return null;
  try {
    if (!await allStand(meta.told_members, conn)) return null;
    const statuses = await conn('sms_log').whereRaw("metadata->>'notificationEventKey' = ?", [meta.told_with_key]).pluck('status');
    if (statuses.some((status) => TOLD.includes(status))) return { eligible: false, reason: 'told-with-linked-job' };
    return statuses.some((status) => PENDING.includes(status)) ? { eligible: false, reason: 'linked-job-text-pending', retryable: true } : null;
  } catch (err) {
    logger.warn(`[rain-out-together] held text of ${meta.scheduled_service_id} waits: ${err.message}`);
    return { eligible: false, reason: 'recheck-failed', retryable: true };
  }
}

module.exports = { createTeller, heldBodyNow, toldByFirst };
