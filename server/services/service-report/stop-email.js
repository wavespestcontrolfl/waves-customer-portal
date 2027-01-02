'use strict';

/**
 * One report email per stop (GATE_ONE_REPORT_EMAIL_PER_STOP, owner 2026-12-26).
 *
 * A stop's services (stop-reports.js: one customer, saved address, ET day and technician) keep their own reports and
 * their own delivery rows. The queued emails wait until every service of the stop is finished, or 60 minutes after the
 * first one, and then go out as one: each service with its own re-entry and pet instructions, link and PDF.
 *
 * Every report still runs its whole own send (recipients, render, lawn and re-entry fences, seals). The runs only meet
 * twice: before their fences, so a slow render never outlives another's seal, and at the send itself. A report that
 * drops out on the way is left out and keeps its own retry. A report finished later sends its own email.
 *
 * With GATE_ONE_REPORT_PER_STOP on, any of the links opens the whole stop, so the email has one link and one PDF.
 *
 * Every doubt (a failed read, a refused render of the shared email, files too big for one email) sends each its own.
 */
const db = require('../../models/db');
const logger = require('../logger');
const Library = require('../email-template-library');
const { oneReportEmailPerStopLive, oneReportPerStopLive } = require('../../config/feature-gates');
const { JOIN_INELIGIBLE_STATUSES } = require('../visit-context/statuses');
const { stopVisits } = require('../stop-reports');
const { joinPdfs } = require('./stop-pdf');

const WAIT_MS = 60 * 60 * 1000;
// SendGrid takes 30 MB for the whole message; the files are counted as sent (base64).
const MAX_FILES_LENGTH = 20 * 1024 * 1024;

const deliveries = (conn) => conn('service_report_deliveries as d').join('service_records as r', 'r.id', 'd.service_record_id')
  .where({ 'd.channel': 'email' })
  .select('d.id', 'd.service_record_id', 'd.status', 'd.attempts', 'd.created_at', 'd.next_attempt_at', 'r.scheduled_service_id');

async function planStop(plan, { own, others }, now, conn) {
  const mates = await deliveries(conn).whereIn('r.scheduled_service_id', [own.id, ...others.map(({ id }) => id)]);
  const queued = mates.filter(({ status }) => status === 'queued');
  const due = queued.filter((row) => row.next_attempt_at <= now);
  // A mate not due on its first try is held for its own reason (lawn advice still being checked): it is worth the wait.
  const open = others.some(({ status }) => !JOIN_INELIGIBLE_STATUSES.includes(status))
    || queued.some((row) => row.next_attempt_at > now && row.attempts === 0);
  // Counted from the stop's first report, sent or not: a report finished later never starts a new hour.
  if (open && now - Math.min(...mates.map((row) => row.created_at)) < WAIT_MS) plan.hold.push(...due.map(({ id }) => id));
  const stop = { due: due.map(({ id }) => id) };
  for (const row of due) plan.stopOf.set(row.service_record_id, stop);
}

/** `send`: the delivery ids to send now, a stop's together. `stopOf`: service record id -> its stop, { due: its ids }. */
async function planStops(now, conn, limit) {
  const plan = { hold: [], stopOf: new Map() };
  const seen = [];
  const send = new Set();
  // On past the waiting ones until the run is full: nothing goes out that was not looked at.
  while (send.size < limit) {
    const rows = await deliveries(conn).where({ 'd.status': 'queued' }).where('d.next_attempt_at', '<=', now)
      .whereRaw('NOT (d.id = ANY(?::uuid[]))', [seen]).orderBy(['d.next_attempt_at', 'd.created_at']).limit(limit);
    if (!rows.length) break;
    seen.push(...rows.map(({ id }) => id));
    for (const row of rows) {
      await planRow(plan, row, now, conn);
      const ids = plan.stopOf.get(row.service_record_id)?.due || [row.id];
      if (send.size < limit && !plan.hold.includes(row.id)) ids.forEach((id) => send.add(id));
    }
  }
  return { ...plan, send: [...send] };
}

async function planRow(plan, row, now, conn) {
  if (plan.stopOf.has(row.service_record_id)) return;
  const stop = await stopVisits(row.scheduled_service_id, conn);
  if (stop.others.length) await planStop(plan, stop, now, conn);
}

/**
 * The deliveries this run sends, in groups: a stop's together (first finished first), every other one alone. A stop is
 * claimed whole, past the run's `limit` if need be, one run at a time. `claim(conn, { only })` is the queue's own.
 * When that cannot be done nothing was claimed, and every email goes on its own.
 */
async function claimStops(now, conn, claim, limit) {
  if (!oneReportEmailPerStopLive()) return (await claim(conn)).map((delivery) => [delivery]);
  try {
    return await conn.transaction(async (trx) => {
      await trx.raw("SELECT pg_advisory_xact_lock(hashtext('service_report_stop_claim'))");
      const plan = await planStops(now, trx, limit);
      return byStop(await claim(trx, { only: plan.send }), plan);
    });
  } catch (err) {
    logger.warn(`[stop-email] each report sends its own email: ${err.message}`);
    return (await claim(conn)).map((delivery) => [delivery]);
  }
}

function byStop(claimed, { stopOf }) {
  const groups = new Map();
  for (const delivery of [...claimed].sort((a, b) => a.created_at - b.created_at)) {
    const key = stopOf.get(delivery.service_record_id) || delivery.id;
    groups.set(key, [...(groups.get(key) || []), delivery]);
  }
  return [...groups.values()];
}

/** Everyone waits until each seat has arrived or left. A seat may arrive more than once. */
function meeting(seats) {
  const missing = new Set(seats);
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return (seat) => {
    missing.delete(seat);
    if (!missing.size) open();
    return opened;
  };
}

/** The email that already took this report to this address, alone or shared. A queued or failed one has not. */
async function earlierEmails({ args }) {
  return db('email_messages').where({ idempotency_key: args.idempotencyKey })
    .orWhere((q) => q.where({ recipient_type: 'customer', recipient_id: args.recipientId, template_key: args.templateKey })
      .whereRaw('LOWER(recipient_email_snapshot) = ?', [args.to.toLowerCase()])
      .whereRaw('payload_snapshot @> ?::jsonb', [JSON.stringify({ stop_record_ids: [args.payload.record_id] })]));
}

const appendsOf = (asks) => {
  // The first service's closing lines (offer, follow us), then each other service's own unsigned agreement.
  const seen = [asks[0].args.bodyAppend, ...asks.slice(1).map(({ agreement }) => agreement)].filter(Boolean);
  const unique = seen.filter((one, i) => !seen.slice(0, i).some((before) => before.html.includes(one.html)));
  return require('../doc-offer-email-line').joinBodyAppends(...unique);
};

const REPORT_LINK = { type: 'cta', variant: 'link', label: 'See my full report' };

/** The shared email's blocks: values stay in the payload, so a name or a note is escaped like in any template. */
function stopBlocks(asks, oneReport) {
  return [
    { type: 'paragraph', content: oneReport ? 'Hi {{first_name}}, here is your service report from {{service_date}}.' : 'Hi {{first_name}}, here are your {{stop_count}} service reports from {{service_date}}.' },
    ...asks.flatMap((_, i) => [
      { type: 'heading', content: `{{s${i}_service_label}}` },
      { type: 'paragraph', content: `{{s${i}_visit_done_line}}` },
      { type: 'callout', content: `{{s${i}_reentry_summary}}` },
      { type: 'details', rows: [
        { label: 'Findings', value: `{{s${i}_finding_summary}}` },
        { label: 'Applications', value: `{{s${i}_application_summary}}` },
      ] },
      { type: 'paragraph', content: `{{s${i}_inspection_credit_note}}` },
      ...(oneReport ? [] : [{ ...REPORT_LINK, url_variable: `s${i}_report_url` }]),
    ]),
    ...(oneReport ? [{ ...REPORT_LINK, url_variable: 's0_report_url' }] : []),
    { type: 'paragraph', content: '{{first_report_note}}' },
    { type: 'cta', label: 'How to read your report', variant: 'link', url_variable: 'first_report_guide_url' },
    { type: 'paragraph', content: 'See something between visits? Reply here and tell us what you saw.' },
    { type: 'small_note', content: '{{pdf_note}}' },
  ];
}

const slug = (label) => String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The stop's PDFs as one file, or as they are when they cannot be joined. */
async function oneFile(files) {
  try {
    const joined = await joinPdfs(files.map(({ content }) => Buffer.from(content, 'base64')));
    return [{ ...files[0], content: joined.toString('base64') }];
  } catch (err) {
    logger.warn(`[stop-email] PDFs attached one by one: ${err.code || err.name || 'error'}`);
    return null;
  }
}

/** The email's files and the line that says whether any is missing. */
async function attachmentsOf(asks, oneReport) {
  const all = asks.flatMap(({ args }) => args.attachments);
  const missing = all.length !== asks.length;
  const joined = oneReport && all.length ? await oneFile(all) : null;
  if (joined) return { files: joined, note: missing ? 'The rest of your PDF will be available shortly from your report.' : 'Your PDF service report is attached.' };
  const files = asks.map(({ args }) => args.attachments.map((file) => ({ ...file, filename: file.filename.replace(/\.pdf$/, `-${slug(args.payload.service_label)}.pdf`) }))).flat();
  return { files, note: missing ? 'Any PDF not attached will be available shortly from its report.' : 'Your PDF service reports are attached.' };
}

/** sendTemplate's arguments for one email that carries every report in `asks`, sent under the first one's key. */
async function stopEmail(asks) {
  const first = asks[0].args;
  const oneReport = oneReportPerStopLive();
  const { files, note } = await attachmentsOf(asks, oneReport);
  const payload = {
    ...first.payload, stop_count: String(asks.length), stop_record_ids: asks.map(({ args }) => args.payload.record_id),
    pdf_note: note,
  };
  asks.forEach(({ args }, i) => Object.entries(args.payload).forEach(([name, value]) => { payload[`s${i}_${name}`] = value; }));
  const { subject, html, text } = Library.renderTemplate({
    // The report email's own chrome and stream; only its words are these.
    template: { template_key: first.templateKey, name: 'Service reports', mode: 'service', send_stream: 'service_operational', required_variables: [] },
    version: { subject: oneReport ? 'Your service report: what we did and what we found' : 'Your {{stop_count}} service reports: what we did and what we found', preview_text: 'What we did, what we found, and any re-entry time for each service.', blocks: stopBlocks(asks, oneReport) },
    payload, bodyAppend: appendsOf(asks),
  });
  return {
    ...first, payload, bodyAppend: null, content: { subject, html, text }, attachments: files,
    onQueued: async (message) => (await Promise.all(asks.map(({ args }) => args.onQueued(message)))).every((allowed) => allowed !== false),
  };
}

function alone(ask) {
  const sending = Library.sendTemplate(ask.args);
  // Read by its own report once the address is done; a failure before then is not an unhandled one.
  sending.catch(() => {});
  return sending;
}
const fits = (asks) => asks.reduce((sum, { args }) => sum + args.attachments.reduce((size, file) => size + file.content.length, 0), 0) <= MAX_FILES_LENGTH;

async function together(asks) {
  let email = null;
  try {
    email = await stopEmail(asks);
    return await Library.sendTemplate(email);
  } catch (err) {
    // It could not be written, or was refused before anything was sent: each report's own email decides for itself.
    if (email && !Library.isSendRefusal(err)) throw err;
    logger.warn(`[stop-email] shared email refused, each report sends its own: ${err.message}`);
    return null;
  }
}

// An earlier email that carried this report and may still have gone out, or still be on its way: nothing else is sent for it.
const heldBy = (row) => Library.providerRetryHoldErrorForExistingMessage(row)
  || (Library.queuedRowInFlight(row) ? Library.inFlightCollisionError(row.idempotency_key) : null);
function refusedWith(err) {
  const refused = Promise.reject(err);
  refused.catch(() => {});
  return refused;
}

/** One address: the reports it has not had yet go in one email. Returns ask -> the result of the email that carries it. */
async function sendToAddress(asks) {
  const results = new Map();
  const fresh = [];
  for (const ask of asks) {
    const earlier = await earlierEmails(ask);
    const told = earlier.find((row) => !['queued', 'failed'].includes(row.status) && !Library.shouldRetryExistingMessage(row));
    const own = earlier.find((row) => row.idempotency_key === ask.args.idempotencyKey);
    const held = earlier.map(heldBy).find(Boolean);
    if (told) results.set(ask, Library.dedupedResultForExistingMessage(told));
    else if (held) results.set(ask, refusedWith(held));
    // Its own email was tried alone before: that one's retry rules decide, not a new shared one.
    else if (own && !own.payload_snapshot?.stop_record_ids) results.set(ask, alone(ask));
    else fresh.push({ ...ask, ask, shared: !!own });
  }
  // A shared email tried before keeps its key, so its own retry rules hold for all of it.
  fresh.sort((a, b) => b.shared - a.shared);
  const one = fresh.length > 1 && fits(fresh) ? await together(fresh) : null;
  for (const { ask } of fresh) results.set(ask, one || alone(ask));
  return results;
}

function sendAll(asked) {
  const addresses = new Map();
  // In the order the services were finished, whichever report was ready first.
  for (const ask of asked.sort((a, b) => a.place - b.place)) {
    const to = ask.args.to.trim().toLowerCase();
    addresses.set(to, [...(addresses.get(to) || []), ask]);
  }
  return new Map([...addresses].map(([to, asks]) => [to, sendToAddress(asks)]));
}

/**
 * Runs each delivery's own send, with their emails joined. `processOne(delivery, meet)` is the queue's own worker.
 * A first try on its own is the plain send. A retry on its own still looks for a shared email that already carried it,
 * whatever the gate says now.
 */
async function sendStop(group, processOne) {
  if (group.length === 1 && group[0].attempts <= 1) return [await processOne(group[0])];
  const rendered = meeting(group);
  const ready = meeting(group);
  const asked = [];
  let sends;
  return Promise.all(group.map(async (delivery) => {
    const sendTemplate = async (args, { agreement }) => {
      const ask = { args: { ...args, payload: { ...args.payload, record_id: delivery.service_record_id } }, agreement, place: group.indexOf(delivery) };
      asked.push(ask);
      await ready(delivery);
      sends = sends || sendAll(asked);
      return (await sends.get(args.to.trim().toLowerCase())).get(ask);
    };
    try {
      return await processOne(delivery, { rendered: () => rendered(delivery), sendTemplate });
    } finally {
      rendered(delivery);
      ready(delivery);
    }
  }));
}

module.exports = { claimStops, sendStop };
