'use strict';

/**
 * One text for linked jobs the rain mover moved (owner 2026-12-30: one text naming both). GATE_LINKED_VISITS_TOGETHER.
 *
 * rain-out-batch.js moves one job at a time, each under its own claim. A customer's moved jobs wait here until the last of
 * them had its turn. Those that are one visit where they landed get one text, about the first arrival; every other job its own.
 *  - Sent now: the first job sends it under a key of its own (`noticeKey`), saved on every claim first, so a retry after a
 *    crash sees that all of them were told.
 *    What it told them about each job is recorded for the readers of promises (no-show-detector.js).
 *  - Held until 7:30: each job still queues its own text. The first one's names them all and goes out that way only while all
 *    of them are where the customer is told; the others then stay unsent, whatever changes after. Else each sends its own.
 */
const logger = require('./logger');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');
const { parseETDateTime } = require('../utils/datetime-et');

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

// What one text told the customer about each job: the first arrival for the first, its own hour for one that starts then too, and
// the day alone for a later one.
function promisesOf(visit, dayOnly) {
  const members = visit.map((entry) => ({
    r: { scheduled_service_id: entry.id }, dayOnly: dayOnly || startOf(entry) !== startOf(visit[0]),
    apptTime: parseETDateTime(`${entry.moved.newDate}T${clock(entry.moved.newWindow.start)}`),
  }));
  const { digest_members: told, digest_service_ids: ids } = require('./same-day-reminder-digest').buildDigestAuditMeta('24h', members);
  return { digest_members: told, digest_service_ids: ids, linked_scheduled_service_ids: ids };
}

/** What rain-out-batch.js needs to text about the whole visit, for its first job and for the others. */
function oneTextAbout(visit, { label, noticeKey, shared }) {
  const [{ job }] = visit;
  const ids = visit.map(({ id }) => id);
  const send = {
    job: { ...job, service_type: label, dayText: { ids, link: null } },
    day: { stamp: ({ dayOnly }) => promisesOf(visit, dayOnly) },
  };
  let held = true;
  const first = {
    send: { ...send, notificationEventKey: noticeKey },
    // `own`: the same text about the first job alone, already written.
    async heldText(render, own) {
      const all = await render(send);
      // One text cannot promise a day while the other promises an hour: then each job keeps its own.
      const promise = (text) => Boolean(text.dayRungSendArgs?.promisedWindowUnknown);
      held = Boolean(all?.rendered && all.body) && promise(all) === promise(own);
      return held ? { body: all.body, meta: { told_members: shared.told_members, told_promises: promisesOf(visit, promise(all)), alone_body: own.body } } : { body: own.body };
    },
  };
  return { first, other: behindFirst(shared, () => held), isHeld: () => held };
}

// A job whose own held text goes only when the first one's did not tell about it.
const behindFirst = (shared, isHeld = () => true) => ({
  async heldText(_render, own) {
    return isHeld() ? { body: own.body, meta: shared, delayMs: AFTER_FIRST_MS } : { body: own.body };
  },
});

/** A retry after the run died with the first one's text queued or sent: how this job's own text goes now. `shared`: from its claim. */
async function resumedText(shared, { id, conn, sendsNow }) {
  const first = shared ? await toldByFirst({ ...shared, scheduled_service_id: id }, conn) : null;
  if (!first) return {};
  if (!first.retryable) return { told: { smsSent: true, smsDeferred: false, smsReason: null } };
  return sendsNow ? { told: { smsSent: false, smsDeferred: false, smsReason: first.reason, _keepRetryable: true } } : { together: behindFirst(shared) };
}

/**
 * tell(entry): finishes the job now, or keeps it until the customer's last job had its turn. after(id, result): the results
 * to report once job `id` had its turn. `finish`, `lost`, `hold` and `keyOf` are rain-out-batch.js's own.
 */
function createTeller({ requestedIds, liveById, notifyCustomer, conn, finish, lost, hold, keyOf, readNow, loadLinkedFn, labelFn }) {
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
    const shared = { told_members: membersOf(visit), told_with_key: keyOf(ids[0]) };
    const taken = [];
    for (const entry of visit) if (!await hold(entry, { noticeKey, ...(entry === visit[0] ? {} : { shared }) })) taken.push(entry);
    // Another run took one over meanwhile and tells the customer about it: this one says nothing of it.
    if (taken.length) return [...await Promise.all(taken.map(lost)), ...await eachAlone(visit.filter((entry) => !taken.includes(entry)))];
    const text = oneTextAbout(visit, { label, noticeKey, shared });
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
      // They waited: a job another run took over meanwhile is that run's to tell, alone or not.
      const mine = [];
      for (const entry of waiting.filter((one) => one.job.customer_id === customer)) {
        if (await hold(entry, {})) mine.push(entry); else results.push(await lost(entry));
      }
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

// Was a further job that this text tells only the day about told an hour since? Then the text would take that hour back.
async function toldAnHourSince(meta, conn) {
  const dayOnly = new Set((meta.told_promises?.digest_members || []).filter((one) => one.promise_level === 'day').map((one) => String(one.scheduled_service_id)));
  const row = await conn('sms_log').where({ id: meta.scheduled_sms_log_id }).first('created_at');
  for (const { id, customer_id: customerId, date, start } of meta.told_members.slice(1).filter((one) => dayOnly.has(String(one.id)))) {
    const verdict = await require('./appointment-reminders').revalidateDelayedDaySend({
      customerId, scheduledServiceId: id, apptTime: parseETDateTime(`${date}T${start}`), noticeAt: row.created_at, noticeDate: date,
    });
    if (verdict === 'suppress') return true;
  }
  return false;
}

/**
 * The held text as it leaves: { body, metadata, others }, `others` the further jobs it tells about. Its own row notes the jobs it
 * names before it goes (`told_ids`). Throws when that cannot be read or noted.
 */
async function heldBodyNow(meta, conn) {
  if (!meta.alone_body) return { body: meta.message_body, metadata: {}, others: [] };
  const told = await allStand(meta.told_members, conn) && !await toldAnHourSince(meta, conn) ? meta.told_members : [];
  await conn('sms_log').where({ id: meta.scheduled_sms_log_id })
    .update({ metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('told_ids', ?::jsonb)", [JSON.stringify(told.map(({ id }) => id))]) });
  return told.length ? { body: meta.message_body, metadata: meta.told_promises, others: told.slice(1) } : { body: meta.alone_body, metadata: {}, others: [] };
}

/** Once that text went out (`sent`) the others' reminders close too, each only while it is still where the text put it. */
async function closeOthers(sent, others) {
  for (const { id, date, start } of sent?.sent === true ? others : []) {
    await require('./appointment-reminders').markRescheduleNoticeSent([id], { expectSchedule: { date, windowStart: start } })
      .catch((err) => logger.warn(`[rain-out-together] reminder of ${id} not closed: ${err.message}`));
  }
}

/** For the 7:30 sender: why this job's own held text must not go (now), or null. It waits for the first one's, then asks what that said. */
async function toldByFirst(meta, conn) {
  if (!meta.told_with_key) return null;
  try {
    const rows = await conn('sms_log').whereRaw("metadata->>'notificationEventKey' = ? AND jsonb_exists(metadata, 'told_members')", [meta.told_with_key])
      .select('status', 'scheduled_for', conn.raw("metadata->'told_ids' as told_ids"));
    const pending = rows.find(({ status }) => PENDING.includes(status));
    // `retryAt`: waiting for it is no failed try.
    if (pending) return { eligible: false, reason: 'linked-job-text-pending', retryable: true, retryAt: new Date(Math.max(Date.now(), new Date(pending.scheduled_for).getTime() || 0) + AFTER_FIRST_MS) };
    const named = rows.some((row) => TOLD.includes(row.status) && row.told_ids?.some((id) => same(id, meta.scheduled_service_id)));
    return named ? { eligible: false, reason: 'told-with-linked-job' } : null;
  } catch (err) {
    logger.warn(`[rain-out-together] held text of ${meta.scheduled_service_id} waits: ${err.message}`);
    return { eligible: false, reason: 'recheck-failed', retryable: true };
  }
}

module.exports = { createTeller, resumedText, heldBodyNow, closeOthers, toldByFirst };
