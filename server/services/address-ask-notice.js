/**
 * The "check this address" box on New Appointment and the estimate screen.
 *
 * One answer for both screens (owner 2026-12-24): given the customer's OPEN
 * address cards and the service address that is SELECTED on the screen, say
 * what is wrong with that address, or nothing. A card alone is not a problem:
 * most are filed because a call never stated a street.
 *
 * Google or a county parcel finding a house never proves it is this
 * customer's house (a one-digit mishear is a real house next door), and proof
 * never hides a different address the caller gave. Anything that cannot be
 * compared shows.
 *
 * Display only: this decides no routing, booking hold, card filing or closing.
 */
const { formatETDate } = require('../utils/datetime-et');
const { canonicalizeStreetWords, streetKey } = require('./customer-property-address-keys');
const { homesDiffer } = require('./customer-address-fanout');
const { sameHouseNumberStreet } = require('./call-triage-flags');
const { localityCitiesAgree } = require('./call-onfile-locality');
const { USPS_STREET_SUFFIXES } = require('./property-lookup/usps-street-suffixes');
const {
  parseRawAddress, splitStreetLineUnit, splitUnitFirstLine, unitLineValueKey, normalizeUnitLine,
} = require('../utils/address-normalizer');

// Screen priority, first match wins across a customer's calls.
const KIND_ORDER = ['differs', 'other_customer', 'unit', 'incomplete', 'other_home', 'which_home', 'unconfirmed'];
const OTHER_HOME_REASONS = ['second_service_address', 'multi_property_call'];
const READBACK_REASONS = ['address_recovered', 'address_readback', 'low_confidence_address'];
// Cards that need a fix, not a yes: Confirm never closes a call that has one.
const NEEDS_A_FIX = ['missing_unit_number', 'on_file_house_number_conflict', 'on_file_proof_customer_mismatch'];
const ACCEPTED_AV = ['validated_accept', 'corrected'];
const MOVE_TEXT = /\b(?:mov(?:e|ed|ing) (?:in|into|out)|(?:is|are|was) moving(?! (?:the|a|an|his|her|their) )|relocat(?:ed|ing)|(?:new|another|other|second|different) (?:home|house|property|address))\b/i;
const ORDINAL_WORDS = {
  first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th', seventh: '7th',
  eighth: '8th', ninth: '9th', tenth: '10th', eleventh: '11th', twelfth: '12th',
};
const DIRECTIONS = new Set(['north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest']);
// A house token may carry a letter, a range or a fraction (12A, 12-14, 12 1/2).
const HOUSE_RE = /^(\d+[a-z]?(?:-\d+[a-z]?)?(?:\s+\d\/\d)?)\b\s*/i;

const text = (v) => String(v ?? '').trim();
const cityKey = (v) => text(v).toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const zip5 = (v) => (text(v).match(/\d{5}/) || [''])[0];
const parseJson = (v) => {
  if (!v || typeof v === 'object') return v || {};
  try { return JSON.parse(v) || {}; } catch { return {}; }
};

/** { line, house, words, unit } of a street line, spelling-canonical. */
function streetParts(line1, line2) {
  const raw = text(line1);
  const unitFirst = splitUnitFirstLine(raw) || {};
  const split = splitStreetLineUnit(unitFirst.rest || raw);
  const line = text(split.street || unitFirst.rest || raw.split(',')[0])
    .replace(/[a-z]+/gi, (w) => ORDINAL_WORDS[w.toLowerCase()] || w);
  const house = (line.match(HOUSE_RE) || ['', ''])[1].toLowerCase().replace(/\s+/g, ' ');
  return {
    line,
    house,
    words: canonicalizeStreetWords(line.replace(HOUSE_RE, '')).split(' ').filter(Boolean),
    unit: unitLineValueKey(normalizeUnitLine(text(line2) || split.unit || unitFirst.unit || '')) || '',
  };
}

/** The heard words are the saved street with only its direction or its suffix left off. */
function shorterHearing(heard, saved) {
  if (heard.some((w) => DIRECTIONS.has(w) && !saved.includes(w))) return false;
  const [said, full] = [heard, saved].map((words) => words.filter((w) => !DIRECTIONS.has(w)));
  const noSuffix = USPS_STREET_SUFFIXES[(full.at(-1) || '').toUpperCase()] ? full.slice(0, -1) : full;
  return !said.length || [full, noSuffix].some((words) => words.join(' ') === said.join(' '));
}

/**
 * Does the heard street contradict the selected one? A shorter hearing
 * ("1 Sample", "1") contradicts nothing; anything else that is not the
 * same street does, including text that cannot be read as a street.
 */
function streetsDiffer(heard, selected) {
  if (!heard.house && !heard.words.length) return true;
  if (heard.house && heard.house !== selected.house) return true;
  if (streetKey(heard.line) === streetKey(selected.line)) return false;
  return !shorterHearing(heard.words, selected.words) && !sameHouseNumberStreet(heard.line, selected.line);
}

function placesDiffer(heard, selected) {
  const [heardZip, zip] = [zip5(heard.zip), zip5(selected.zip)];
  if (heardZip && zip) return heardZip !== zip;
  const [heardCity, city] = [cityKey(heard.city), cityKey(selected.city)];
  return Boolean(heardCity && city) && !localityCitiesAgree(heardCity, city, zip, true);
}

/** Heard address vs a saved one: a different door, by street, unit or place. */
function addressesDiffer(heard, saved) {
  const [h, s] = [streetParts(heard.line1, heard.line2), streetParts(saved.line1, saved.line2)];
  return streetsDiffer(h, s) || Boolean(h.unit && s.unit && h.unit !== s.unit) || placesDiffer(heard, saved);
}

function formatAddress({ line1, line2, city, zip }) {
  return [[line1, line2].map(text).filter(Boolean).join(' '), text(city), text(zip)].filter(Boolean).join(', ');
}

/** Every street this card or call recorded, as heard. */
function heardReadings(cards, call) {
  const readings = [];
  const add = (r) => {
    const label = formatAddress(r);
    if (text(r.line1) && !readings.some((x) => x.label === label)) readings.push({ ...r, label });
  };
  for (const { payload } of cards) {
    const h = parseJson(payload.heard_address);
    const place = { city: h.city, zip: h.postal_code };
    add({ line1: h.street_line_1, line2: h.street_line_2, ...place });
    // The unit and town of the same card travel in heard_address when it has them.
    if (payload.address_as_heard !== h.street_line_1) add({ line1: payload.address_as_heard, ...place });
    add({ line1: payload.spoken_street, city: payload.stated_city, zip: payload.stated_zip });
    add({ line1: payload.stated_street, line2: payload.stated_unit, city: payload.stated_city, zip: payload.stated_zip });
  }
  if (readings.length) return readings;
  const v2 = parseJson(call?.ai_extraction_enriched).property?.service_address || {};
  add({ line1: v2.street_line_1, line2: v2.street_line_2, city: v2.city, zip: v2.postal_code });
  if (readings.length) return readings;
  const v1 = parseJson(call?.ai_extraction);
  add({ line1: v1.address_line1, line2: v1.address_line2, city: v1.city, zip: v1.zip });
  return readings;
}

const hasStreet = (a) => streetParts(a.line1, a.line2).words.length > 0;

function missingParts(selected) {
  const { house, words } = streetParts(selected.line1, selected.line2);
  return [
    words.length ? (!house && 'house number') : `street${house ? ' name' : ''}`,
    !text(selected.city) && 'city',
    !zip5(selected.zip) && 'ZIP',
  ].filter(Boolean);
}

function otherHomeHint({ cards, call, siblingReasons, selected }) {
  const extraction = parseJson(call?.ai_extraction_enriched);
  const contexts = cards.map(({ payload }) => parseJson(payload.locality_context));
  const flags = [extraction.triage_flags, ...contexts.map((c) => c.triage_flags)].flat();
  const counts = [extraction.property?.additional_properties?.length, ...contexts.map((c) => c.additional_properties_count)];
  if (counts.some((n) => Number(n) > 0)
    || [...flags, ...siblingReasons].some((r) => OTHER_HOME_REASONS.includes(r))) {
    return { heading: 'The caller mentioned another home', message: '' };
  }
  const place = cards.map(({ payload }) => parseJson(payload.heard_address))
    .map((h) => ({ city: h.city, zip: h.postal_code })).find((p) => placesDiffer(p, selected));
  if (place) {
    const said = [text(place.city), text(place.zip)].filter(Boolean).join(' ');
    return { heading: 'The caller named a different area', message: `Heard: ${said}. ` };
  }
  if (MOVE_TEXT.test(text(extraction.meta?.call_summary) || text(call?.call_summary))) {
    return { heading: 'The caller may be moving or have another home', message: '' };
  }
  return null;
}

function unconfirmedHeading(reasons, avStatus) {
  if (ACCEPTED_AV.includes(avStatus)) {
    return reasons.some((r) => READBACK_REASONS.includes(r)) ? 'This address was hard to hear on the call' : null;
  }
  if (avStatus === 'missing_component') return 'Google could not find this address';
  if (avStatus === 'out_of_service_area') return 'Google places this address outside our service area';
  if (['ambiguous', 'confirm_needed'].includes(avStatus)) return 'Google could not confirm this address';
  return 'This address has not been checked yet';
}

// Nearest real streets to a garbled one: help only beside a different address.
const candidatesText = (cards) => {
  const all = cards.flatMap(({ payload }) => (Array.isArray(payload.address_candidates) ? payload.address_candidates : []));
  const list = [...new Set(all.filter(Boolean))].slice(0, 2);
  return list.length ? ` Possible matches: ${list.join('; ')}.` : '';
};

function differsVerdict(group, ctx, reading) {
  const { selected } = ctx;
  const home = ctx.homes.find((h) => addressesDiffer(selected, h) && !missingParts(h).length && !addressesDiffer(reading, h));
  const label = home && text(home.label);
  const homeText = home ? ` That matches another home on this account: ${label ? `${label}, ` : ''}${formatAddress(home)}.` : '';
  return {
    kind: 'differs',
    heading: 'Two different addresses',
    message: `${ctx.source}: ${formatAddress(selected)}. Heard on the ${group.when} call: ${reading.label}.${homeText}${home ? '' : candidatesText(group.cards)}`,
  };
}

function unitVerdict(group, { selected, source }, readings) {
  const selectedUnit = streetParts(selected.line1, selected.line2).unit;
  if (selectedUnit) return null;
  const said = readings.find((r) => streetParts(r.line1, r.line2).unit);
  if (said) {
    return { kind: 'unit', heading: 'Unit number missing', message: `Heard on the ${group.when} call: ${said.label}. ${source}: ${formatAddress(selected)}, with no unit.` };
  }
  const ask = group.cards.find((c) => c.reason_code === 'missing_unit_number');
  if (!ask) return null;
  const b = parseJson(ask.payload.unit_ask_building);
  const building = formatAddress({ line1: b.street_line_1, city: b.city, zip: b.postal_code }) || formatAddress(selected);
  return { kind: 'unit', heading: 'Unit number missing', message: `The caller gave the building but no unit number: ${building}.` };
}

function noStreetVerdict(group, ctx) {
  const hint = otherHomeHint({ ...group, selected: ctx.selected });
  if (hint) {
    return {
      kind: 'other_home',
      heading: hint.heading,
      message: `${hint.message}We have ${formatAddress(ctx.selected)}. Ask which home this work is for.`,
    };
  }
  if (!ctx.picked && ctx.homes.length > 1) {
    return {
      kind: 'which_home',
      heading: 'Which home is this for?',
      message: `This customer has ${ctx.homes.length} homes and no street was heard on the ${group.when} call.`,
    };
  }
  return null;
}

function otherCustomerVerdict(group, { belongs, selected }) {
  if (belongs || !group.reasons.includes('on_file_proof_customer_mismatch')) return null;
  return {
    kind: 'other_customer',
    heading: 'This address was checked for a different customer',
    message: `Nothing yet shows ${formatAddress(selected) || 'it'} belongs to this customer.`,
  };
}

function unconfirmedVerdict(group, ctx) {
  if (ctx.belongs) return null;
  // A unit now on the address answers the hold its missing unit caused.
  if (group.reasons.includes('missing_unit_number')) return null;
  const heading = unconfirmedHeading(group.reasons, group.call?.ai_address_validation?.status);
  return heading && {
    kind: 'unconfirmed',
    heading,
    message: `${formatAddress(ctx.selected)}, as heard on the ${group.when} call.`,
  };
}

/** The verdict for one call's open cards. */
function callVerdict(group, ctx) {
  const readings = heardReadings(group.cards, group.call);
  const missing = missingParts(ctx.selected);
  const comparable = hasStreet(ctx.selected);
  const different = comparable && readings.find((r) => addressesDiffer(r, ctx.selected));
  if (different) return differsVerdict(group, ctx, different);
  const early = otherCustomerVerdict(group, ctx) || (comparable && unitVerdict(group, ctx, readings));
  if (early) return early;
  if (missing.length) {
    const heard = readings[0] ? ` Heard on the ${group.when} call: ${readings[0].label}.` : '';
    return { kind: 'incomplete', heading: 'This address is incomplete', message: `Missing: ${missing.join(', ')}.${heard}` };
  }
  return readings.length ? unconfirmedVerdict(group, ctx) : noStreetVerdict(group, ctx);
}

// A house-number card a later pass cleared stands only for its unbooked
// visit, and a retired recovery yields to any other ask from its call.
function liveCards(cards) {
  const open = cards.filter((c) => !(c.reason_code === 'on_file_house_number_conflict' && c.payload.address_dispute_cleared_at));
  const current = open.filter((c) => !(c.reason_code === 'address_recovered' && c.payload.recovery_superseded_at));
  return current.length ? current : open;
}

function groupByCall(cards, calls, siblings) {
  const groups = new Map();
  for (const card of cards) {
    const key = card.call_log_id || `card:${card.id}`;
    groups.set(key, [...(groups.get(key) || []), { ...card, payload: parseJson(card.payload) }]);
  }
  return [...groups].map(([key, all]) => ({ key, all, cards: liveCards(all) })).filter((g) => g.cards.length).map((g) => {
    const call = calls.find((c) => c.id === g.key);
    return {
      ...g,
      call: call && { ...call, ai_address_validation: parseJson(call.ai_address_validation) },
      reasons: g.cards.map((c) => c.reason_code),
      siblingReasons: siblings.filter((s) => s.call_log_id === g.key).map((s) => s.reason_code),
      when: formatETDate(new Date(call?.created_at || g.cards[0].created_at)),
    };
  });
}

/** The cards one yes answers: every call that heard this address, or the one call that may mean another home. */
function confirmableCards(verdicts, selected) {
  const [top] = verdicts;
  if (!['unconfirmed', 'other_home'].includes(top.kind)) return null;
  const answered = top.kind === 'unconfirmed' ? verdicts.filter((v) => v.kind === 'unconfirmed') : [top];
  const groups = answered.map((v) => v.group).filter((g) => !g.all.some((c) => NEEDS_A_FIX.includes(c.reason_code)));
  if (!groups.includes(top.group)) return null;
  // Call order: every writer that locks several calls takes them sorted.
  const cards = groups.sort((a, b) => (a.key < b.key ? -1 : 1)).flatMap((g) => g.all);
  return { address: formatAddress(selected), cards: cards.map((c) => ({ id: c.id, updated_at: c.updated_at })) };
}

/**
 * Pure. `cards` newest first; `selected` {line1,line2,city,zip}; `homes` the
 * customer's active homes in the same shape; `picked` = staff chose this
 * address; `saved` = it is one of the customer's saved addresses; `belongs` = the customer typed it, accepted a quote showing it, or
 * a visit was completed there; `source` names where `selected` came from. Returns { kind, cardId, callId, heading,
 * message, confirm } or null; `confirm` = the cards a staff yes to this address closes, or null.
 */
function addressAskNotice({ cards = [], calls = [], siblings = [], selected = {}, homes = [], picked = false, saved = false, belongs = false, source = 'On file' }) {
  const verdicts = groupByCall(cards, calls, siblings).map((group) => {
    const verdict = callVerdict(group, { selected, homes, picked, belongs, source });
    return verdict && { ...verdict, cardId: group.cards[0].id ?? null, callId: group.cards[0].call_log_id ?? null, group };
  }).filter(Boolean);
  verdicts.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  if (!verdicts.length) return null;
  const { group: _group, ...notice } = verdicts[0];
  const oneAddress = saved && (picked || homes.length < 2);
  return { ...notice, confirm: oneAddress ? confirmableCards(verdicts, selected) : null };
}

const fromRow = (r) => ({ label: r?.label, line1: r?.address_line1, line2: r?.address_line2, city: r?.city, zip: r?.zip });
// Text, or the web form's own { line1, line2, city, zip } snapshot.
const fromText = (raw) => {
  const p = (raw?.line1 ? raw : parseRawAddress(text(raw))) || {};
  return { line1: p.line1, line2: p.line2, city: p.city, zip: p.zip };
};
const ordinalRow = (a) => ({ address_line1: streetParts(a.line1).line, address_line2: a.line2 || splitStreetLineUnit(text(a.line1)).unit, city: a.city, zip: a.zip });
const sameHome = (a, b) => hasStreet(a) && !homesDiffer(ordinalRow(a), ordinalRow(b));

function selectAddress({ customer, properties, propertyId, serviceAddress }) {
  if (serviceAddress !== undefined) return { selected: fromText(serviceAddress), picked: true };
  const property = properties.find((p) => String(p.id) === String(propertyId || ''))
    || (properties.length === 1 && text(properties[0].address_line1) ? properties[0] : null);
  return { selected: fromRow(property || customer), picked: Boolean(property) };
}

/** Evidence the selected address is this customer's, never merely that it exists. */
async function customerBelongs(conn, customerId, selected) {
  const [quotes, visits, forms, moves] = await Promise.all([
    conn('estimates').where({ customer_id: customerId, status: 'accepted' }).select('address'),
    // A visit's own address, else its saved home's. A visit with neither proves no address.
    conn('scheduled_services as s').leftJoin('customer_properties as p', 'p.id', 's.property_id')
      .where({ 's.customer_id': customerId, 's.status': 'completed' })
      .distinct(
        's.service_address_line1', 's.service_address_line2', 's.service_address_city', 's.service_address_zip',
        'p.address_line1', 'p.address_line2', 'p.city', 'p.zip',
      ),
    // The form's own snapshot: leads.address follows later staff edits.
    conn('leads').where({ customer_id: customerId }).whereIn('first_contact_channel', ['form', 'website_quote'])
      .select(conn.raw("extracted_data::jsonb->'address' as address")),
    conn('customer_moves').where({ customer_id: customerId }).whereNotNull('submitted_at').select('typed_address as address'),
  ]);
  const shown = [...quotes, ...forms, ...moves].filter((r) => text(r.address)).map((r) => fromText(r.address));
  const visited = visits.map((v) => (text(v.service_address_line1)
    ? { line1: v.service_address_line1, line2: v.service_address_line2, city: v.service_address_city, zip: v.service_address_zip }
    : fromRow(v)));
  return [...shown, ...visited].some((a) => sameHome(a, selected));
}

/** Load what the rule needs for one customer's open cards. Read-only. */
async function loadAddressAskNotice(conn, { customerId, propertyId, serviceAddress, cards }) {
  if (!cards.length) return null;
  const callIds = [...new Set(cards.map((c) => c.call_log_id).filter(Boolean))];
  const [customer, properties, calls, siblings] = await Promise.all([
    conn('customers').where({ id: customerId }).first('address_line1', 'address_line2', 'city', 'zip'),
    conn('customer_properties').where({ customer_id: customerId, active: true })
      .select('id', 'label', 'address_line1', 'address_line2', 'city', 'zip'),
    conn('call_log').whereIn('id', callIds)
      .select('id', 'created_at', 'call_summary', 'ai_extraction', 'ai_extraction_enriched', 'ai_address_validation'),
    conn('triage_items').whereIn('call_log_id', callIds).whereIn('reason_code', OTHER_HOME_REASONS).select('call_log_id', 'reason_code'),
  ]);
  const { selected, picked } = selectAddress({ customer, properties, propertyId, serviceAddress });
  const belongs = await customerBelongs(conn, customerId, selected);
  // A yes to an address typed on an estimate says nothing about a different one on file.
  const saved = [customer, ...properties].some((row) => sameHome(fromRow(row), selected));
  const source = serviceAddress === undefined ? 'On file' : 'On this estimate';
  return addressAskNotice({ cards, calls, siblings, selected, homes: properties.map(fromRow), picked, saved, belongs, source });
}

/**
 * What GET /admin/triage adds when a booking or estimate screen asks about one
 * customer's address: property_id = a saved home, service_address = the text
 * on the estimate. Every other list read gets nothing.
 */
async function addressNoticeAnswer(conn, query, cards) {
  if (!query.customer_id || query.address_confirmation !== 'true') return {};
  return {
    address_notice: await loadAddressAskNotice(conn, {
      customerId: query.customer_id, propertyId: query.property_id, serviceAddress: query.service_address, cards,
    }),
  };
}

module.exports = { addressAskNotice, loadAddressAskNotice, addressNoticeAnswer };
