'use strict';

/**
 * The "Before you go" box on a stop: what a caller told us about getting in (owner 2026-12-22, "build").
 *
 * Read from the extraction each call already stores (call_log.ai_extraction_enriched). No model call, no message, and no copy
 * of the words: visit_call_note_marks holds only what staff decided about a line.
 *
 *   a line shows ON the stop when the call's house is the visit's house and the call booked exactly this one visit, or it came
 *   from the customer's own number and exactly one visit fits; or when the office put it there.
 *   everything else is an OFFER, and only the office sees it: several visits fit, no visit yet (kept 60 days), the house is
 *   unclear, or the caller used another number. A call about another house shows nothing here.
 *
 * A PERSON who will be there, or the tenant, shows by name when the call clearly belongs to this one visit (owner 2026-12-28,
 * "Yes": no office tap). Anyone else is an offer. A read saves nothing: the office's tap, or the technician's own Call or Text,
 * saves the visit's on-site contact with no automatic texts. A contact staff entered is never replaced.
 *
 * What a technician gets is cut on the server: no money, no run of 3+ digits, no link, no access code (the screen the texts to
 * a technician use), no offer, and nothing once the visit has ended. The person's phone goes only to a technician who holds
 * their own Waves line, on their own stop (owner 2026-12-28: "If they're on their line, yes").
 */
const crypto = require('node:crypto');
const db = require('../models/db');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const onsite = require('./onsite-contact');
const { mapSecondaryContactsToLegacy, mapSecondaryContactToLegacy } = require('../utils/extraction-compat');
const { homesDiffer } = require('./customer-address-fanout');
const { etDateString, etCalendarDayOf, addETDays, validCalendarDate } = require('../utils/datetime-et');
const {
  isTechnicianRequest, technicianCurrentVisitFilter, lockOwnedLiveVisit, redactFreeTextAccessCodes, loadActiveHomesByCustomerIds,
  TECH_ACCESS_CODE_ENDED_STATUSES, TECH_DEAD_ASSIGNMENT_STATUSES,
} = require('./technician-visit-scope');

const MARKS = 'visit_call_note_marks';
const HOLD_DAYS = 60;
// Past this a note is likely stale ("snake in the garage" on a visit 99 days later, 90-day replay): the office is asked instead.
const FRESH_DAYS = 14;
const READ_DAYS = 180;
const MAX_LINES = 11;
const MAX_OFFERS = 6;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VISIT_COLS = ['id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'created_at', 'property_id', 'source_call_log_id',
  'parent_service_id', 'recurring_parent_id', 'followup_source_service_id',
  'source_estimate_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip'];
// Never offered as the person to call (owner brief): buyers, agents, lenders and anyone whose role is unclear. A gift stays a surprise.
const NEVER_OFFER_ROLES = new Set(['home_buyer', 'real_estate_agent', 'lender', 'unknown']);
const GIFT_RE = /\b(?:gift|surprise)\w*\b/i;
const ONSITE_ROLE = { tenant: 'tenant', property_manager: 'property_manager', spouse_partner: 'relative', family_member: 'relative' };
const CALLER_WORDS = { spouse_partner: 'spouse', property_manager: 'property manager', real_estate_agent: 'agent', home_buyer: 'buyer', family_member: 'family', hoa_board_member: 'HOA' };
const REFUSALS = {
  not_found: [404, 'That note is no longer on this visit. Refresh and try again.'],
  forbidden: [403, 'Only the office can do that.'],
  bad_action: [400, 'Unknown action.'],
  contact_exists: [409, 'This visit already has an on-site contact. Edit the visit to change it.'],
};
const refuse = (code) => Object.assign(new Error(REFUSALS[code][1]), { status: REFUSALS[code][0], code, isOperational: true });

const clean = (value, max = 400) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const dayOf = (value) => etCalendarDayOf(value);
const nameKey = (name) => clean(name).toLowerCase();
const same = (a, b) => String(a || '') === String(b || '');
const isEnded = (status) => TECH_ACCESS_CODE_ENDED_STATUSES.includes(String(status || ''));

// ---- which house -------------------------------------------------------------------------------------------------------------

const addressRow = (a = {}) => ({ address_line1: a.street_line_1 || a.raw_text, address_line2: a.street_line_2, city: a.city, zip: a.postal_code });
const visitStamp = (v) => ({ address_line1: v.service_address_line1, address_line2: v.service_address_line2, city: v.service_address_city, zip: v.service_address_zip });

// { id } = exactly one saved house, { elsewhere } = a street none of them has, {} = unclear.
function houseFor(address, homes) {
  if (!clean(address.address_line1)) return homes.length === 1 ? { id: homes[0].id } : {};
  const exact = homes.filter((home) => !homesDiffer(address, home));
  if (exact.length === 1) return { id: exact[0].id };
  // The unit alone may be what differs ("Unit B" on a house saved as "Unit A And B"): unclear, never another house.
  const noUnit = (row) => ({ ...row, address_line2: null });
  const sameStreet = homes.some((home) => !homesDiffer(noUnit(address), noUnit(home)));
  return sameStreet || homes.length === 0 ? {} : { elsewhere: true };
}

function callHouse(extraction, homes) {
  const property = extraction.property || {};
  if (Array.isArray(property.additional_properties) && property.additional_properties.length) return {};
  return houseFor(addressRow(property.service_address || {}), homes);
}

function visitHouse(visit, homes) {
  if (visit.property_id) return homes.some((home) => same(home.id, visit.property_id)) ? { id: visit.property_id } : {};
  if (visit.source_estimate_id && !visit.service_address_line1) return {};
  return houseFor(visitStamp(visit), homes);
}

// ---- which visit -------------------------------------------------------------------------------------------------------------

// The visits a call itself booked, without the ones booked only as a follow-up of another of them.
function bookedBy(call, visits) {
  const booked = visits.filter((v) => same(v.source_call_log_id, call.id));
  const ids = new Set(booked.map((v) => v.id));
  return booked.filter((v) => ![v.parent_service_id, v.recurring_parent_id, v.followup_source_service_id].some((id) => id && id !== v.id && ids.has(id)));
}

// The visits already on the books when the call came in, from that day on. Only the customer's own number says so by itself.
function openAtCall(call, ctx) {
  if (!callerIsCustomer(call, ctx)) return [];
  const callDay = dayOf(call.created_at);
  return ctx.visits.filter((v) => new Date(v.created_at) <= new Date(call.created_at) && dayOf(v.scheduled_date) >= callDay);
}
const isFresh = (call, visit) => dayOf(visit.scheduled_date) <= etDateString(addETDays(new Date(call.created_at), FRESH_DAYS));

// The one visit a call's lines belong to, or null. Finished visits still count, so a line never slides to the next visit of a
// series when the first one is done. Two services at one house on one day are one stop: the first booked carries the lines.
function visitForCall(call, ctx) {
  const house = callHouse(call.x, ctx.homes);
  if (!house.id) return null;
  const booked = bookedBy(call, ctx.visits);
  // A visit whose own house is unclear could be the one meant: it is kept, so the office picks.
  const possible = (booked.length ? booked : openAtCall(call, ctx))
    .map((visit) => ({ visit, at: visitHouse(visit, ctx.homes) }))
    .filter(({ at }) => !at.elsewhere && (!at.id || same(at.id, house.id)));
  const oneStop = possible.length && possible.every(({ visit, at }) => at.id && dayOf(visit.scheduled_date) === dayOf(possible[0].visit.scheduled_date));
  // Judged on the one stop left, after the house: a visit soon at another house never makes this one fresh.
  if (!oneStop || (!booked.length && !isFresh(call, possible[0].visit))) return null;
  return possible.map(({ visit }) => visit).sort((x, y) => new Date(x.created_at) - new Date(y.created_at) || String(x.id).localeCompare(String(y.id)))[0].id;
}

const callerPhone = (call) => (call.direction === 'outbound' ? call.to_phone : call.from_phone);
const callerIsCustomer = (call, ctx) => Boolean(ctx.customerPhoneKey) && onsite.phoneKeyOf(callerPhone(call)) === ctx.customerPhoneKey;

// ---- what was said -----------------------------------------------------------------------------------------------------------

// Important only (owner 2026-12-22: "i dont want ot overload the tech with nonsense, just important items"). The stored access
// note is often small talk ("caller will be home all day"): a sentence stays when it says how to get in, who opens up, how to
// find the door, or not to go in. The rest stays on the call itself.
const WAY_IN_RE = new RegExp([
  'gate[ds]?', 'lock ?box', 'locks?', 'locked', 'unlock(?:ed)?', 'key(?:s|pad|less)?', '(?:pass)?codes?', 'guard(?:ed)?', 'attendant',
  'let (?:\\S+ ){1,3}in', '(?:provide|give|arrange) (?:\\S+ )?access', 'open the (?:door|house|garage)', '(?:side|back|garage) (?:door|entrance)',
  'meet', 'call (?:\\S+ ){1,3}(?:before|first|when|on|upon)', 'text (?:\\S+ )?(?:before|when)',
  'not (?:to )?(?:enter|go in|be (?:home|there|present))', "won't be (?:home|there)", 'no ?(?:body|one)', 'do not', "don't", 'beware', 'aggressive', 'bites?',
  'cul-de-sac', 'house number', 'access', 'walkway', 'driveway', 'park(?:ing|ed)?', '(?:in|around) (?:the |to the )?(?:back|side|rear)',
  '(?:front|rear) (?:door|entrance)', 'entrance', 'elevator', 'stair(?:s|way|case)', 'upstairs', 'doorbell', 'buzzer', 'ring', 'knock',
].map((word) => `\\b(?:${word})\\b`).join('|'), 'i');
const NO_ANIMAL_RE = /\b(?:not (?:stated|specified|named|given)|unspecified|unknown)\b/i;
const sentences = (text) => String(text || '').split(/(?<=[.!?])\s+/).filter(Boolean);
// The call reader parts its facts with " | ": each is a sentence of its own, so one with a code never takes the others with it.
const facts = (text) => clean(text).replace(/[.\s]*\|\s*/g, '. ');
const wayIn = (text) => sentences(facts(text).replace(/\u2019/g, "'")).filter((part) => WAY_IN_RE.test(part)).join(' ');

// "roaches_german" reads as "German roaches", "rodents_rats" as "rats".
function pestName(type) {
  const [group, kind] = String(type || '').split('_');
  if (!group || ['unspecified', 'other'].includes(group)) return 'Pest';
  if (!/^(?:ants|roaches|rodents|termites|spiders|bees)$/.test(group)) return String(type).replace(/_lawn$/, '').replace(/_/g, ' ');
  if (!kind || kind === 'general') return group;
  return group === 'rodents' ? kind : `${kind === 'german' ? 'German' : kind} ${group}`;
}
// Where it was seen, since when and what they tried. Each is its own sentence, so the technician's screen can drop one alone.
function pestText(list) {
  return (Array.isArray(list) ? list : []).map((pest) => {
    const [where, since, tried] = [pest?.location_on_property, pest?.first_observed, pest?.prior_treatment_attempts]
      .map((text) => clean(text, 140).replace(/[.\s]+$/, ''));
    if (!where && !since && !tried) return '';
    const name = pestName(pest.pest_type);
    return [`${name[0].toUpperCase()}${name.slice(1)}${where ? `: ${where}` : ''}.`, since && `First seen: ${since}.`, tried && `Tried: ${tried}.`].filter(Boolean).join(' ');
  }).filter(Boolean).join(' ');
}
const PREFERS = { sms: 'Prefers a text', phone: 'Prefers a call', email: 'Prefers email' };
const shortDate = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const daysAhead = (days) => (Array.isArray(days) ? days : []).filter((day) => validCalendarDate(day) && day >= etDateString()).sort().map(shortDate).join(', ');
// About the job, not the way in: the newest call's word stands, and the office is not asked about these one by one.
const DETAIL_KEYS = new Set(['pest', 'contact_by', 'away']);
// What each side said they would do, while it is open (owner 2026-12-28: only what is about this visit). The office's own
// follow-ups (a quote, a confirmation, a call back, paperwork) are other kinds, and never come here.
const SAID_KINDS = ['technician_follow_up', 'other'];
const saidText = (rows, party) => rows.filter((row) => row.party === party).map((row) => clean(row.description, 200).replace(/([^.!?])$/, '$1.')).join(' ');

function noteLines(x, said = []) {
  const p = x.property || {};
  const pets = p.pets_on_property || {};
  return [
    { key: 'access', label: 'Getting in', text: wayIn(p.access_notes) },
    { key: 'pets', label: 'Pets', text: pets.present === true && !NO_ANIMAL_RE.test(pets.species_notes || '') ? facts(pets.species_notes) : '' },
    { key: 'people', label: 'People at home', text: clean(p.household_children_or_elderly) },
    { key: 'no_spray', label: 'Do not spray', text: clean(p.no_spray_areas) },
    { key: 'sensitivity', label: 'Sensitive to sprays', text: clean(p.chemical_sensitivity_note) },
    { key: 'pest', label: 'What they saw', text: pestText(x.service_request?.pests_observed) },
    { key: 'contact_by', label: 'Reaching them', text: PREFERS[x.caller?.preferred_contact_method] || '' },
    { key: 'away', label: 'Days that do not work', text: daysAhead(x.scheduling?.blackout_dates) },
    { key: 'we_said', label: 'We said we would', text: saidText(said, 'waves') },
    { key: 'they_said', label: 'They said they would', text: saidText(said, 'customer') },
  ].filter((line) => line.text);
}

// The key carries a hash, never digits: a changed number is a different person to decide about. No number: the name stands in.
const contactKey = (phoneKey) => `contact:${crypto.createHash('sha256').update(phoneKey).digest('hex').slice(0, 16)}`;
const personKey = (p) => contactKey(p.phoneKey || `name:${p.name.toLowerCase()}`);

// A tenant who called us on their own phone is the person at the house, and that phone is theirs (owner 2026-12-28).
function tenantCaller(call) {
  const c = call.x.caller || {};
  if (c.relationship_to_property !== 'tenant') return [];
  const phone = c.caller_id_disclaimed ? c.phone_e164 : callerPhone(call);
  const p = { role: 'tenant', name: clean([c.first_name, c.last_name].filter(Boolean).join(' ') || c.name_full, 120), phone, phoneKey: onsite.phoneKeyOf(phone) };
  return p.name && p.phoneKey && !TWILIO_NUMBERS.isInternalNumber(onsite.toE164(phone)) ? [p] : [];
}

function namedPeople(call) {
  const { x } = call;
  const list = mapSecondaryContactsToLegacy(x.secondary_contacts);
  const people = list.length ? list : [mapSecondaryContactToLegacy(x.secondary_contact)].filter(Boolean);
  const words = [x.meta?.call_summary, x.property?.access_notes, ...people.map((p) => p.notes)].join(' ');
  if (GIFT_RE.test(words)) return [];
  const own = new Set([call.from_phone, call.to_phone, x.caller?.phone_e164, x.caller?.text_phone_e164].map(onsite.phoneKeyOf));
  const named = people.filter((p) => !NEVER_OFFER_ROLES.has(p.role) && p.is_billing_party !== true)
    .map((p) => ({ ...p, name: clean([p.first_name, p.last_name].filter(Boolean).join(' '), 120), phoneKey: onsite.phoneKeyOf(p.phone) }))
    .filter((p) => p.name && (!p.phoneKey || (!own.has(p.phoneKey) && !TWILIO_NUMBERS.isInternalNumber(onsite.toE164(p.phone)))));
  return [...tenantCaller(call), ...named];
}

function saidBy(call) {
  const caller = call.x.caller || {};
  const role = caller.relationship_to_property;
  const word = role && role !== 'unknown' && role !== 'other' ? CALLER_WORDS[role] || String(role).replace(/_/g, ' ') : '';
  const name = clean(caller.first_name || caller.name_full, 40) || 'Caller';
  return word ? `${name} (${word})` : name;
}
const origin = (call) => ({ callId: call.id, saidBy: saidBy(call), saidOn: dayOf(call.created_at) });

// Staff numbers on file, by key (the ones in the settings are isInternalNumber): a caller who names one of us is not naming a way in.
async function staffPhoneKeys(conn) {
  const rows = await conn('technicians').whereNotNull('phone').select('phone');
  return new Set(rows.map((r) => onsite.phoneKeyOf(r.phone)));
}

// ---- one read of everything the box needs ------------------------------------------------------------------------------------

async function loadContext(conn, visit) {
  const customerId = visit.customer_id;
  const since = addETDays(new Date(), -READ_DAYS);
  const [calls, visits, homesMap, customer, contact, staffKeys, said] = await Promise.all([
    conn('call_log').where({ customer_id: customerId, v2_extraction_status: 'valid' }).whereNotNull('ai_extraction_enriched')
      .where((q) => { q.where('created_at', '>=', since); if (visit.source_call_log_id) q.orWhere({ id: visit.source_call_log_id }); })
      .orderBy('created_at', 'desc').limit(40)
      .select('id', 'direction', 'from_phone', 'to_phone', 'created_at', 'ai_extraction_enriched as x'),
    conn('scheduled_services').where({ customer_id: customerId }).whereNotIn('status', TECH_DEAD_ASSIGNMENT_STATUSES)
      .where('scheduled_date', '>=', etDateString(since)).select(VISIT_COLS),
    loadActiveHomesByCustomerIds(conn, [customerId]),
    conn('customers').where({ id: customerId }).first('phone', 'first_name', 'last_name', 'address_line1', 'address_line2', 'city', 'zip'),
    conn(onsite.TABLE).where({ scheduled_service_id: visit.id }).first('phone_key', 'name'),
    staffPhoneKeys(conn),
    require('./call-commitments').listOpenCommitments(conn, { customerId, kinds: SAID_KINDS, withBooked: true, limit: 200 }),
  ]);
  if (!homesMap) throw Object.assign(new Error('homes unreadable'), { code: 'HOMES_UNREADABLE' });
  const saved = homesMap.get(customerId) || [];
  const homes = saved.length || !clean(customer?.address_line1) ? saved : [{ id: 'on_file', ...customer }];
  const usable = calls.filter((c) => c.x && typeof c.x === 'object' && c.x.meta?.is_spam !== true)
    .map((c) => ({ ...c, said: said.filter((row) => same(row.call_log_id, c.id)) }));
  const marks = usable.length ? await conn(MARKS).whereIn('call_log_id', usable.map((c) => c.id)) : [];
  return { calls: usable, visits, homes, marks, contact, staffKeys, customerPhoneKey: onsite.phoneKeyOf(customer?.phone),
    customerName: nameKey([customer?.first_name, customer?.last_name].join(' ')) };
}

const markOf = (ctx, call, key, visitId) => ctx.marks.find((m) => same(m.call_log_id, call.id) && m.note_key === key && same(m.scheduled_service_id, visitId));
const decided = (ctx, call, key) => ctx.marks.some((m) => same(m.call_log_id, call.id) && m.note_key === key);

function linesFor(visit, ctx) {
  const out = [];
  const told = new Set();
  for (const call of ctx.calls) {
    const auto = same(visitForCall(call, ctx), visit.id);
    for (const line of noteLines(call.x, call.said)) {
      if (told.has(line.key)) continue;
      const mark = markOf(ctx, call, line.key, visit.id);
      if (mark ? mark.state === 'dismissed' : !auto) continue;
      out.push({ ...origin(call), ...line, state: mark?.state || 'on_visit', confirmed: Boolean(mark?.confirmed_at) });
      if (DETAIL_KEYS.has(line.key)) told.add(line.key);
    }
  }
  return out;
}

// Never the customer (by number, or by name when no number was given) and never one of us.
const peopleOn = (call, ctx) => namedPeople(call).filter((p) => (p.phoneKey
  ? p.phoneKey !== ctx.customerPhoneKey && !ctx.staffKeys.has(p.phoneKey) : nameKey(p.name) !== ctx.customerName));
const willBeThere = (p) => p.on_site === true || p.role === 'tenant';

// The person this stop shows while nobody is saved on it: said on a call that clearly belongs to this visit, or, with no number
// to save, put on it by the office. A tap on them anywhere (Not needed, or saved and later taken off) ends it.
function shownPerson(visit, ctx) {
  if (ctx.contact) return null;
  for (const call of ctx.calls) {
    const auto = same(visitForCall(call, ctx), visit.id);
    for (const p of peopleOn(call, ctx).filter(willBeThere)) {
      const key = personKey(p);
      const put = !p.phoneKey && markOf(ctx, call, key, visit.id)?.state === 'on_visit';
      if (put || (auto && !decided(ctx, call, key))) return { ...p, key, from: origin(call), callId: call.id };
    }
  }
  return null;
}

// May the office be offered this call on this visit? Same house, or a house nobody can tell (its address is then shown).
function offerable(call, visit, ctx) {
  if (isEnded(visit.status) || new Date(call.created_at) < addETDays(new Date(), -HOLD_DAYS)) return false;
  if (dayOf(visit.scheduled_date) < dayOf(call.created_at)) return false;
  const [from, to] = [callHouse(call.x, ctx.homes), visitHouse(visit, ctx.homes)];
  if (from.elsewhere || to.elsewhere) return false;
  return !from.id || !to.id || same(from.id, to.id);
}

const personOffer = (p, key) => ({ key, label: p.phoneKey ? 'Call to get in' : 'At the house', person: p, text: clean(p.notes) });
const personOffers = (call, ctx, target) => (ctx.contact ? [] : peopleOn(call, ctx)).filter((p) => p.phoneKey || (!target && willBeThere(p)))
  .map((p) => personOffer(p, personKey(p)));

function callOffers(call, visit, ctx) {
  const target = visitForCall(call, ctx);
  if (target && !same(target, visit.id)) return [];
  const address = callHouse(call.x, ctx.homes).id ? null : clean(call.x.property?.service_address?.raw_text, 120) || 'House not clear on the call';
  return [...personOffers(call, ctx, target), ...(target ? [] : noteLines(call.x).filter((line) => !DETAIL_KEYS.has(line.key)))]
    .filter((offer) => !decided(ctx, call, offer.key))
    .map((offer) => ({ ...origin(call), address, ...offer }));
}
// Whoever the stop shows is always here for the office, however old the call: Not needed is how a name heard wrong comes off.
function offersFor(visit, ctx) {
  const seen = isEnded(visit.status) ? null : shownPerson(visit, ctx);
  const rest = ctx.calls.filter((call) => offerable(call, visit, ctx)).flatMap((call) => callOffers(call, visit, ctx)).filter((offer) => offer.key !== seen?.key);
  return seen ? [{ ...seen.from, address: null, ...personOffer(seen, seen.key), techSees: true }, ...rest] : rest;
}

// The last on-site contact used at this same house, with its date: one tap, never automatic.
async function lastContactOffer(conn, visit, ctx) {
  const house = visitHouse(visit, ctx.homes).id;
  if (ctx.contact || !house || isEnded(visit.status)) return null;
  const rows = await conn(`${onsite.TABLE} as oc`).join('scheduled_services as s', 's.id', 'oc.scheduled_service_id')
    .where({ 's.customer_id': visit.customer_id, 's.status': 'completed' }).whereNot('s.id', visit.id)
    .orderBy('s.scheduled_date', 'desc').limit(10)
    .select(VISIT_COLS.map((c) => `s.${c}`).concat('oc.name', 'oc.phone_e164', 'oc.role'));
  const last = rows.find((row) => same(visitHouse(row, ctx.homes).id, house));
  return last ? { key: 'last_contact', fromVisitId: last.id, label: 'On-site contact last time', usedOn: dayOf(last.scheduled_date),
    person: { name: last.name, phone: last.phone_e164, onsiteRole: last.role } } : null;
}

// Where the visit's saved contact came from, when it is a person a call named.
function contactOrigin(visit, ctx) {
  if (!ctx.contact) return null;
  const key = contactKey(ctx.contact.phone_key);
  const mark = ctx.marks.find((m) => same(m.scheduled_service_id, visit.id) && m.note_key === key);
  const call = mark && ctx.calls.find((c) => same(c.id, mark.call_log_id));
  if (!call) return null;
  const said = namedPeople(call).find((p) => p.phoneKey === ctx.contact.phone_key);
  return { ...origin(call), key, name: ctx.contact.name, text: clean(said?.notes), state: mark.state, confirmed: Boolean(mark.confirmed_at) };
}

// ---- what each role may read -------------------------------------------------------------------------------------------------

// Whole sentences are dropped, never patched: half a sentence with its number cut out can say the opposite.
function technicianText(text, codes) {
  const { screenBodyForTechnician } = require('./tech-visit-texts');
  const { moneyFree } = require('./visit-customer-asked');
  // A sentence the code redactor would change held a code: it goes whole, like one with a price or a number in it.
  const parts = sentences(text);
  const kept = parts.filter((part) => redactFreeTextAccessCodes(part) === part && moneyFree(part) && screenBodyForTechnician(part, { codes }) === 'ok');
  return { text: kept.join(' '), withheld: kept.length < parts.length, heldCode: redactFreeTextAccessCodes(text) !== String(text || '') };
}

async function technicianLines(conn, visit, lines) {
  const codes = await require('./tech-visit-texts').readStoredCodes(conn, visit.customer_id);
  if (codes === false) throw Object.assign(new Error('stored codes unreadable'), { code: 'CODES_UNREADABLE' });
  return lines.filter((line) => line.state !== 'wrong').map((line) => {
    const said = technicianText(line.saidBy, codes);
    return { ...line, ...technicianText(line.text, codes), saidBy: said.withheld ? 'Caller' : said.text };
  });
}

const PERSON_ROLE_LABELS = { landlord: 'Landlord', home_seller: 'Seller' };
const officeText = (text) => redactFreeTextAccessCodes(text).replace(/\[redacted\]/gi, '(hidden)');
const officePerson = (p) => ({
  name: p.name, phone: p.phone ? onsite.formatDisplayPhone(onsite.toE164(p.phone)) : null,
  roleLabel: onsite.formatRoleLabel(p.onsiteRole || ONSITE_ROLE[p.role]) || PERSON_ROLE_LABELS[p.role] || 'Other',
});
const officeOffer = ({ person, ...offer }) => ({ ...offer, ...(offer.text ? { text: officeText(offer.text) } : {}), ...(person ? { person: officePerson(person) } : {}) });

// A number that is also another customer's own: the office is told before it taps.
async function markOtherCustomers(conn, visit, offers) {
  const phones = offers.filter((o) => o.person?.phone).map((o) => onsite.toE164(o.person.phone)).filter(Boolean);
  if (!phones.length) return offers;
  const rows = await conn('customers').whereIn('phone', phones).whereNot({ id: visit.customer_id }).whereNull('deleted_at').select('phone');
  const taken = new Set(rows.map((row) => onsite.phoneKeyOf(row.phone)));
  return offers.map((o) => (o.person?.phone && taken.has(onsite.phoneKeyOf(o.person.phone)) ? { ...o, otherCustomer: true } : o));
}

// Lines marked wrong never use up a place a live line needs: a technician does not get them, the office gets them last.
function shortList(lines, tech) {
  const live = lines.filter((line) => line.state !== 'wrong');
  if (!tech && lines.length <= MAX_LINES) return lines;
  return [...live, ...(tech ? [] : lines.filter((line) => line.state === 'wrong'))].slice(0, MAX_LINES);
}

// A person a call named, in the shape of the visit's saved on-site contact.
async function personCard(conn, visit, person, { includePhone }) {
  const role = ONSITE_ROLE[person.role] || null;
  const card = { name: person.name, role, roleLabel: officePerson(person).roleLabel };
  if (!includePhone || !person.phoneKey) return card;
  const phone = onsite.toE164(person.phone);
  return { ...card, phone, formattedPhone: onsite.formatDisplayPhone(phone),
    smsOptedOut: await onsite.isOnSiteSmsBlocked({ phoneE164: phone, customerId: visit.customer_id, conn }) };
}

// Who a technician sees on their own stop, saved or named on a call. The number only with a Waves line to call it from.
async function technicianContact(conn, visit, ctx, req) {
  const person = shownPerson(visit, ctx);
  if (!ctx.contact && !person) return null;
  const includePhone = Boolean(await require('./tech-line').techLineContext(req.technicianId));
  const card = person ? await personCard(conn, visit, person, { includePhone })
    : (await onsite.loadOnSiteContactsByVisitIds(conn, [visit], { includePhone })).get(String(visit.id));
  if (!card) return null;
  const name = redactFreeTextAccessCodes(card.name);
  return person && name !== card.name ? null : { ...card, name };
}

/** The box for one visit row the caller may already read. A technician's answer holds no offer, price or code. */
async function boxForVisit(conn, visit, req) {
  const tech = isTechnicianRequest(req);
  if (!visit.customer_id || (tech && isEnded(visit.status))) return { lines: [], contact: null, offers: [], onSiteContact: null };
  const ctx = await loadContext(conn, visit);
  const lines = shortList(linesFor(visit, ctx), tech);
  const contact = contactOrigin(visit, ctx);
  if (tech) {
    const [shown, onSiteContact] = await Promise.all([
      technicianLines(conn, visit, contact ? [...lines, { ...contact, isContact: true }] : lines), technicianContact(conn, visit, ctx, req)]);
    const person = shown.find((line) => line.isContact) || null;
    return { lines: shown.filter((line) => !line.isContact), contact: person, offers: [], onSiteContact };
  }
  const last = await lastContactOffer(conn, visit, ctx);
  const found = [...offersFor(visit, ctx), ...(last ? [last] : [])].slice(0, MAX_OFFERS);
  const [offers, onSiteContact] = await Promise.all([
    markOtherCustomers(conn, visit, found), onsite.loadSingleOnSiteContactForRequest(conn, visit, req)]);
  return { lines: lines.map((line) => ({ ...line, text: officeText(line.text) })), contact: contact && { ...contact, text: officeText(contact.text) }, offers: offers.map(officeOffer), onSiteContact };
}

async function readBox(req, visitId, conn = db) {
  if (!UUID_RE.test(String(visitId))) return null;
  const owned = () => conn('scheduled_services').where({ 'scheduled_services.id': visitId })
    .modify((q) => technicianCurrentVisitFilter(req, q)).first(VISIT_COLS.map((c) => `scheduled_services.${c}`));
  const visit = await owned();
  if (!visit) return null;
  const box = await boxForVisit(conn, visit, req);
  // Reassigned, ended or moved to another customer while this ran: nothing goes out.
  const still = await owned();
  return still && same(still.customer_id, visit.customer_id) && still.status === visit.status ? box : null;
}

// ---- taps --------------------------------------------------------------------------------------------------------------------

// The office's one tap. No automatic texts, and a contact already on the visit is never replaced.
async function putPersonOnVisit(trx, req, visit, person) {
  const role = person.onsiteRole !== undefined ? person.onsiteRole : ONSITE_ROLE[person.role] || 'other';
  const parsed = onsite.parseOrThrowOnSiteContact({ name: person.name, phone: person.phone, role });
  const saved = await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: visit.id, parsed, updatedBy: req.technicianId, mode: 'edit', onlyIfEmpty: true });
  if (!saved.changed) throw refuse('contact_exists');
}

const writeMark = (trx, req, visitId, { callId, key }, fields) => trx(MARKS)
  .insert({ scheduled_service_id: visitId, call_log_id: callId, note_key: key, state: 'on_visit', marked_by: req.technicianId || null, marked_by_role: req.techRole || null, ...fields })
  .onConflict(['scheduled_service_id', 'call_log_id', 'note_key'])
  .merge({ ...fields, marked_by: req.technicianId || null, marked_by_role: req.techRole || null, updated_at: trx.fn.now() });

const LINE_ACTIONS = { done: () => ({ state: 'done' }), wrong: () => ({ state: 'wrong' }), reopen: () => ({ state: 'on_visit' }), confirm: (trx) => ({ confirmed_at: trx.fn.now() }) };
const TECH_ACTIONS = new Set(['done', 'wrong', 'reopen']);

async function markLine(trx, req, visit, ctx, tap) {
  const shown = [...linesFor(visit, ctx), contactOrigin(visit, ctx)].filter(Boolean);
  if (!shown.some((line) => same(line.callId, tap.callId) && line.key === tap.key)) throw refuse('not_found');
  await writeMark(trx, req, visit.id, tap, LINE_ACTIONS[tap.action](trx));
}

async function answerOffer(trx, req, visit, ctx, tap) {
  if (tap.key === 'last_contact') {
    const last = await lastContactOffer(trx, visit, ctx);
    if (!last || tap.action !== 'put_on') throw refuse('not_found');
    return putPersonOnVisit(trx, req, visit, last.person);
  }
  const offer = offersFor(visit, ctx).find((o) => same(o.callId, tap.callId) && o.key === tap.key);
  if (!offer) throw refuse(ctx.contact && String(tap.key).startsWith('contact:') ? 'contact_exists' : 'not_found');
  if (tap.action === 'put_on' && offer.person?.phoneKey) await putPersonOnVisit(trx, req, visit, offer.person);
  return writeMark(trx, req, visit.id, tap, { state: tap.action === 'put_on' ? 'on_visit' : 'dismissed' });
}

// House lock order: the customer first, then the visit.
async function lockedVisit(trx, req, visitId) {
  const peek = await trx('scheduled_services').where({ id: visitId }).first('customer_id');
  if (peek?.customer_id) await trx('customers').where({ id: peek.customer_id }).forShare().first('id');
  const visit = await lockOwnedLiveVisit(trx, req, visitId, VISIT_COLS);
  if (!visit.customer_id || !same(visit.customer_id, peek?.customer_id)) throw refuse('not_found');
  return { visit, ctx: await loadContext(trx, visit) };
}

/** The technician's Call or Text: saves the person this stop shows from a call, so the line has somebody to reach. */
async function savePersonFromCall(req, visitId, conn = db) {
  return conn.transaction(async (trx) => {
    const { visit, ctx } = await lockedVisit(trx, req, visitId);
    const person = shownPerson(visit, ctx);
    if (!person?.phoneKey) return false;
    await putPersonOnVisit(trx, req, visit, person);
    await writeMark(trx, req, visit.id, person, { state: 'on_visit' });
    return true;
  });
}

/** One tap: done | wrong | reopen (technician or office), confirm | put_on | dismiss (office). Re-read under the visit's lock. */
async function tapBox(req, visitId, tap, conn = db) {
  if (!UUID_RE.test(String(visitId))) throw refuse('not_found');
  const isLine = Object.prototype.hasOwnProperty.call(LINE_ACTIONS, tap.action);
  if (!isLine && !['put_on', 'dismiss'].includes(tap.action)) throw refuse('bad_action');
  if (isTechnicianRequest(req) && !TECH_ACTIONS.has(tap.action)) throw refuse('forbidden');
  await conn.transaction(async (trx) => {
    const { visit, ctx } = await lockedVisit(trx, req, visitId);
    await (isLine ? markLine : answerOffer)(trx, req, visit, ctx, tap);
  });
  return readBox(req, visitId, conn);
}

/** Same job, new visit row: carry the contact and every line that was on the old visit. A series' next visit never calls this. */
async function copyForReplacement(trx, { fromVisitId, toVisitId }) {
  await onsite.copyOnSiteContactForReplacement(trx, { fromVisitId, toVisitId });
  const visit = await trx('scheduled_services').where({ id: fromVisitId }).first(VISIT_COLS);
  if (!visit?.customer_id) return 0;
  const ctx = await loadContext(trx, visit);
  const carried = [...linesFor(visit, ctx), contactOrigin(visit, ctx)].filter(Boolean);
  for (const line of carried) {
    const old = ctx.marks.find((m) => same(m.scheduled_service_id, visit.id) && same(m.call_log_id, line.callId) && m.note_key === line.key);
    await writeMark(trx, { technicianId: old?.marked_by, techRole: old?.marked_by_role }, toVisitId, line, { state: line.state, confirmed_at: old?.confirmed_at || null });
  }
  const person = shownPerson(visit, ctx);
  if (person) {
    if (person.phoneKey) await putPersonOnVisit(trx, {}, { id: toVisitId }, person);
    await writeMark(trx, {}, toVisitId, person, { state: 'on_visit' });
  }
  return carried.length;
}

module.exports = { readBox, tapBox, savePersonFromCall, copyForReplacement, _test: { houseFor, visitForCall, linesFor, offersFor, namedPeople, noteLines, technicianText, contactKey, loadContext, boxForVisit } };
