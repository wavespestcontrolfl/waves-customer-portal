/**
 * One on-the-way text and one arrived text per customer, service address and day
 * (GATE_ONE_TEXT_PER_CUSTOMER_DAY).
 *
 * Owner 2026-10-12/13: a customer with two services at one saved address on one
 * ET day, worked by the same technician, gets ONE "on the way" text and ONE
 * "arrived" text. Appointment reminders are NOT changed by this rule: two
 * services at the same start time already get one reminder from the existing
 * same-slot merge (registerVisitReminderInTx and the reminder sync trigger).
 * The rule never reads or writes `visit_id`, `service_visits` or `visit_effects`.
 *
 * PRINCIPLES
 *  - Coverage is decided from the RECORDED delivery only. A `track.one_text_per_day.delivered`
 *    audit row records who was told what: the customer, the property (service address), the ET
 *    day, the kind, and the technician the text named. A later visit is covered when such a row
 *    exists for the same customer, property, ET day, kind and technician, written by another
 *    visit that still exists and is not in a retained-history status (cancelled, skipped,
 *    no-show, rescheduled). The sibling's CURRENT address, date, assignment or track state is
 *    never read; the per-row guard columns (`track_sms_sent_at`, `arrival_sms_sent_at`) are
 *    stamped before a send, even when the text is disabled, and prove nothing.
 *  - NO lock and NO connection held across the provider call. Standing down needs a delivered
 *    row, and only a completed send writes one, so two taps can never both stand down. Two taps at
 *    the same instant can both find no row and both send: a duplicate, the fail-open direction,
 *    and exactly what happens with the gate off. A technician taps visit 1, later visit 2, on one
 *    phone, so a truly simultaneous pair is rare; holding a database connection (and a lock) across
 *    a network call to prevent it is the worse trade (it can exhaust the pool, since the real
 *    senders take more connections themselves).
 *  - Proof of delivery is durable and written after the send: the proof row (a critical write) is
 *    written only once the sender returned success, retried once if the write fails, and logged
 *    loudly if it still fails. Then this visit never sends twice and the next same-day visit sends
 *    (a possible duplicate, never silence).
 *  - The proof describes the attempt that sent. The caller's COMPLETE attempt fence (the tuple its
 *    own claim used) is checked right before the send; an attempt whose visit was moved, re-armed
 *    or changed meanwhile sends as it would without the rule and records no proof, so a stale
 *    send cannot cover another visit.
 *  - A text the provider reports undelivered is recorded by id (a `bounced` audit row written from the
 *    status callback, whether or not the proof exists yet); a proof all of whose ids (one per contact) have a
 *    bounced row no longer covers other visits (reconciled at read time); one delivered contact keeps it. The failed status the callback stores on the
 *    sms_log and message rows voids the proof the same way, so a bounce row that could not be written loses
 *    nothing. Nothing is re-sent retroactively.
 *  - NAMED = COVERED. The delivered proof records the ids of the visits the text named
 *    (`named_service_ids`), and only a visit on that list is covered. The arrived text names the sender
 *    plus the other live same-customer, property, day and technician visits with no text of their own
 *    (one merged label, existing per-visit label builder). The on-the-way text names no service, so it
 *    stands for the same set as of its delivery. A visit added later, a visit assigned to a different
 *    technician, or a failed label lookup is not named, so it sends its own. A proof without the list
 *    covers nothing.
 *  - A RUN OF HOMES (GATE_FIRST_STOP_RUN_TEXT, first-stop-run.js): one customer's homes back to back get one text,
 *    from the first stop tapped (the standard text; the tracker page it links to lists the homes). The proof then also
 *    records `named_run` ({ visit id: "<property>@<start>" }) for the visits at the homes still ahead. A visit
 *    at another home is covered only while its home and start are the recorded ones and the sender is still in
 *    its run: a visit moved, or cut off by another customer's stop, sends by its own rules. The sender being
 *    skipped or cancelled afterwards does not untell the homes its text named.
 *  - "Could not read" is never "already told": every read or write error fails OPEN toward the
 *    customer being informed (the text goes out as with the gate off).
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const auditLog = require('./audit-log');
const { oneTextPerCustomerDayLive, firstStopRunTextLive } = require('../config/feature-gates');
const { loadRun, homesAhead, homeStamp, linkedDay } = require('./first-stop-run');
const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');

const TRACK_TEXTS = {
  en_route: { stamp: 'track_sms_sent_at' },
  arrived: { stamp: 'arrival_sms_sent_at' },
};
const DELIVERED_ACTION = 'track.one_text_per_day.delivered';
const BOUNCED_ACTION = 'track.one_text_per_day.bounced';
const TRACK_PURPOSES = ['tech_en_route', 'tech_arrived'];
// A visit that can still be worked: its status, with a legacy NULL counted as live (as the scheduling paths do).
const LIVE_LABEL_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];
const COVERED_BY_DAY = Object.freeze({ success: false, suppressed: true, reason: 'covered_by_day' });
const COVERED_BY_RUN = Object.freeze({ ...COVERED_BY_DAY, coveredByRun: true });
// A delivered text told the customer only through a provider id that was NOT reported undelivered: the proof
// stands while at least one of its ids (one per contact) has no bounce, or while its on-the-way email landed
// (an email leg has no bounce callback here; the SMS bouncing does not untell the email). Decided at READ time from the recorded
// bounce row and from the failed status the callback stores on sms_log and the conversation message first, so
// neither the bounce/proof order nor a bounce row that could not be written matters. Binds: [BOUNCED_ACTION].
const PROOF_STANDS_SQL = `(jsonb_array_length(COALESCE(al.metadata->'provider_message_ids', '[]'::jsonb)) = 0
      OR al.metadata->>'email_delivered' = 'true'
      OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(al.metadata->'provider_message_ids') AS p(sid)
        WHERE NOT EXISTS (SELECT 1 FROM audit_log b WHERE b.action = ? AND b.metadata->>'sid' = p.sid)
          AND NOT EXISTS (SELECT 1 FROM sms_log s WHERE s.twilio_sid = p.sid AND s.status IN ('failed', 'undelivered'))
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.twilio_sid = p.sid AND m.delivery_status IN ('failed', 'undelivered'))))`;

// ET calendar day of a row: an explicit `day` (YYYY-MM-DD) wins, else the ET day
// of its appointment instant. Never reads a pg DATE as a Date (UTC midnight).
function dayOf(row) {
  if (row && row.day) return String(row.day).slice(0, 10);
  if (row && row.appointment_time) return etDateString(new Date(row.appointment_time));
  return null;
}

// Pure rule: the same customer, the same saved service address (both known) and
// the same ET day. `sameTechnician` adds the technician for the tracker texts,
// which name the person at the door.
function sameTextDay(a, b, { sameTechnician = false } = {}) {
  if (!a || !b || !a.customer_id || !a.property_id) return false;
  if (String(a.customer_id) !== String(b.customer_id)) return false;
  if (String(a.property_id) !== String(b.property_id)) return false;
  const day = dayOf(a);
  if (!day || day !== dayOf(b)) return false;
  return !sameTechnician || String(a.technician_id || '') === String(b.technician_id || '');
}

// The visit as it is NOW, only while it still matches the attempt that is about to send: the caller's
// schedule fence (the tuple its own claim used) and the customer and address of its snapshot.
// Null = gone, or moved/changed since the attempt read it (a stale attempt).
async function loadRef(conn, svc, fence) {
  const query = conn('scheduled_services').where({ id: svc.id });
  if (fence) query.where(fence);
  const ref = await query.first('id', 'customer_id', 'property_id', 'technician_id', 'service_type', conn.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"), conn.raw("to_char(window_start, 'HH24:MI') as start"));
  const same = ref && String(ref.customer_id) === String(svc.customer_id) && String(ref.property_id) === String(svc.property_id);
  return same ? ref : null;
}

// ---- Tracker texts (en route, arrived) -------------------------------------

async function stampTrackGuard(kind, fence) {
  // Arrival already holds its guard (the CAS claim). En route stamps the covered
  // row the way the visit fan-out's "covered" stamp does, fenced to the attempt.
  if (kind !== 'en_route' || !fence) return;
  await db('scheduled_services').where(fence).whereNull(TRACK_TEXTS[kind].stamp).update({ [TRACK_TEXTS[kind].stamp]: new Date() });
}

// Another visit's "delivered" row for this kind that told the SAME customer, at the SAME
// address, on the SAME ET day, naming the SAME person: proof the customer was really told. All of
// it is read from the recorded delivery (the person is the one the text named, which for an
// arrival can be the one who actually arrived, not the scheduled one). The sibling is consulted
// only to see that it still exists and is not in a retained-history status.
// `run`: the visit's current run of homes, when it is in one: a text sent from another home of it covers too.
async function deliveredSibling(conn, ref, kind, technicianId, run = null) {
  const stamp = homeStamp(ref.property_id, ref.start);
  const rows = await conn('audit_log as al')
    .join('scheduled_services as sib', 'sib.id', 'al.resource_id')
    .where('al.action', DELIVERED_ACTION)
    .whereRaw("al.metadata->>'kind' = ?", [kind])
    .whereRaw("al.metadata->>'day' = ?", [ref.day])
    .whereRaw("al.metadata->>'customer_id' = ?", [String(ref.customer_id)])
    .whereRaw("(al.metadata->>'property_id' = ? OR al.metadata->'named_run'->>? = ?)", [String(ref.property_id), String(ref.id), run ? stamp : ''])
    .whereNot('sib.id', ref.id)
    // THE rule: named = covered. Only a visit whose id the delivered text named is covered by it. A proof
    // written without the list covers nothing.
    .whereRaw("al.metadata->'named_service_ids' @> ?::jsonb", [JSON.stringify([String(ref.id)])])
    // A visit that did not happen (cancelled, skipped, no-show, awaiting re-placement) told the customer
    // nothing about THIS service: the canonical non-performed list. A completed visit still covers.
    // (The homes a run's text named stay told: `inRun` below.)
    .where(function liveOrLegacyNullStatus() {
      this.whereNull('sib.status').orWhereNotIn('sib.status', RETAINED_HISTORY_STATUSES);
      if (run) this.orWhereRaw("al.metadata->'named_run'->>? = ?", [String(ref.id), stamp]);
    })
    .whereRaw(PROOF_STANDS_SQL, [BOUNCED_ACTION])
    .select('sib.id', 'sib.status',
      conn.raw("al.metadata->'named_run'->>? as named_stamp", [String(ref.id)]),
      conn.raw("al.metadata->>'customer_id' as customer_id"),
      conn.raw("al.metadata->>'property_id' as property_id"),
      conn.raw("al.metadata->>'day' as day"),
      conn.raw("al.metadata->>'technician_id' as delivered_technician_id"));
  const inRun = (r) => Boolean(run && r.named_stamp === stamp && run.tellers.includes(String(r.id)));
  const sameHome = (r) => sameTextDay(ref, r) && !RETAINED_HISTORY_STATUSES.includes(r.status);
  return rows.find((r) => (sameHome(r) || inRun(r)) && String(r.delivered_technician_id || '') === String(technicianId || '')) || null;
}

async function recordTrackOutcome(ref, kind, covering, technicianId, { critical = false, providerIds = [], namedIds = [], namedRun = null, emailDelivered = false } = {}) {
  await auditLog.recordAuditEvent({
    critical,
    actor_type: 'system',
    action: covering ? `track.one_text_per_day.${kind}` : DELIVERED_ACTION,
    resource_type: 'scheduled_service',
    resource_id: ref.id,
    metadata: {
      kind, customer_id: ref.customer_id, property_id: ref.property_id, day: ref.day,
      technician_id: technicianId || null,
      ...(providerIds.length ? { provider_message_ids: providerIds } : {}),
      ...(namedIds.length ? { named_service_ids: namedIds } : {}),
      ...(namedRun ? { named_run: namedRun } : {}),
      ...(emailDelivered ? { email_delivered: true } : {}),
      ...(covering ? { covered_by_scheduled_service_id: covering.id } : {}),
    },
  });
}

// The delivered proof: a critical write, retried once. Never throws: the text is already out.
async function recordDeliveryProof(ref, kind, technicianId, { providerIds, namedIds, namedRun = null, emailDelivered = false }) {
  let last = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await recordTrackOutcome(ref, kind, null, technicianId, { critical: true, providerIds, namedIds, namedRun, emailDelivered });
      return true;
    } catch (err) {
      last = err;
    }
  }
  logger.error(`[one-text-per-day] DELIVERY PROOF NOT RECORDED for ${kind} text of ${ref.id} (${last.code || last.name || 'error'}): the next same-day sibling will send`);
  return false;
}

// Covered by another visit's delivered text: stamp the guard and leave an audit trace. A failure of
// either only logs; the covering proof is what made the decision.
async function standDown(ref, covering, kind, named, fence) {
  try {
    await stampTrackGuard(kind, fence);
    await recordTrackOutcome(ref, kind, covering, named);
  } catch (err) {
    logger.error(`[one-text-per-day] ${kind} covered stamp failed for ${ref.id}: ${err.message}`);
  }
  logger.info(`[one-text-per-day] ${kind} text for ${ref.id} covered by ${covering.id} (delivered text, same customer, technician, day)`);
  return String(covering.property_id) === String(ref.property_id) ? COVERED_BY_DAY : COVERED_BY_RUN;
}

/**
 * Run a tracker text's sender `sendFn` (returns the sender's result) once per customer, address,
 * technician and day (`technicianId`: the person the text names; the scheduled technician when not
 * given). Flow, with no transaction and no lock around the send:
 *  1. Gate off, no saved address, or a read error: the sender runs as without the rule.
 *  2. Read the visit through the caller's attempt `fence`; gone or changed: send, record no proof.
 *  3. Look for another visit's delivered row (same customer, address, ET day, kind, technician).
 *  4. Found: stamp the guard, write the covered audit row, return COVERED_BY_DAY.
 *  5. Else run the sender ONCE (a throw propagates; it is never run twice). A text that stands for several
 *     visits gets their label (`sendFn({ serviceLabel })`; gate off: no argument): the merged names on an arrived
 *     text for one home, "3 services" on either text for several homes or for linked jobs.
 *  6. Only on success, and only if the visit still matches the fence after the provider call, write the
 *     delivered proof (critical, retried once) with the provider message ids, so an "undelivered"
 *     status callback can void it (`recordBouncedTrackText`).
 */
async function sendTrackTextOnce(svc, kind, sendFn, { fence = null, technicianId = null } = {}) {
  let applies = false;
  try {
    applies = Boolean(TRACK_TEXTS[kind] && svc && svc.property_id && oneTextPerCustomerDayLive());
  } catch {
    applies = false;
  }
  if (!applies) return sendFn();
  let ref = null;
  let named = null;
  let run = null;
  try {
    ref = await loadRef(db, svc, fence);
    if (ref) {
      named = technicianId || ref.technician_id;
      run = await currentRun(ref, kind);
      const covering = await deliveredSibling(db, ref, kind, named, run);
      if (covering) return await standDown(ref, covering, kind, named, fence);
    }
  } catch (err) {
    logger.error(`[one-text-per-day] ${kind} once-per-day check failed for ${svc.id} (sent as usual): ${err.message}`);
    ref = null;
  }
  if (!ref) return sendFn();
  const scope = withCount({ ...(await namedScope(ref, kind, named)), namedRun: await runScope(ref, run, kind) });
  const result = await (scope.label ? sendFn({ serviceLabel: scope.label }) : sendFn());
  if (result && result.success === true) await proveIfCurrent(svc, fence, ref, kind, named, result, namedByDelivery(kind, result, scope, ref));
  return result;
}

// A text for several homes, or for linked jobs at one, says how many services it speaks for (owner 2026-12-27: "for your
// 3 services"): their names are often all the same, and one name would read as one service.
function withCount(scope) {
  const count = new Set([...scope.ids, ...Object.keys(scope.namedRun || {})]).size;
  return count > 1 && (scope.namedRun || scope.linked) ? { ...scope, label: `${count} services` } : scope;
}

// Are these visits of one home linked jobs? A failed read is "no": the text names the services, as without links.
async function areLinked(ref, ids) {
  try {
    const found = await linkedDay(db, ref.customer_id, ref.day);
    return Boolean(found) && ids.every((id) => found.linked.has(id));
  } catch (err) {
    logger.warn(`[one-text-per-day] linked jobs unreadable for ${ref.id} (services named instead): ${err.message}`);
    return false;
  }
}

// The run of homes this visit is in now, or null (gate off, one home, or a failed read: today's rules then).
async function currentRun(ref, kind) {
  if (!firstStopRunTextLive?.()) return null;
  try {
    return await loadRun(db, ref.id, kind);
  } catch (err) {
    logger.error(`[one-text-per-day] ${kind} run of homes unreadable for ${ref.id} (judged alone): ${err.message}`);
    return null;
  }
}

// What the run's one text stands for besides the sender's home (first-stop-run.js homesAhead): { visit id: stamp }.
async function runScope(ref, run, kind) {
  if (!run) return null;
  try {
    const told = await db('audit_log').whereIn('resource_id', run.tellers)
      .whereIn('action', [DELIVERED_ACTION, `track.one_text_per_day.${kind}`])
      .whereRaw("metadata->>'kind' = ?", [kind]).whereRaw("metadata->>'day' = ?", [ref.day]).select('resource_id');
    return homesAhead(run, ref.id, new Set(told.map((r) => String(r.resource_id))));
  } catch (err) {
    logger.warn(`[one-text-per-day] ${kind} homes ahead unreadable for ${ref.id} (stands for its own home only): ${err.message}`);
    return null;
  }
}

/**
 * Did a delivered text (one not reported undelivered) of any of `visitIds` already tell this customer, that day?
 * A home that is quiet by default speaks for its run only while this is false. Throws on a failed read.
 */
async function toldByAnyOf(conn, { visitIds, customerId, day, kind }) {
  if (!visitIds.length) return false;
  const row = await conn('audit_log as al').whereIn('al.resource_id', visitIds).where('al.action', DELIVERED_ACTION)
    .whereRaw("al.metadata->>'kind' = ?", [kind]).whereRaw("al.metadata->>'day' = ?", [day])
    .whereRaw("al.metadata->>'customer_id' = ?", [customerId])
    .whereRaw(PROOF_STANDS_SQL, [BOUNCED_ACTION]).first('al.id');
  return Boolean(row);
}

/** Read only: would this visit's text stand down now, because a delivered text already covers it? Throws on a failed read. */
async function alreadyCovered(svc, kind) {
  if (!svc || !svc.property_id || !oneTextPerCustomerDayLive()) return false;
  const ref = await loadRef(db, svc, null);
  return Boolean(ref && await deliveredSibling(db, ref, kind, ref.technician_id, await currentRun(ref, kind)));
}

// What the DELIVERED message stands for: its own home's visits (idsDelivered), and the run's homes ahead. The
// arrived EMAIL names one visit, so an arrival told by email alone stands for no other home.
function namedByDelivery(kind, result, { ids, namedRun }, ref) {
  const namedIds = idsDelivered(kind, result, ids, ref);
  if (!namedRun || (kind === 'arrived' && !textAccepted(result))) return { namedIds };
  return { namedIds: [...new Set([...namedIds, ...Object.keys(namedRun)])], namedRun };
}

const textAccepted = (result) => Array.isArray(result && result.results) && result.results.some((r) => r && r.sent);

// The visits the DELIVERED message named. An arrived text's merged label reaches only the text (SMS or
// app push) template; the arrived EMAIL never carries it and names the sender's own visit. So when the
// sender succeeded without any accepted text leg (the email leg alone, `results` empty or all unsent),
// only the sender is covered and the other visits send their own. The on-the-way text and email name no
// service (tech, ETA, track link), so either channel stands for the whole scope.
function idsDelivered(kind, result, scopeIds, ref) {
  return kind === 'arrived' && !textAccepted(result) ? [String(ref.id)] : scopeIds;
}

// The provider ids (Twilio SIDs) of the texts a sender result accepted, kept on the proof so a later
// "undelivered" status callback can void it.
function acceptedProviderIds(result) {
  const sent = Array.isArray(result && result.results) ? result.results.filter((r) => r && r.sent && r.providerMessageId) : [];
  return sent.map((r) => String(r.providerMessageId));
}

// Did an email leg tell the customer what the whole scope's text would have? Only the on-the-way email: it names
// no service, so it stands for every covered visit. The arrived email names the sender's own visit only.
function emailCovers(kind, result) {
  return kind === 'en_route' && !!(result && result.emailSent);
}

// The proof is written only if the visit STILL matches the attempt's complete fence after the provider
// call: a visit force-rescheduled or re-armed meanwhile sent a text about an abandoned snapshot, which
// must not stand down another visit (the text went out and records no proof: the fail-open direction).
async function proveIfCurrent(svc, fence, ref, kind, named, result, delivered) {
  let current = null;
  try {
    current = await loadRef(db, svc, fence);
  } catch (err) {
    logger.error(`[one-text-per-day] ${kind} post-send fence read failed for ${svc.id} (no proof recorded): ${err.message}`);
  }
  if (current) await recordDeliveryProof(ref, kind, named, { providerIds: acceptedProviderIds(result), ...delivered, emailDelivered: emailCovers(kind, result) });
}

// Join distinct service labels list-style ("A, B & C"), the shape the reminder labels use.
function joinLabels(labels) {
  const parts = [];
  for (const raw of labels) {
    const label = String(raw || '').trim();
    if (label && label.toLowerCase() !== 'service' && !parts.some((p) => p.toLowerCase() === label.toLowerCase())) parts.push(label);
  }
  if (parts.length < 2) return parts[0] || null;
  return `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
}

// The visits ONE text stands for besides the sender: every live visit of the same customer, recorded
// property, ET day and technician that has no text of its own (delivered or covered) for this kind and
// day, as of now. A visit added later is not among them.
function otherVisitsOfTheText(ref, kind, technicianId) {
  return db('scheduled_services as sib')
    .where({ 'sib.customer_id': ref.customer_id, 'sib.property_id': ref.property_id })
    .whereRaw("to_char(sib.scheduled_date, 'YYYY-MM-DD') = ?", [ref.day])
    .whereNot('sib.id', ref.id)
    .where(function sameTechnician() {
      if (technicianId) this.where('sib.technician_id', technicianId);
      else this.whereNull('sib.technician_id');
    })
    .where(function liveOrLegacyNullStatus() {
      this.whereNull('sib.status').orWhereIn('sib.status', LIVE_LABEL_STATUSES);
    })
    .whereNotExists(function alreadyTold() {
      this.select(1).from('audit_log as al')
        .whereRaw('al.resource_id = sib.id')
        .whereIn('al.action', [DELIVERED_ACTION, `track.one_text_per_day.${kind}`])
        .whereRaw("al.metadata->>'kind' = ?", [kind])
        .whereRaw("al.metadata->>'day' = ?", [ref.day]);
    })
    .orderBy('sib.window_start', 'asc')
    .orderBy('sib.id', 'asc')
    .select('sib.id', 'sib.service_type');
}

/**
 * What this text names, and so what it will cover ("named = covered"): { ids, label }.
 *  - arrived: the sender plus those other visits, all in one merged label (existing per-visit label
 *    builder); the label is passed to the sender. A visit whose own label is empty or generic is left out
 *    of the text and so not covered. If the label cannot be built, the text names only the sender's own
 *    service and covers only the sender.
 *  - on the way: it names no service, so it stands for every live visit of that customer, property, ET
 *    day and technician at the moment it is delivered (no label). A visit added afterwards is not covered.
 *  - linked jobs at this home: every one of them, counted instead of named (withCount), for either text.
 * Any lookup failure: the sender alone (the text goes out as it would without the rule).
 */
async function namedScope(ref, kind, technicianId) {
  const alone = { ids: [String(ref.id)], label: null };
  try {
    const others = await otherVisitsOfTheText(ref, kind, technicianId);
    if (!others.length) return alone;
    const ids = [String(ref.id), ...others.map((v) => String(v.id))];
    const linked = await areLinked(ref, ids);
    if (kind !== 'arrived' || linked) return { ids, label: null, linked };
    const { buildServiceLabel } = require('./appointment-reminders');
    const labels = [await buildServiceLabel(ref.id, ref.service_type)];
    const namedIds = [String(ref.id)];
    // Named = covered: a visit whose label is empty or the generic "service" is dropped from the text,
    // so it is not covered either; it sends its own.
    for (const v of others) {
      const own = await buildServiceLabel(v.id, v.service_type);
      if (joinLabels([own])) { labels.push(own); namedIds.push(String(v.id)); }
    }
    if (namedIds.length < 2) return alone;
    const label = joinLabels(labels);
    return label ? { ids: namedIds, label } : alone;
  } catch (err) {
    logger.warn(`[one-text-per-day] named-visits lookup failed for ${ref.id} (covers only itself): ${err.message}`);
    return alone;
  }
}

// Is the message with this provider id a tracker text? Read from the log rows the send wrote (the audit
// row's purpose, else the sms_log message type). Not logged yet (the callback raced the log insert): yes,
// because a bounced row only ever matters to a proof that lists this id.
async function isTrackerText(sid) {
  const audit = await db('messaging_audit_log').where({ provider_message_id: sid }).first('purpose');
  if (audit) return TRACK_PURPOSES.includes(audit.purpose);
  const log = await db('sms_log').where({ twilio_sid: sid }).first('message_type');
  return log ? TRACK_PURPOSES.includes(log.message_type) : true;
}

/**
 * A provider "failed / undelivered" status callback for `sid`: if it is an on-the-way or arrived text,
 * record the bounce by id (one `bounced` row per id; a repeated callback writes nothing more). Coverage
 * is reconciled at read time (deliveredSibling), whether the proof exists yet or not. A no-op with the
 * gate off; never throws (it is called from the webhook).
 */
async function recordBouncedTrackText({ sid } = {}) {
  try {
    if (!sid || !oneTextPerCustomerDayLive() || !(await isTrackerText(sid))) return 0;
    const seen = await db('audit_log').where({ action: BOUNCED_ACTION }).whereRaw("metadata->>'sid' = ?", [String(sid)]).first('id');
    if (seen) return 0;
    const row = { critical: true, actor_type: 'system', action: BOUNCED_ACTION, resource_type: 'sms', metadata: { sid: String(sid) } };
    // Retried once, as the delivery proof is. If both fail, the stored message status still voids the proof.
    await auditLog.recordAuditEvent(row).catch(() => auditLog.recordAuditEvent(row));
    return 1;
  } catch (err) {
    logger.error(`[one-text-per-day] tracker bounce record failed: ${err.message}`);
    return 0;
  }
}

module.exports = {
  sameTextDay,
  dayOf,
  joinLabels,
  sendTrackTextOnce,
  toldByAnyOf,
  alreadyCovered,
  recordBouncedTrackText,
};
