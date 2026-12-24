/**
 * Tech instant answers — deterministic, read-only answers for a technician's
 * own route today: next stop, access notes, last treatment, mix sheet and more.
 *
 * No model call, no write, no cost. The same functions back the tech
 * Intelligence Bar chips (GET /api/tech/answers) and, later, a voice line.
 *
 * Scope: every answer is about visits assigned to the technician id passed
 * in, even when that technician is an admin (the owner works the route too).
 * The route never lends this module a "any visit" scope.
 *
 * Never returned: a phone number, or any gate / garage / lockbox code. The
 * access facts come from property_preferences, one row per CUSTOMER, which
 * can be the wrong home for a two-home customer, so the code fields are
 * dropped here and free text is passed through the shared code redactor.
 */
const { etDateString } = require('../utils/datetime-et');
const { deterministicVisitFacts } = require('./previsit-brief');
const { redactAccessCodes } = require('./context-aggregator');
const { liveStops } = require('./visit-tech-relay');
const { readHomeNote } = require('./home-note');
const { stopMixSheet, mixSheetLines } = require('./stop-mix-sheet');
const { buildCallbackPhotoAnchor } = require('./waves-vision-field');
const { evaluateArrivalPromises, evaluateCompanionServices, evaluatePreRollGate, openArrivalPromises } = require('./tech-pre-roll-gate');

// The tech day plan order: dispatch.js jobs, stops-ahead.js and
// visit-tech-relay.js sort the same way (route_order, window start, created).
// id is the deterministic tiebreak. Table-qualified for the customers join.
const DAY_PLAN_ORDER = "COALESCE(scheduled_services.route_order, 999), COALESCE(scheduled_services.window_start, '23:59'), scheduled_services.created_at, scheduled_services.id";

const INSTANT_ANSWER_KINDS = {
  next_stop: 'Next stop',
  access_notes: 'Access notes',
  last_treatment: 'Last treatment',
  mix_sheet: 'Mix sheet',
  departure_check: 'Departure check',
  callback_anchor: 'Callback photo check',
  promises: 'Customer promises',
  pre_roll: 'Pre-roll check',
};

// At the stop: the operational status says on_site, or the tracker says
// on_property (track-transitions.js maps on_property to on_site, but commits
// it on its own and the status sync can lag or fail).
function atStop(row) {
  return row.status === 'on_site' || row.track_state === 'on_property';
}

function arrivedMs(row) {
  const t = row && row.arrived_at ? new Date(row.arrived_at).getTime() : NaN;
  return Number.isFinite(t) ? t : -Infinity;
}

// The visit row every answer reads, with the customer's name and address.
const stopColumns = (conn) => [
  'scheduled_services.id',
  'scheduled_services.customer_id',
  'scheduled_services.technician_id',
  'scheduled_services.status',
  'scheduled_services.track_state',
  'scheduled_services.service_type',
  'scheduled_services.scheduled_date',
  'scheduled_services.window_start',
  'scheduled_services.window_end',
  'scheduled_services.customer_pick_by', 'scheduled_services.recurring_dispatch_due_date',
  'scheduled_services.arrived_at',
  'scheduled_services.notes',
  'scheduled_services.property_id', 'scheduled_services.source_estimate_id', 'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2', 'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
  'customers.first_name',
  'customers.last_name',
  conn.raw('COALESCE(scheduled_services.service_address_line1, customers.address_line1) as address_line1'),
  conn.raw('COALESCE(scheduled_services.service_address_city, customers.city) as city'),
];

// The stop the tech is at (newest arrival first), else the next open stop of
// today's route. Returns the visit row (with customer name and address) or null.
// A stop is what the tech day route counts as one: the shared live-stop
// predicates (visit-tech-relay.js liveStops: not ended, not finished by the
// tracker, no lapsed slot hold) plus a customer on the row, which leaves out a
// booking's uncommitted slot hold (customer_id is set only when it books).
async function dayStops(conn, technicianId, date) {
  if (!technicianId) return [];
  const query = conn('scheduled_services')
    .leftJoin('customers', 'customers.id', 'scheduled_services.customer_id')
    .where('scheduled_services.technician_id', technicianId)
    .where('scheduled_services.scheduled_date', date)
    .whereNotNull('scheduled_services.customer_id');
  const rows = await liveStops(query, conn, 'scheduled_services.')
    .orderByRaw(DAY_PLAN_ORDER)
    .select(...stopColumns(conn));
  return Array.isArray(rows) ? rows : [];
}

async function pickStop(conn, technicianId, now = new Date()) {
  const list = await dayStops(conn, technicianId, etDateString(now));
  const onSite = list.filter(atStop);
  if (onSite.length) return onSite.reduce((best, r) => (arrivedMs(r) > arrivedMs(best) ? r : best));
  return list[0] || null;
}

// 'HH:MM[:SS]' → '9:30 AM'. A time column is already ET wall clock.
function clock(value) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? 'PM' : 'AM'}`;
}

function windowText(stop) {
  const start = clock(stop.window_start);
  const end = clock(stop.window_end);
  if (start && end) return `${start}–${end}`;
  return start || null;
}

function present(label, value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text ? `${label}: ${text}` : null;
}

function nextStopLines(stop) {
  const name = [stop.first_name, stop.last_name].filter(Boolean).join(' ');
  const address = [stop.address_line1, stop.city].filter(Boolean).join(', ');
  return [
    present('Customer', name),
    present('Address', address),
    present('Window', windowText(stop)),
    present('Service', stop.service_type),
  ].filter(Boolean);
}

function accessLines(facts) {
  const access = facts && facts.access;
  if (!access) return ['The access notes could not be read. Check the visit brief.'];
  // codes (gate, garage, lockbox) are deliberately never read.
  const lines = [
    present('Pets', access.pets),
    present('Chemical sensitivities', access.chemicalSensitivities),
    present('Access', access.accessNotes),
    present('Parking', access.parkingNotes),
  ].filter(Boolean).map((line) => redactAccessCodes(line));
  return lines.length ? lines : ['No access notes on file.'];
}

function productNames(products) {
  return (Array.isArray(products) ? products : [])
    .map((p) => (typeof p === 'string' ? p : p && p.name))
    .filter(Boolean);
}

function lastTreatmentLines(facts) {
  const last = facts && facts.last_visit;
  // An unreadable history is "unknown", never "no earlier visit".
  if (!last && (!facts || facts.history_unavailable)) return ['The visit history could not be read. Check the visit brief.'];
  if (!last) return ['No earlier visit on this service line.'];
  const names = productNames(last.products);
  return [
    `Last visit: ${[last.date, last.type].filter(Boolean).join(' — ') || 'date not on file'}`,
    names.length ? `Products: ${names.join(', ')}` : null,
  ].filter(Boolean);
}

const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;

async function safeCount(queryFn) {
  try {
    const row = await queryFn();
    return Number((row && (row.count ?? row.c)) || 0);
  } catch {
    return null;
  }
}

async function readLandmarkLine(conn, stop) {
  try {
    const home = await readHomeNote(stop, { conn });
    const body = home && home.note && home.note.body;
    const cleaned = String(body || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;
    // Home notes are unrestricted staff text; redact codes and phone numbers before truncating.
    const safe = redactAccessCodes(cleaned).replace(PHONE_RE, '[redacted]');
    return `Landmark: ${safe.slice(0, 200)}`;
  } catch {
    return null;
  }
}

async function readStopRecord(conn, stopId) {
  try {
    const record = await conn('service_records').where({ scheduled_service_id: stopId }).orderBy('created_at', 'desc').first('id', 'technician_notes');
    return { readable: true, record };
  } catch {
    return { readable: false, record: null };
  }
}

function buildDepartureStatusLines(recState, photoState, loggedProducts) {
  const lines = [];
  if (!photoState.readable) {
    lines.push('Photos could not be verified. Check the visit screen before leaving.');
  } else if (photoState.count === 0) {
    lines.push('No service photos staged yet for this stop.');
  } else {
    lines.push(`Service photos staged: ${photoState.count}.`);
  }

  if (!recState.readable) {
    lines.push('Closeout note and products could not be verified. Check Visit Complete before leaving.');
    return lines;
  }
  if (!recState.record) {
    lines.push('Visit not submitted yet: log closeout note and products on Visit Complete before leaving.');
    return lines;
  }
  const missing = [];
  if (!String(recState.record.technician_notes || '').trim()) missing.push('closeout note');
  if (loggedProducts === null) {
    lines.push('Product usage could not be verified. Check Visit Complete before leaving.');
    return lines;
  }
  if (loggedProducts === 0) missing.push('product usage');
  lines.push(missing.length ? `Missing before leaving: ${missing.join(', ')}.` : 'Closeout note and product usage are logged.');
  return lines;
}

async function departureCheckLines(conn, stop) {
  const [landmarkLine, recState, stagedPhotos, readyImages] = await Promise.all([
    readLandmarkLine(conn, stop),
    readStopRecord(conn, stop.id),
    safeCount(() => conn('scheduled_service_photo_staging').where({ scheduled_service_id: stop.id }).count('* as count').first()),
    safeCount(() => conn('service_media').where({ scheduled_service_id: stop.id, status: 'ready', media_type: 'image' }).count('* as count').first()),
  ]);
  const rec = recState.record;
  const [recordPhotos, loggedProducts] = rec
    ? await Promise.all([
      safeCount(() => conn('service_photos').where({ service_record_id: rec.id }).count('* as count').first()),
      safeCount(() => conn('service_products').where({ service_record_id: rec.id }).count('* as count').first()),
    ])
    : [0, 0];

  const photoReadable = stagedPhotos !== null && readyImages !== null && recordPhotos !== null;
  const photoState = { readable: photoReadable, count: photoReadable ? (stagedPhotos + readyImages + recordPhotos) : 0 };
  const statusLines = buildDepartureStatusLines(recState, photoState, loggedProducts);
  const companionLines = await evaluateCompanionServices(conn, stop);
  return [landmarkLine, ...statusLines, ...companionLines].filter(Boolean);
}

async function stopAnswer(conn, kind, stop, now = new Date()) {
  if (kind === 'next_stop') {
    return { title: atStop(stop) ? 'Current stop' : 'Next stop', lines: nextStopLines(stop) };
  }
  if (kind === 'mix_sheet') {
    const sheet = await stopMixSheet(stop.id);
    return { title: INSTANT_ANSWER_KINDS.mix_sheet, lines: sheet ? [present('Service', stop.service_type), ...mixSheetLines(sheet)].filter(Boolean) : ['The mix sheet could not be read. Open the stop\'s Job tab.'] };
  }
  if (kind === 'departure_check') {
    return { title: INSTANT_ANSWER_KINDS.departure_check, lines: await departureCheckLines(conn, stop) };
  }
  if (kind === 'callback_anchor') {
    const anchor = await buildCallbackPhotoAnchor(conn, stop);
    return { title: INSTANT_ANSWER_KINDS.callback_anchor, lines: anchor.lines, photos: anchor.priorPhotos };
  }
  if (kind === 'promises') {
    return { title: INSTANT_ANSWER_KINDS.promises, lines: await evaluateArrivalPromises(conn, stop) };
  }
  if (kind === 'pre_roll') {
    return { title: INSTANT_ANSWER_KINDS.pre_roll, lines: await evaluatePreRollGate(conn, { technicianId: stop.technician_id, stop, now }) };
  }
  const facts = await deterministicVisitFacts(stop, conn);
  return {
    title: INSTANT_ANSWER_KINDS[kind],
    lines: kind === 'access_notes' ? accessLines(facts) : lastTreatmentLines(facts),
  };
}

// Said aloud, so it fails closed: a sentence that names a code, or still holds a masked value or a run of digits, is
// left out whole. What stays is the place, cut at a word.
const SPOKEN_FACT_CHARS = 120;
const NOT_SPOKEN = /\[|\b(?:codes?|passcodes?|pass ?words?|pins?|combos?|combinations?|key ?pads?|lock ?box(?:es)?)\b|(?:\d[\s-]?){3,}|[#*]\s?\d|\d\s?[#*]/i;
// The access and pet notes also hold leftovers of old calls ("caller was on her way"), so only a sentence about the way
// in, or about an animal, is said.
const WAY_IN_WORDS = /\b(?:gates?|gated|doors?|doorbell|bell|knock|keys?|unlock(?:ed)?|call ?box|entry|entrance|enter|lanai|side yard|back ?yard|fence|garage)\b/i;
const PET_WORDS = /\b(?:dogs?|cats?|pupp(?:y|ies)|kittens?|birds?|chickens?|horses?|rabbits?|tortoises?|turtles?|\d+ pets?)\b/i;
function spokenFact(value, about = /./) {
  const safe = redactAccessCodes(String(value || '')).replace(PHONE_RE, '[redacted]')
    .split(/[\n;]+|(?<=[.!?])\s+/).map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part && about.test(part) && !NOT_SPOKEN.test(part)).join('. ').replace(/([.!?])\. /g, '$1 ');
  if (safe.length <= SPOKEN_FACT_CHARS) return safe;
  const cut = safe.slice(0, SPOKEN_FACT_CHARS + 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), 0));
}

// The facts worth hearing on arrival at one visit, most important first, for services/spoken-alerts.js: a short code
// and the sentence. The caller keeps the code and never stores or logs the sentence. A part that cannot be read is
// left out.
async function houseFacts(conn, visitId) {
  const stop = await conn('scheduled_services')
    .leftJoin('customers', 'customers.id', 'scheduled_services.customer_id')
    .where('scheduled_services.id', visitId).whereNotNull('scheduled_services.customer_id')
    .first(...stopColumns(conn));
  if (!stop) return [];
  // Read for this very home: a customer's other home has its own gate, parking and pets.
  const [prefs, promises, home] = await Promise.all([
    require('./visit-customer-info').readVisitHomePrefs(conn, stop).catch(() => null),
    openArrivalPromises(conn, stop).catch(() => []),
    readHomeNote(stop, { conn }).catch(() => null),
  ]);
  const count = Number(prefs?.pet_count) || 0;
  return [
    ['pet', 'Pets', prefs?.pet_details || (count > 0 && `${count} ${count === 1 ? 'pet' : 'pets'}`), PET_WORDS],
    ['way_in', 'Way in', prefs?.access_notes, WAY_IN_WORDS],
    ['parking', 'Parking', prefs?.parking_notes],
    ['promise', 'We promised', promises[0]],
    ['house_note', 'House note', home?.note?.body],
  ].flatMap(([code, label, value, about]) => {
    const text = spokenFact(value, about);
    return text ? [{ code, say: `${label}: ${text}` }] : [];
  });
}

async function answer(conn, kind, { technicianId, now = new Date() } = {}) {
  if (!Object.prototype.hasOwnProperty.call(INSTANT_ANSWER_KINDS, kind)) {
    throw new Error(`Unknown instant answer kind: ${kind}`);
  }
  const stop = await pickStop(conn, technicianId, now);
  if (!stop) {
    return { kind, title: 'No stop', lines: ['No more stops on your route today.'], visitId: null };
  }
  const body = await stopAnswer(conn, kind, stop, now);
  return { kind, title: body.title, lines: body.lines, ...(body.photos ? { photos: body.photos } : {}), visitId: stop.id };
}

module.exports = { INSTANT_ANSWER_KINDS, dayStops, atStop, pickStop, answer, houseFacts, _test: { DAY_PLAN_ORDER, spokenFact, WAY_IN_WORDS, PET_WORDS } };
