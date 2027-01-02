/** Waves Front Desk V2 — 7 deterministic voice tools wrapping canonical context, pricing, availability, booking, SmartRebooker, leads, and transfer. Zero DB migrations or unasked SMS. */
const logger = require('../logger');
const { toE164, isLikelyE164 } = require('../../utils/phone');
const { zipToCity, ZIP_CITY_ALIASES, cityAcceptedForZip } = require('../../utils/zip-to-city');
const { etDateString } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');

const fnTool = (name, description, properties, required) => ({ type: 'function', name, description, parameters: { type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false } });
const strProp = (d) => (d ? { type: 'string', description: d } : { type: 'string' });
const trimStr = (v) => String(v || '').trim();
const normalizeZip = (raw) => (String(raw || '').match(/\b(\d{5})\b/) || [null, null])[1];
const safeErrCode = (err) => String(err?.code || err?.name || 'Error').slice(0, 40);

const BASE_PRICING_SERVICES = ['pest_control', 'rodent_trapping', 'waves_assessment', 'lawn_care', 'mosquito', 'tree_shrub', 'termite_bait'];
const PRACTICE_ALLOWED_TOOLS = new Set(['get_pricing', 'find_slots', 'log_callback']);

const REALTIME_V2_TOOL_DEFS = Object.freeze([
  fnTool('get_caller_context', 'Load verified full-tier account summary, next visit, open estimates, and office status.', {}),
  fnTool('get_pricing', 'Look up verified Waves prices using canonical service key and property sizing fields.', {
    service: { type: 'string', enum: BASE_PRICING_SERVICES, description: 'Canonical Waves service key.' }, home_sqft: { type: 'number' }, stories: { type: 'number' }, lot_sqft: { type: 'number' }, lawn_sqft: { type: 'number' },
    frequency: { type: 'string', enum: ['quarterly', 'bimonthly', 'monthly'] }, lawn_track: { type: 'string', enum: ['st_augustine', 'bermuda', 'zoysia', 'bahia'] }, lawn_tier: { type: 'string', enum: ['enhanced', 'premium'] },
    mosquito_tier: { type: 'string', enum: ['seasonal9', 'monthly12'] }, property_type: { type: 'string', enum: ['single_family', 'townhome_end', 'townhome_interior', 'duplex', 'condo_ground', 'condo_upper', 'commercial'] },
  }, ['service']),
  fnTool('find_slots', 'Look up real open appointment windows (8 AM–6 PM) and return slot_ref handles (S1, S2).', { when: strProp(), address_line1: strProp(), city: strProp(), zip: strProp() }),
  fnTool('book_visit', 'Book an appointment from find_slots slot_ref. New callers require confirmed street address + ZIP read-back first.', {
    slot_ref: strProp(), service: strProp('Service name (e.g., "Quarterly Pest Control Service", "One-Time Pest Control Service", "Rodent Trapping Service", "Waves Assessment").'), first_name: strProp(), last_name: strProp(), address_line1: strProp(), city: strProp(), zip: strProp(), address_confirmed: { type: 'boolean' }, callback_phone: strProp(),
  }, ['slot_ref', 'service']),
  fnTool('reschedule_visit', 'Move a verified primary caller upcoming visit, or give live ETA + alert office inside the notice window.', {
    slot_ref: strProp(), visit_ref: strProp(), reason: strProp(), linked: { type: 'string', enum: ['both', 'one'], description: 'Only after this tool named another job of the same visit and the caller answered: both = move them together, one = only this visit.' },
  }),
  fnTool('log_callback', 'Save a lead, callback note, contact opt-out/preference, or between-visit re-service ticket without hanging up.', {
    first_name: strProp(), last_name: strProp(), callback_phone: strProp(), address_line1: strProp(), city: strProp(), zip: strProp(), requested_service: strProp(), preferred_date_time: strProp(), call_summary: strProp(), contact_preference: strProp(),
    preferred_contact_method: { type: 'string', enum: ['phone', 'sms', 'email', 'unspecified'] }, do_not_contact_request: { type: 'boolean' },
    lead_quality: { type: 'string', enum: ['hot', 'warm', 'cold', 'spam'] }, urgency_reason: strProp(), is_reservice: { type: 'boolean' },
  }, ['call_summary']),
  fnTool('transfer_to_office', 'Warm-transfer caller to a live Waves team member during open office hours with a <=20-word whisper.', { intent: strProp(), summary: strProp(), caller_name: strProp(), unresolved_question: strProp() }, ['intent', 'summary']),
]);

function activeRealtimeV2Tools({ officeOpen = null, practiceLine = false } = {}) {
  const allowTransfer = !practiceLine && require('./relay-transfer').isTransferAvailable(officeOpen);
  return REALTIME_V2_TOOL_DEFS
    .filter((t) => (!practiceLine || PRACTICE_ALLOWED_TOOLS.has(t.name)) && (t.name !== 'transfer_to_office' || allowTransfer));
}

function formatArrivalRange(windowStart, fallbackLabel) {
  const { arrivalWindowRange, formatSmsTimeRange } = require('../../utils/sms-time-format');
  const winRange = arrivalWindowRange(windowStart);
  return winRange ? formatSmsTimeRange(winRange) : (fallbackLabel || windowStart);
}

async function verifySessionState(relayContext, { verified, attested, callSid, fromPhone, sessionKey, sessionGeneration }) {
  if (verified === true) return { verified: true, attested: Boolean(attested) };
  if (!callSid) return { verified: false, attested: false };
  const res = await relayContext.verifyRelaySession({ callSid, from: fromPhone, sessionKey, sessionGeneration }).catch(() => ({ verified: false, attested: false }));
  return { verified: Boolean(res && res.verified), attested: Boolean(res && res.attested) };
}

function clipEstimateLines(text, maxLen = 260) {
  const parts = String(text || '').split('; ');
  const kept = [];
  for (const part of parts) {
    const next = kept.length ? `${kept.join('; ')}; ${part}` : part;
    if (next.length > maxLen && kept.length) break;
    kept.push(part);
  }
  return kept.join('; ');
}

async function preloadCallerContext(fromPhone, opts = {}) {
  const relayContext = require('./relay-context');
  const officeHours = await relayContext.loadOfficeHours().catch(() => null);
  const officeOpen = officeHours ? relayContext.isOfficeOpenAt(officeHours, new Date()) : null;
  const lines = [`Office is currently ${officeOpen === true ? 'OPEN' : (officeOpen === false ? 'CLOSED' : 'hours unknown')}.`];
  if (opts.practiceLine === true) return { officeOpen, officeHours, callerVerified: false, customerTier: 'practice', customer: null, nextVisit: null, lines };
  const session = await verifySessionState(relayContext, { ...opts, fromPhone });
  if (!relayContext.isContextEnabled()) return { officeOpen, officeHours, callerVerified: session.verified, customerTier: 'none', customer: null, nextVisit: null, lines };
  if (!session.verified) return { officeOpen, officeHours, callerVerified: false, customerTier: 'unverified', customer: null, nextVisit: null, lines };
  let matched = null;
  try {
    matched = await relayContext.findUniqueCustomerByAni(fromPhone);
  } catch (err) {
    logger.warn(`[voice-v2] caller ANI lookup failed: ${safeErrCode(err)}`);
    return { officeOpen, officeHours, callerVerified: true, customerTier: 'lookup_failed', customer: null, nextVisit: null, lines };
  }
  if (!matched) return { officeOpen, officeHours, callerVerified: true, customerTier: 'new_caller', customer: null, nextVisit: null, lines };
  if (matched.tier !== 'full') return { officeOpen, officeHours, callerVerified: true, customerTier: 'redacted', customer: matched, nextVisit: null, lines };
  const safe = (v, max = 160) => relayContext.systemBlockSafe(v, max);
  lines.push(`Verified primary caller: ${safe(matched.first_name, 60) || 'there'} (never recite full street address unprompted).`);
  const overview = await relayContext.accountOverviewText(matched.id, { tier: 'full', attested: session.attested }).catch(() => null);
  if (overview) String(overview).split(/(?<=\.)\s+/).forEach((part) => { const s = safe(part, 260); if (s) lines.push(s); });
  return { officeOpen, officeHours, callerVerified: true, attested: session.attested, customerTier: 'full', customer: matched, nextVisit: null, overviewText: overview || '', lines };
}

async function handleGetCallerContext(_args, ctx) {
  if (ctx.callerVerified !== true || ctx.customerTier !== 'full') {
    const relayContext = require('./relay-context');
    const officeHours = await relayContext.loadOfficeHours().catch(() => null);
    const officeOpen = officeHours ? relayContext.isOfficeOpenAt(officeHours, new Date()) : null;
    return `Office is currently ${officeOpen === true ? 'OPEN' : (officeOpen === false ? 'CLOSED' : 'hours unknown')}. No verified full-tier account details on this line.`;
  }
  const isAttested = ctx.attested === true || ctx.callerAttested === true;
  const pre = await preloadCallerContext(ctx.from, {
    verified: true, attested: isAttested, callSid: ctx.callSid, sessionKey: ctx.sessionKey, sessionGeneration: ctx.sessionGeneration,
  });
  if (pre.customerTier !== 'full') return `${pre.lines[0]} No verified full-tier account details on this line.`;
  const est = pre.customer?.id ? await require('./relay-money').openEstimatesText(pre.customer.id, { tier: 'full' }).catch(() => null) : null;
  const base = pre.overviewText ? `${pre.lines[0]} ${pre.overviewText}` : pre.lines.join(' ');
  return base + (est && !/^No open estimates/i.test(est) ? ` ${clipEstimateLines(est)}` : '');
}

async function handleGetPricing(args, ctx) {
  const service = trimStr(args.service);
  if (trimStr(args.property_type) === 'commercial') return require('./relay-context').pricingText({ ...args, service }, { practiceLine: ctx.practiceLine === true });
  if (service === 'rodent_trapping') {
    const db = ctx.db || require('../../models/db');
    const row = await require('./relay-booking').resolveBookableService(db, 'rodent_trapping', { fallbackToAssessment: false }).catch(() => null);
    if (!row || !(Number(row.base_price) > 0)) {
      return 'Rodent trapping starts with an on-site inspection to verify entry points and pricing. Offer a free Waves Assessment ($0) or call log_callback.';
    }
    const price = Number(row.base_price).toFixed(2).replace(/\.00$/, '');
    return `${row.name || 'Rodent Trapping Service'} is $${price} fixed one-time price (up to 4 traps + 2 follow-up visits). Quote ONLY $${price}.`;
  }
  if (service === 'waves_assessment') return 'Free Waves Assessment ($0 — on-site inspection and written estimate). Quote $0 / free only.';
  return require('./relay-context').pricingText({ ...args, service }, { practiceLine: ctx.practiceLine === true });
}

async function handleFindSlots(args, ctx) {
  const zip = normalizeZip(args.zip);
  const derivedCity = zipToCity(zip);
  if (zip && !derivedCity) {
    ctx.revokeAccountSlots?.();
    return `ZIP ${zip} is outside Waves Pest Control's service area. Do not offer times; explain politely or call log_callback.`;
  }
  const whenStr = trimStr(args.when);
  const useTimed = !ctx.practiceLine && Boolean(whenStr) && !/^soonest$/i.test(whenStr);
  const canFillPracticeCity = ctx.practiceLine && !trimStr(args.city) && derivedCity
    && !ZIP_CITY_ALIASES[zip]?.length && !require('../service-area').namesSharedZipWithoutCity({ city: null, zip });
  const effectiveArgs = canFillPracticeCity ? { ...args, city: derivedCity } : args;
  const out = await require('./relay-tools').executeTool(useTimed ? 'find_slots' : 'get_availability', effectiveArgs, ctx);
  if (ctx.practiceLine) return out;
  return `${String(out || '').replace(/\s*After they choose,[\s\S]*$/i, '').trim()} Confirm allowlisted visits with book_visit, move existing visits with reschedule_visit, or save callback notes with log_callback.`.trim();
}

async function loadCustomerAddress(db, cust) {
  if (!cust?.id) return cust;
  if (cust.address_line1 && cust.zip && Object.prototype.hasOwnProperty.call(cust, 'address_line2')) return cust;
  const row = await db('customers').where({ id: cust.id }).first('id', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude').catch(() => null);
  return row ? { ...cust, ...row } : cust;
}

async function geocodeNewCallerCoords({ street, city, zip, ctx }) {
  if (!street) return { error: 'Ask for their verified Florida street address before confirming.' };
  const geoFn = ctx.geocodeAddressWithStatus || require('../geocoder').geocodeAddressWithStatus;
  const { location, reason } = await geoFn(`${street}, ${city}, FL ${zip}`, { serviceAddress: true, requireInServiceArea: true });
  if (!location?.lat || !location?.lng) {
    if (reason === 'outside_service_area') return { error: 'That address falls outside Waves Pest Control\'s service area. Offer log_callback so the office can review.' };
    return { error: 'That street address could not be verified to an exact building. Ask the caller to repeat the street name and number and read it back.' };
  }
  return { coords: { lat: Number(location.lat), lng: Number(location.lng), disclosable: true } };
}

function isCoveredCityZip(explicitCity, city, zip) {
  const { namesExcludedPlace, namesSharedZipWithoutCity } = require('../service-area');
  if (namesSharedZipWithoutCity({ city: explicitCity || null, zip })) return false;
  return cityAcceptedForZip(zip, city) && !namesExcludedPlace({ city, zip });
}

function hasNewCallerIdentity(args, street) {
  return Boolean(trimStr(args.first_name) && trimStr(args.last_name) && /^\d+\s+\S/.test(street));
}

function isFullCustomerPropertyMatch(args, propAddr, offer, customerId) {
  if (String(offer?.accountCustomerId || '') !== String(customerId)) return false;
  const normProp = { address_line1: propAddr.line1 || propAddr.address_line1, address_line2: propAddr.line2 || propAddr.address_line2, city: propAddr.city, zip: propAddr.zip };
  if (trimStr(args.city) && trimStr(normProp.city) && trimStr(args.city).toLowerCase() !== trimStr(normProp.city).toLowerCase()) return false;
  const argZip = normalizeZip(args.zip);
  if (argZip && normalizeZip(normProp.zip) && argZip !== normalizeZip(normProp.zip)) return false;
  if (!trimStr(args.address_line1)) return true;
  const { splitStreetLineUnit } = require('../../utils/address-normalizer');
  const propHasUnit = Boolean(trimStr(normProp.address_line2) || splitStreetLineUnit(normProp.address_line1 || '').unit);
  if (splitStreetLineUnit(args.address_line1).unit && !propHasUnit) return false;
  return require('../../routes/booking')._internals.addressMatchesCustomer(normProp, args.address_line1, args.zip);
}

function resolveAddressSource(_args, src) {
  const zip = normalizeZip(src.zip);
  const street = trimStr(src.line1 || src.address_line1);
  const explicitCity = trimStr(src.city);
  return { zip, street, line2: trimStr(src.line2 || src.address_line2) || null, explicitCity, city: explicitCity || trimStr(zipToCity(zip)) };
}

function hasPanInFields(values) {
  const { scrubPans } = require('../../utils/pan-scrub');
  return values.some((v) => { const s = trimStr(v); return Boolean(s) && scrubPans(s) !== s; });
}

async function resolveFullAccountBookLoc(db, args, cust, offer, customerId) {
  const located = await require('./relay-booking').resolveAccountBookingLocation(db, cust).catch(() => ({ status: 'count_failed' }));
  if (!located || located.status !== 'ok') return { error: 'This account has multiple or unresolved service properties; save details with log_callback so our office can confirm.' };
  const propAddr = located.propertyLinkage?.address || cust;
  if (!isFullCustomerPropertyMatch(args, propAddr, offer, customerId)) return { error: 'That address or slot does not match your primary account property; use log_callback so our team can confirm.' };
  return { located, propAddr };
}

async function finalizeValidatedLocation({ isFullCustomer, fullCoords, zip, street, line2, city, phone, propertyLinkage, ctx }) {
  if (isFullCustomer) {
    if (!require('../service-area').isInServiceAreaBox(fullCoords.lat, fullCoords.lng, { zip })) return { error: 'This address is outside Waves Pest Control\'s direct service area. Save details with log_callback.' };
    return { zip, street, line2, city, phone, coords: fullCoords, isFullCustomer, propertyLinkage };
  }
  const geo = await geocodeNewCallerCoords({ street, city, zip, ctx });
  return geo.error ? geo : { zip, street, line2: null, city, phone, coords: geo.coords, isFullCustomer, propertyLinkage: null };
}

function checkAllowlistCommonFields({ args, ctx, isFullCustomer, zip, street, explicitCity, city, phone }) {
  if (!zip || !zipToCity(zip)) return 'A valid served 5-digit Florida ZIP code is required before confirming. Ask for their ZIP and street address, read it back, then retry.';
  if (args.address_confirmed !== true) return 'Read back the full street address and ZIP to the caller and get their confirmation, then call book_visit with address_confirmed: true.';
  if (!isLikelyE164(phone)) return 'Ask the caller for a valid 10-digit phone number first.';
  if (!isCoveredCityZip(explicitCity, city, zip)) return 'That city or ZIP requires city confirmation or falls outside direct phone booking coverage. Save details with log_callback.';
  if (!isFullCustomer && !hasNewCallerIdentity(args, street)) return 'For a new-caller confirmed booking, ask for their first and last name and street number + street name first.';
  return null;
}

async function validateAllowlistInputs(args, ctx, db, offer) {
  if (hasPanInFields([args.first_name, args.last_name, args.address_line1, args.city])) {
    return { error: 'Please share only your name and street address without reading card or security numbers.' };
  }
  const isFullCustomer = Boolean(ctx.callerVerified === true && ctx.customerTier === 'full' && ctx.customer?.id);
  const cust = isFullCustomer ? await loadCustomerAddress(db, ctx.customer) : {};
  const acc = isFullCustomer ? await resolveFullAccountBookLoc(db, args, cust, offer, ctx.customer.id) : null;
  if (acc?.error) return { error: acc.error };
  const { zip, street, line2, explicitCity, city } = resolveAddressSource(args, acc ? acc.propAddr : args, isFullCustomer);
  const phone = toE164(ctx.from || '');
  const fieldErr = checkAllowlistCommonFields({ args, ctx, isFullCustomer, zip, street, explicitCity, city, phone });
  if (fieldErr) return { error: fieldErr };
  const fullCoords = acc ? { lat: Number(acc.located.coords.lat), lng: Number(acc.located.coords.lng), disclosable: true } : null;
  return finalizeValidatedLocation({ isFullCustomer, fullCoords, zip, street, line2, city, phone, propertyLinkage: acc?.located.propertyLinkage || null, ctx });
}

function buildAllowlistInsertData({ customerId, offer, slot, catalogRow, duration, callRowId, coords, street, line2, city, zip, propertyLinkage }) {
  const { resolveCallBookingPrice, callBookingInvoiceOnComplete } = require('../call-booking-catalog');
  const effectiveRow = catalogRow.service_key === 'rodent_trapping' && catalogRow.pricing_type !== 'fixed' ? { ...catalogRow, pricing_type: 'fixed' } : catalogRow;
  const priceInfo = resolveCallBookingPrice({ quotedPrice: null, catalogRow: effectiveRow });
  const windowStart = slot.start_time || slot.startTime24;
  return {
    customer_id: customerId, technician_id: slot.technician_id || null, scheduled_date: offer.date,
    window_start: windowStart, window_end: slot.end_time || slot.endTime24 || null,
    window_display: slot.start_label ? String(slot.start_label).slice(0, 30) : null,
    service_type: catalogRow.name, service_id: catalogRow.id || null, estimated_price: priceInfo.price,
    create_invoice_on_complete: callBookingInvoiceOnComplete({ price: priceInfo.price, catalogRow: effectiveRow }),
    estimated_duration_minutes: duration, status: 'confirmed', customer_confirmed: true, confirmed_at: new Date(),
    notes: 'Booked via the Waves phone assistant.', internal_notes: `[AI-booked] Voice AI V2 allowlist booking (${catalogRow.service_key}).`,
    booking_source: 'phone_call', source_call_log_id: callRowId, source_action: require('./relay-booking').VOICE_ALLOWLIST_BOOKING_SOURCE_ACTION,
    property_id: propertyLinkage?.propertyId || null, lat: coords.lat, lng: coords.lng,
    service_address_line1: street || null, service_address_line2: line2 || null, service_address_city: city || null, service_address_state: 'FL', service_address_zip: zip,
  };
}

async function describeDuplicateBooking(db, callRow) {
  const prior = callRow?.id ? await db('scheduled_services').where({ source_call_log_id: callRow.id }).whereNotIn('status', ['cancelled', 'rescheduled', 'skipped']).first('scheduled_date', 'service_type').catch(() => null) : null;
  if (prior) return `An appointment was already booked on this call (${prior.service_type || 'visit'} on ${dateOnlyString(prior.scheduled_date)}). Do not book a second one.`;
  return 'There is already an active booking at that date and time for this account. Check get_caller_context or call find_slots for another open time.';
}

async function mapAllowlistCommitError(status, args, ctx, slotRef, db, callRow) {
  if (status === 'requires_office_review') {
    return ctx.customer?.id ? require('./relay-booking').requestBookingText({ slot_ref: slotRef, service: args.service }, ctx)
      : 'This request needs office confirmation; save the caller details with log_callback so the office can follow up.';
  }
  if (status === 'daily_cap_reached') return 'Daily direct AI booking limit reached; fall back to log_callback and tell the caller a team member will confirm.';
  if (status === 'already_requested') return 'An appointment has already been booked on this call — do not book a second one.';
  if (status === 'duplicate') return describeDuplicateBooking(db, callRow);
  if (status === 'slot_taken') return require('./relay-booking').SLOT_NOT_OPEN;
  return 'Could not finalize the booking right now — save details with log_callback and a team member will call.';
}

async function commitAllowlistBookingAndRemind({ db, ctx, args, offer, catalogRow, validated, recheck, callRow, slotRef }) {
  const relayBooking = require('./relay-booking');
  const existingCustId = validated.isFullCustomer ? ctx.customer.id : null;
  const allowlistCustomerData = existingCustId ? null : {
    first_name: trimStr(args.first_name).slice(0, 50), last_name: trimStr(args.last_name).slice(0, 50), phone: validated.phone,
    address_line1: validated.street.slice(0, 160), city: validated.city.slice(0, 50), state: 'FL', zip: validated.zip, latitude: validated.coords.lat, longitude: validated.coords.lng,
  };
  const duration = relayBooking.resolveVoiceBookingDuration(catalogRow, offer);
  const insertData = buildAllowlistInsertData({ customerId: existingCustId, offer, slot: recheck.slot, catalogRow, duration, callRowId: callRow.id, ...validated });
  const commit = await relayBooking.commitVoiceBooking({
    db, customerId: existingCustId, dateStr: offer.date, windowStart: insertData.window_start, windowEnd: insertData.window_end, insertData, callLogId: callRow.id, catalogRow, slot: recheck.slot, thirdParty: false, unverifiedNote: null,
    leadId: ctx.leadId ? ctx.leadId() : null, callSid: ctx.callSid, sessionKey: ctx.sessionKey || null, coords: validated.coords, allowlistDirect: true, dailyAllowlistCap: relayBooking.allowlistDailyCap(), allowlistCustomerData,
  });
  if (commit.status !== 'ok' || !commit.scheduledServiceId) return mapAllowlistCommitError(commit.status, args, ctx, slotRef, db, callRow);
  if (typeof ctx.markBookingRequested === 'function') ctx.markBookingRequested(callRow.id, { booked: true, confirmed: true });
  return `Confirmed booking saved for ${catalogRow.name} on ${offer.date}, arrival window ${formatArrivalRange(insertData.window_start, recheck.slot.start_label)}. Tell the caller clearly.`;
}

function routeBookingForOfficeReview(args, ctx, slotRef, reason) {
  if (ctx.customer?.id && ctx.customerTier !== 'none' && ctx.customerTier !== 'lookup_failed') {
    return require('./relay-booking').requestBookingText({ slot_ref: slotRef, service: args.service }, ctx);
  }
  return reason;
}

function checkAllowlistCallerGate(args, ctx, slotRef) {
  if (ctx.callerVerified !== true) return 'Caller identity is not verified on this session; save details with log_callback so our office can confirm.';
  if (['none', 'lookup_failed', 'unverified'].includes(ctx.customerTier)) return 'Account verification is unavailable on this call; save details with log_callback so the office can confirm.';
  const isAttested = ctx.attested === true || ctx.callerAttested === true;
  if (ctx.customerTier === 'full' && !isAttested) return routeBookingForOfficeReview(args, ctx, slotRef, 'Direct confirmation on an existing account requires an attested primary phone call; save details with log_callback so our office can confirm.');
  const isNanpE164 = (v) => /^\+1\d{10}$/.test(String(v || ''));
  const canonicalFrom = toE164(ctx.from || '');
  if (!isNanpE164(canonicalFrom)) return routeBookingForOfficeReview(args, ctx, slotRef, 'Direct phone confirmation requires a valid US/Canada callback line; save details with log_callback.');
  const altPhone = Boolean(trimStr(args.callback_phone)) && toE164(args.callback_phone) !== canonicalFrom;
  if (ctx.customerTier === 'redacted' || altPhone) return routeBookingForOfficeReview(args, ctx, slotRef, 'Because an alternate callback number was provided, save details with log_callback so our office can confirm.');
  if (ctx.customerTier !== 'full' && ctx.customerTier !== 'new_caller') return routeBookingForOfficeReview(args, ctx, slotRef, 'Save details with log_callback so our office can confirm this booking.');
  return null;
}

async function handleAllowlistDirectBook(args, ctx, offer, catalogRow, slotRef) {
  const db = ctx.db || require('../../models/db');
  const relayBooking = require('./relay-booking');
  const gatedMsg = checkAllowlistCallerGate(args, ctx, slotRef);
  if (gatedMsg) return gatedMsg;
  const validated = await validateAllowlistInputs(args, ctx, db, offer);
  if (validated.error) return validated.error;
  const duration = relayBooking.resolveVoiceBookingDuration(catalogRow, offer);
  const serviceLines = await relayBooking.bookingServiceLines(db, catalogRow, validated.isFullCustomer ? ctx.customer.id : null, ctx.leadId ? ctx.leadId() : null);
  const recheck = await relayBooking.revalidateSlot({ offer: { ...offer, lat: validated.coords.lat, lng: validated.coords.lng }, durationMinutes: duration, serviceLines });
  if (recheck.status !== 'ok') return relayBooking.SLOT_NOT_OPEN;
  if (ctx.sandbox === true) {
    if (typeof ctx.markBookingRequested === 'function') ctx.markBookingRequested(null, { booked: true, confirmed: true, sandbox: true });
    return `Sandbox test: allowlist booking verified for ${catalogRow.name} on ${offer.date} at ${recheck.slot.start_label || offer.startMinutes}. Nothing written on sandbox.`;
  }
  const callRow = ctx.callSid ? await db('call_log').where({ twilio_call_sid: ctx.callSid }).first('id', 'source') : null;
  if (!callRow || callRow.source === require('./relay-protocol').VOICE_RELAY_SANDBOX_SOURCE) return 'Booking cannot be finalized without a live call record; save details with log_callback instead.';
  return commitAllowlistBookingAndRemind({ db, ctx, args, offer, catalogRow, validated, recheck, callRow, slotRef });
}

const WAVES_ASSESSMENT_ALIAS_RE = /^(?:free[\s_-]+)?waves[\s_-]+assessment$/i;
const AMBIGUOUS_GENERAL_PEST_RE = /^(?:general[\s_-]+)?pest(?:[\s_-]+control)?$/i;
const GENERAL_PEST_KEYS = new Set(['pest_general_quarterly', 'pest_general_bimonthly', 'pest_general_monthly', 'pest_general_semiannual', 'one_time_pest_control']);

function normalizeBookVisitService(rawService) {
  const cleaned = trimStr(rawService).replace(/[.!?,]+$/, '').trim();
  if (WAVES_ASSESSMENT_ALIAS_RE.test(cleaned)) return 'Waves Assessment';
  return cleaned;
}

async function handleBookVisit(args, ctx) {
  const gates = require('../../config/feature-gates');
  const relayBooking = require('./relay-booking');
  if (typeof ctx.bookingRequested === 'function' && ctx.bookingRequested() === true) return 'A booking was already handled on this call — do not place a second booking.';
  const slotRef = trimStr(args.slot_ref);
  const offer = slotRef && typeof ctx.resolveSlotRef === 'function' ? ctx.resolveSlotRef(slotRef) : null;
  if (!offer) return 'Pass the exact slot_ref from find_slots (e.g. S1). Call find_slots first if needed.';
  const db = ctx.db || require('../../models/db');
  const requestedService = normalizeBookVisitService(args.service);
  const catalogRow = await relayBooking.resolveBookableService(db, requestedService, { fallbackToAssessment: false });
  const directBookingOn = Boolean(gates.voiceAiAllowlistBookingLive?.()) && relayBooking.isBookingGateOn();
  if (directBookingOn && !catalogRow && AMBIGUOUS_GENERAL_PEST_RE.test(requestedService)) {
    const services = await require('../call-booking-catalog').loadBookableCallServices(db).catch(() => []);
    const names = services.filter((s) => GENERAL_PEST_KEYS.has(s.service_key) && s.name).map((s) => s.name);
    if (names.length) return `Ask which service the caller wants (${names.join(', ')}), then call book_visit with that exact service name.`;
  }
  if (directBookingOn && relayBooking.isAllowlistBookingService(catalogRow)) return handleAllowlistDirectBook(args, ctx, offer, catalogRow, slotRef);
  return routeBookingForOfficeReview(args, ctx, slotRef, 'Direct confirmation is only for allowlisted services; save the caller request with log_callback.');
}

async function isLiveCallRecord(db, ctx) {
  if (ctx.sandbox === true || !ctx.callSid) return false;
  const row = await db('call_log').where({ twilio_call_sid: ctx.callSid }).first('id', 'source').catch(() => null);
  return Boolean(row && row.source !== require('./relay-protocol').VOICE_RELAY_SANDBOX_SOURCE);
}

async function handleInside24hVisit(svc, ctx) {
  const isToday = dateOnlyString(svc.scheduled_date) === etDateString();
  const eta = isToday ? await require('./relay-visit').todayEtaText(ctx.customerId, { tier: 'full', recognisedContact: true, arrivalTime: false }).catch(() => '') : '';
  const liveCall = await isLiveCallRecord(ctx.db || require('../../models/db'), ctx);
  const alerted = !liveCall ? false : Boolean(await require('./relay-alert').alertOwnerHotLead({
    first_name: ctx.customer?.first_name || null, phone: ctx.from, lead_quality: 'hot',
    urgency_reason: 'called inside 24h arrival window', call_summary: `Verified primary caller asked about ${svc.service_type || 'today visit'} inside 24h window.`,
  }, ctx).catch(() => false));
  const alertNote = alerted ? 'Tell the caller you alerted the office (technicians are not auto-notified), and offer transfer_to_office if open.' : 'Automatic office alert could not be confirmed; tell the caller, save details with log_callback, or offer transfer_to_office if open.';
  return `Inside 24-hour route lock — CANNOT move automatically. ${eta ? `Estimated status: ${eta}. Label it clearly as an estimate.` : ''} ${alertNote}`.trim();
}

function storeVisitRef(ctx, v, i) {
  if (typeof ctx.rememberVisit === 'function') return ctx.rememberVisit(v);
  ctx._visitRefs = ctx._visitRefs || new Map();
  const key = `V${i + 1}`;
  ctx._visitRefs.set(key, v);
  return key;
}

async function pickUpcomingVisitForReschedule(db, args, ctx) {
  const { customerVisibleBookingWhere } = require('../call-booking-source-actions');
  const visits = await db('scheduled_services').where({ customer_id: ctx.customerId })
    .whereIn('status', ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']).where(customerVisibleBookingWhere)
    .where('scheduled_date', '>=', etDateString()).orderBy('scheduled_date', 'asc').orderBy('window_start', 'asc').limit(5).select('id', 'service_type', 'scheduled_date');
  if (!visits.length) return { reply: 'No open upcoming visit found on this account. Offer to book a new one or call log_callback.' };
  const ref = trimStr(args.visit_ref);
  if (ref) {
    const picked = typeof ctx.resolveVisitRef === 'function' ? ctx.resolveVisitRef(ref) : ctx._visitRefs?.get(ref);
    const stillOpen = picked && visits.find((v) => v.id === picked.id);
    return stillOpen ? { pickedId: stillOpen.id } : { reply: 'That previously selected visit is no longer open or upcoming. Check get_caller_context or ask which visit they want to change.' };
  }
  if (visits.length === 1) return { pickedId: visits[0].id };
  const list = visits.map((v, i) => `${storeVisitRef(ctx, v, i)}: ${v.service_type || 'visit'} on ${dateOnlyString(v.scheduled_date)}`).join('; ');
  return { reply: `Multiple upcoming visits on file (${list}). Ask which visit they want to move, then call reschedule_visit with visit_ref.` };
}

function replayReplyText(date, startClock) {
  return `Visit is already scheduled for ${date} (${formatArrivalRange(`${startClock}:00`, startClock)}). Tell the caller clearly.`;
}

async function checkHeldReplayOnLimit(svc, db, offerDate, startClock, reschedulePublic) {
  if (!require('../visit-hold').rowIsHeld(svc)) return null;
  const fresh = await reschedulePublic.loadById(svc.id, db).catch(() => null);
  return fresh && await reschedulePublic.findConcurrentHoldReplay(db, { svc, locked: fresh, date: offerDate, startTime: startClock })
    ? replayReplyText(offerDate, startClock) : null;
}

async function checkRescheduleNoticeAndLimits({ svc, elig, offerDate, startClock, config, db, ctx, reschedulePublic }) {
  if (!elig.missed && reschedulePublic.isUnheldMoveNoticeBlocked(svc)) return handleInside24hVisit(svc, ctx);
  const range = reschedulePublic.bookingRange(config, new Date());
  if (offerDate < range.rangeFrom || offerDate > range.rangeTo) return 'That date is outside the self-serve scheduling window. Save details with log_callback or offer transfer_to_office.';
  if (reschedulePublic.shouldReanchor(svc, offerDate)) return 'Moving that far shifts later recurring visits on your plan. Save details with log_callback or transfer_to_office so our team can adjust your series.';
  if (require('../scheduling/self-serve-notice').violatesSelfServeNotice({ date: offerDate, startTime: startClock })) return 'That requested time starts too soon for self-serve rescheduling. Offer a later day or transfer_to_office.';
  const moveLimits = require('../scheduling/customer-move-limits');
  const limit = await moveLimits.loadMoveLimit(svc, { database: db, missed: Boolean(elig.missed) });
  if (limit?.firstVisitBlocked || await moveLimits.dayCapReached(svc, { database: db })) {
    return (await checkHeldReplayOnLimit(svc, db, offerDate, startClock, reschedulePublic))
      || 'This visit has reached its online reschedule limit. Offer log_callback or transfer_to_office.';
  }
  if (limit?.lastDate && offerDate > limit.lastDate && limit.lastDate >= dateOnlyString(range.rangeFrom) && limit.lastDate < dateOnlyString(range.rangeTo)) {
    const full = await reschedulePublic.buildAvailabilityForService(svc, { ...range, config }).catch(() => null);
    if (!full || moveLimits.lateLimitApplies(limit, full, range.rangeTo)) return 'That requested date is past this visit\'s self-serve reschedule limit. Offer an earlier day or log_callback.';
  }
  return null;
}

function findMatchedRescheduleSlot(avail, offerDate, offerStartMinutes) {
  const { parseTimeToMinutes } = require('./relay-booking');
  const daySlots = avail?.days?.find((d) => d.date === offerDate)?.slots || avail?.slots || [];
  return daySlots.find((s) => (!s.date || s.date === offerDate)
    && parseTimeToMinutes(String(s.start_time || s.startTime24 || s.start || '').slice(0, 5)) === offerStartMinutes) || null;
}

function isLockedScopeChanged(locked, svc, offerDate, reschedulePublic) {
  return (locked.recurring_pattern || null) !== (svc.recurring_pattern || null)
    || (locked.recurring_interval_days || null) !== (svc.recurring_interval_days || null)
    || String(locked.date_exception_cadence_date || '') !== String(svc.date_exception_cadence_date || '')
    || reschedulePublic.shouldReanchor(locked, offerDate);
}

function buildVoiceMoveGuards(svc, elig, offerDate, newWindow, ctx, reschedulePublic) {
  const notice = require('../scheduling/self-serve-notice');
  const moveLimits = require('../scheduling/customer-move-limits');
  const visitHold = require('../visit-hold');
  const guardErr = (message, code) => Object.assign(new Error(message), { statusCode: 409, isOperational: true, code });
  const beforeMove = async () => {
    if (!elig.missed && reschedulePublic.isUnheldMoveNoticeBlocked(svc)) throw guardErr('Inside notice window', 'SELF_SERVE_NOTICE');
    if (notice.violatesSelfServeNotice({ date: offerDate, startTime: newWindow.start })) throw guardErr('Destination inside notice window', 'SELF_SERVE_NOTICE');
  };
  const moveGuard = async ({ trx }) => {
    const locked = await trx('scheduled_services').where({ id: svc.id }).forUpdate()
      .first('customer_id', 'scheduled_date', 'window_start', 'status', 'technician_id', 'office_move_approved_for', 'customer_pick_by', 'service_id', 'is_recurring', 'recurring_parent_id', 'recurring_pattern', 'recurring_interval_days', 'is_callback', 'followup_included', 'date_exception', 'date_exception_cadence_date', ...visitHold.heldColumn());
    if (!locked || String(locked.customer_id || '') !== String(ctx.customerId || '')) throw guardErr('Ownership mismatch', 'SLOT_TAKEN');
    await reschedulePublic.assertLockedHoldState({ trx, svc, locked, date: offerDate, startTime: newWindow.start });
    if (String(locked.technician_id || '') !== String(svc.technician_id || '')) throw guardErr('Technician changed', 'SLOT_TAKEN');
    if (ctx.sessionKey && ctx.callSid && await require('./relay-context').claimOwnedElsewhere(trx, ctx.callSid, ctx.sessionKey)) throw guardErr('Session superseded', 'SLOT_TAKEN');
    if (isLockedScopeChanged(locked, svc, offerDate, reschedulePublic)) throw guardErr('Scope changed', 'MOVE_LIMIT');
    if (reschedulePublic.cadenceChangedSince(svc, await reschedulePublic.withCatalogCadence(locked, trx))) throw guardErr('Scope changed', 'MOVE_LIMIT');
    if (await moveLimits.dayCapReached(svc, { database: trx })) throw guardErr('Move limit reached', 'MOVE_LIMIT');
    if (!elig.missed && reschedulePublic.isUnheldMoveNoticeBlocked(locked)) throw guardErr('Inside notice window', 'SELF_SERVE_NOTICE');
  };
  return { beforeMove, moveGuard };
}

async function loadEligibleVisitForReschedule(db, args, ctx, reschedulePublic) {
  const { pickedId, reply } = await pickUpcomingVisitForReschedule(db, args, ctx);
  if (reply) return { reply };
  const svc = await reschedulePublic.loadById(pickedId, db);
  if (!svc || svc.customer_deleted_at || svc.customer_active !== true || String(svc.customer_id || '') !== String(ctx.customerId || '')) {
    return { reply: 'Account or visit cannot be self-moved right now. Offer log_callback or transfer_to_office.' };
  }
  if (['en_route', 'on_site'].includes(svc.status)) return { reply: await handleInside24hVisit(svc, ctx) };
  const elig = await reschedulePublic.pageEligibility(svc, new Date(), db);
  if (!elig.ok) {
    const insideNotice = ['notice_window', 'inside_notice_window', 'self_serve_notice'].includes(elig.reason) || elig.code === 'SELF_SERVE_NOTICE' || reschedulePublic.isUnheldMoveNoticeBlocked(svc);
    return { reply: insideNotice ? await handleInside24hVisit(svc, ctx) : `Visit cannot be self-moved (${elig.reason}). Explain politely and offer transfer_to_office or log_callback.` };
  }
  return { svc, elig };
}

async function mapRescheduleCommitErr(err, svc, date, startClock, ctx) {
  if (err?.code === 'HOLD_RELEASE_REPLAY') return replayReplyText(date, startClock);
  if (err?.code === 'SELF_SERVE_NOTICE') return handleInside24hVisit(svc, ctx);
  if (err?.code === 'SLOT_TAKEN') return require('./relay-booking').SLOT_NOT_OPEN;
  if (err?.code === 'MOVE_LIMIT' || err?.statusCode === 409) return 'That visit cannot be moved automatically right now. Offer log_callback or transfer_to_office.';
  throw err;
}

async function executeVoiceRescheduleCommit({ svc, elig, offer, matched, startClock, hhmm, ctx, reschedulePublic, note }) {
  const dur = svc.estimated_duration_minutes || offer.duration || 60;
  const newWindow = { start: String(matched.start_time || matched.startTime24 || startClock).slice(0, 5), end: String(matched.end_time || matched.endTime24 || hhmm(offer.startMinutes + dur)).slice(0, 5) };
  const { beforeMove, moveGuard } = buildVoiceMoveGuards(svc, elig, offer.date, newWindow, ctx, reschedulePublic);
  const holdRelease = require('../visit-hold').visitHoldLive() ? { releaseHold: true } : {};
  try {
    await require('../rebooker').reschedule(svc.id, offer.date, newWindow, 'customer_request', 'customer_self_serve', {
      technicianId: matched.technician_id, travelGap: true, seriesPolicy: 'single', capacityPlacement: true, placeInRoute: reschedulePublic.bookingPlacesInRoute(), beforeMove, moveGuard, ...holdRelease,
      ...(matched.make_room === true ? { allowMakeRoom: true } : {}),
      expect: { scheduled_date: svc.scheduled_date, window_start: svc.window_start, customer_id: svc.customer_id, visit_id: svc.visit_id ?? null },
      ...(await reschedulePublic.dayPromiseMoveIntent(svc).catch(() => ({}))),
    });
  } catch (err) {
    return mapRescheduleCommitErr(err, svc, offer.date, newWindow.start, ctx);
  }
  await require('../appointment-reminders').handleReschedule(svc.id, `${offer.date}T${newWindow.start}`, { sendNotification: false, expectSchedule: { date: offer.date, windowStart: newWindow.start } })
    .catch((err) => logger.warn(`[voice-v2] handleReschedule reminder sync failed for ${svc.id}: ${safeErrCode(err)}`));
  if (typeof ctx.markRescheduled === 'function') ctx.markRescheduled(svc.id, { confirmed: true });
  return `Visit rescheduled to ${offer.date} (${formatArrivalRange(`${newWindow.start}:00`, newWindow.start)}). Tell the caller clearly.${note}`;
}

function isSameSlotUnheldReplay(svc, offerDate, startClock) {
  return !require('../visit-hold').rowIsHeld(svc) && ['pending', 'confirmed', 'rescheduled'].includes(svc.status)
    && dateOnlyString(svc.scheduled_date) === offerDate && String(svc.window_start || '').slice(0, 5) === startClock;
}

// Moves this one visit, by its own rules. `note` is added to what the caller is told.
async function moveOneVisit({ svc, elig, offer, startClock, hhmm, db, ctx, reschedulePublic }, note) {
  const config = await require('../../routes/booking')._internals.loadBookingConfig();
  const guardMsg = await checkRescheduleNoticeAndLimits({ svc, elig, offerDate: offer.date, startClock, config, db, ctx, reschedulePublic });
  if (guardMsg) return guardMsg;
  const avail = await reschedulePublic.buildAvailabilityForService(svc, { rangeFrom: offer.date, rangeTo: offer.date, config, offer: false });
  const matched = findMatchedRescheduleSlot(avail, offer.date, offer.startMinutes);
  if (!matched) return require('./relay-booking').SLOT_NOT_OPEN;
  if (ctx.sandbox === true) {
    if (typeof ctx.markRescheduled === 'function') ctx.markRescheduled(svc.id, { confirmed: true, sandbox: true });
    return `Sandbox test: verified >24h move for ${svc.service_type} to ${offer.date}. Nothing written on sandbox.`;
  }
  if (!(await isLiveCallRecord(db, ctx))) return 'Rescheduling cannot be finalized without a live call record; save details with log_callback instead.';
  return executeVoiceRescheduleCommit({ svc, elig, offer, matched, startClock, hhmm, ctx, reschedulePublic, note });
}

async function handleRescheduleVisit(args, ctx) {
  const isAttested = ctx.attested === true || ctx.callerAttested === true;
  if (!ctx.customerId || ctx.callerVerified !== true || ctx.customerTier !== 'full' || !isAttested) {
    return 'Rescheduling directly requires an attested primary account phone connection. Use log_callback or transfer_to_office so our team can confirm and move your visit.';
  }
  const db = ctx.db || require('../../models/db');
  const reschedulePublic = require('../../routes/reschedule-public')._internals;
  const loaded = await loadEligibleVisitForReschedule(db, args, ctx, reschedulePublic);
  if (loaded.reply) return loaded.reply;
  const offer = trimStr(args.slot_ref) && typeof ctx.resolveSlotRef === 'function' ? ctx.resolveSlotRef(trimStr(args.slot_ref)) : null;
  if (!offer) return 'Ask what new day/time works, call find_slots first, then call reschedule_visit with the slot_ref.';
  const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  const startClock = hhmm(offer.startMinutes);
  if (isSameSlotUnheldReplay(loaded.svc, offer.date, startClock)) return replayReplyText(offer.date, startClock);
  return require('./linked-visits-call').moveWithLinked({
    svc: loaded.svc, args, date: offer.date, start: startClock, ctx, isLive: () => isLiveCallRecord(db, ctx),
    moveOne: (note) => moveOneVisit({ ...loaded, offer, startClock, hhmm, db, ctx, reschedulePublic }, note),
  });
}

async function handleLogCallback(args, ctx) {
  const relayTools = require('./relay-tools');
  const leadCtx = typeof ctx.markCaptured === 'function' ? { ...ctx, markCaptured: (row, opts = {}) => ctx.markCaptured(row, { ...opts, holdOpen: true }) } : ctx;
  const cleanArgs = { ...args };
  delete cleanArgs.email;
  delete cleanArgs.estimate_requested;
  if (args.is_reservice === true && ctx.customerId && ctx.callerVerified === true && ctx.customerTier === 'full') {
    const lane = /\blawn|turf|grass|weed|shrub|tree|fertiliz/i.test(String(args.requested_service || args.call_summary || '')) ? 'lawn' : 'pest';
    const res = await relayTools.executeTool('request_reservice', { lane, issue: args.call_summary, urgent: Boolean(args.urgency_reason) }, leadCtx);
    if (args.do_not_contact_request === true || args.contact_preference || args.preferred_contact_method) {
      const consentRes = await relayTools.executeTool('capture_lead', { call_summary: args.call_summary, contact_preference: args.contact_preference, preferred_contact_method: args.preferred_contact_method, do_not_contact_request: args.do_not_contact_request }, leadCtx)
        .catch(() => 'Contact preference update failed; tell the office.');
      return `${res} Contact preference update: ${consentRes}`;
    }
    return res;
  }
  return relayTools.executeTool('capture_lead', cleanArgs, leadCtx);
}

const TOOL_HANDLERS = {
  get_caller_context: handleGetCallerContext, get_pricing: handleGetPricing, find_slots: handleFindSlots, book_visit: handleBookVisit,
  reschedule_visit: handleRescheduleVisit, log_callback: handleLogCallback, transfer_to_office: (args, ctx) => require('./relay-transfer').transferToOfficeText(args, ctx),
};

async function executeRealtimeV2Tool(name, args = {}, ctx = {}) {
  if (ctx.practiceLine === true && !PRACTICE_ALLOWED_TOOLS.has(name)) return 'This is a practice line. It cannot read accounts, modify bookings, or transfer calls.';
  const fn = TOOL_HANDLERS[name];
  if (!fn) return `Unknown tool "${String(name || '').slice(0, 40)}".`;
  try {
    return await fn(args, ctx);
  } catch (err) {
    logger.warn(`[voice-v2] tool ${String(name || '')} failed: ${safeErrCode(err)}`);
    if (ctx && typeof ctx === 'object') ctx.toolFailed = true;
    return 'That system check could not finish right now. Offer a callback via log_callback or transfer if the office is open.';
  }
}

module.exports = { REALTIME_V2_TOOL_DEFS, activeRealtimeV2Tools, preloadCallerContext, executeRealtimeV2Tool };
