'use strict';

/**
 * Tier 1 Build 2 field reliability & compliance helpers ($0/mo, read-only, zero customer comms):
 *   1. evaluateArrivalPromises   — Surfaces office-recorded technician promises at ARRIVAL across ALL
 *      service lines (including Lawn and Tree & Shrub), strictly redacting access codes/phones and
 *      never exposing raw call transcripts or recordings to technicians.
 *   2. evaluateCompanionServices — Checks same-driveway companion services (e.g. Pest + Lawn + T&S)
 *      AND earlier open on_site stops on today's route so unfinished work is caught while parked.
 *   3. evaluatePreRollGate       — Paid-shift ONLY (FLSA 29 CFR 785: silent before clock-in / off-shift).
 *      Checks required truck gear / open missing-or-damaged tool alerts and Florida / Manatee County
 *      fertilizer certification readiness before rolling to a Lawn or Tree & Shrub stop.
 */
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { redactAccessCodes } = require('./context-aggregator');
const { openVisitPromises } = require('./service-report/visit-promises');
const truckKit = require('./truck-kit');

const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
const FERT_SERVICE_RE = /\b(lawn|turf|fertiliz|tree\s*&?\s*shrub|ornamental|palm)\b/i;
const FERT_CERT_RE = /\b(lf|gi-?bmp|manatee|fertiliz|limited\s+commercial\s+fertilizer)\b/i;
const DEAD_STATUSES = new Set(['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show']);
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show']);

function sanitizeFieldLine(text, max = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return redactAccessCodes(clean).replace(PHONE_RE, '[redacted]').slice(0, max).trim();
}

// The open promises for this stop, newest first, codes and phone numbers removed. Throws when they cannot be read.
async function openArrivalPromises(conn, stop) {
  const promises = await openVisitPromises(conn, { customerId: stop.customer_id });
  return (Array.isArray(promises) ? promises : [])
    .map((p) => sanitizeFieldLine(p && p.description, 160))
    .filter(Boolean)
    .slice(0, 5);
}

async function evaluateArrivalPromises(conn, stop) {
  if (!stop || !stop.customer_id) return ['No active stop selected for promise check.'];
  let cleanLines = [];
  try {
    cleanLines = await openArrivalPromises(conn, stop);
  } catch {
    return ['Customer promises could not be read right now. Check the visit brief before starting.'];
  }
  if (!cleanLines.length) {
    return ['No open office promises on file for this stop.'];
  }
  const header = cleanLines.length === 1
    ? '1 customer promise on file before you start:'
    : `${cleanLines.length} customer promises on file before you start:`;
  return [header, ...cleanLines.map((line, i) => `${i + 1}. ${line}`)];
}

function sameDrivewayMatch(a, b) {
  if (!a || !b || String(a.customer_id) !== String(b.customer_id)) return false;
  if (a.property_id && b.property_id) return String(a.property_id) === String(b.property_id);
  const addrA = String(a.address_line1 || a.service_address_line1 || '').trim().toLowerCase();
  const addrB = String(b.address_line1 || b.service_address_line1 || '').trim().toLowerCase();
  if (addrA && addrB) return addrA === addrB;
  return false;
}

async function evaluateCompanionServices(conn, stop, now = new Date()) {
  if (!stop || !stop.technician_id) return [];
  const today = stop.scheduled_date || etDateString(now);
  let rows = [];
  try {
    rows = await conn('scheduled_services')
      .where('scheduled_services.technician_id', stop.technician_id)
      .where('scheduled_services.scheduled_date', today)
      .select(
        'scheduled_services.id',
        'scheduled_services.customer_id',
        'scheduled_services.property_id',
        'scheduled_services.service_address_line1',
        'scheduled_services.service_type',
        'scheduled_services.status',
        'scheduled_services.track_state',
      );
  } catch {
    return [];
  }
  const activeToday = (Array.isArray(rows) ? rows : []).filter((r) => !DEAD_STATUSES.has(r.status));
  const lines = [];

  const siblings = activeToday.filter((r) => sameDrivewayMatch(r, stop));
  if (siblings.length > 1) {
    const done = siblings.filter((r) => r.status === 'completed').length;
    const otherOpen = siblings.filter((r) => String(r.id) !== String(stop.id) && !TERMINAL_STATUSES.has(r.status));
    if (otherOpen.length) {
      const names = otherOpen.map((r) => r.service_type || 'companion service').join(', ');
      lines.push(`Driveway check: ${siblings.length} services scheduled (${done} finished). Still open here: ${names}.`);
    } else {
      lines.push(`Driveway check: all ${siblings.length} services at this address are accounted for.`);
    }
  }

  const earlierOpenOnSite = activeToday.filter((r) => (
    String(r.id) !== String(stop.id)
    && !sameDrivewayMatch(r, stop)
    && !TERMINAL_STATUSES.has(r.status)
    && (r.status === 'on_site' || r.track_state === 'on_property')
  ));
  if (earlierOpenOnSite.length) {
    const label = earlierOpenOnSite.length === 1
      ? `1 earlier stop still open on site (${earlierOpenOnSite[0].service_type || 'visit'}). Close it before driving off.`
      : `${earlierOpenOnSite.length} earlier stops still open on site. Close them before driving off.`;
    lines.push(label);
  }
  return lines;
}

async function isOnPaidShift(conn, technicianId) {
  try {
    const activeShift = await conn('time_entries')
      .where({ technician_id: technicianId, entry_type: 'shift', status: 'active' })
      .first('id');
    return Boolean(activeShift && activeShift.id);
  } catch {
    return false;
  }
}

async function readTechQualifications(conn, technicianId) {
  try {
    const row = await conn('technicians')
      .where({ id: technicianId })
      .first('id', 'role', 'fl_applicator_license', 'license_expiry', 'license_categories');
    return row || null;
  } catch {
    return null;
  }
}

function isExpiredDate(value, now) {
  const iso = dateOnlyString(value);
  return Boolean(iso && iso < etDateString(now));
}

function checkFertQualificationWarning(techRow, stop, now = new Date()) {
  if (!FERT_SERVICE_RE.test(String(stop?.service_type || ''))) return null;
  if (techRow?.role === 'admin' || techRow?.role === 'owner') return null;
  if (!techRow) {
    return 'Compliance check: could not verify technician fertilizer certification profile. Confirm Florida LF / Manatee County cert with Adam before applying fertilizer.';
  }
  const cats = typeof techRow.license_categories === 'string'
    ? techRow.license_categories
    : JSON.stringify(techRow.license_categories || '');
  if (!FERT_CERT_RE.test(`${techRow.fl_applicator_license || ''} ${cats}`)) {
    return 'Compliance check: Florida LF / Manatee County fertilizer cert is not on file for this technician profile. Confirm with Adam before applying fertilizer.';
  }
  if (isExpiredDate(techRow.license_expiry, now)) {
    return 'Compliance check: technician fertilizer license expiry date is in the past. Confirm active cert with Adam before applying fertilizer.';
  }
  return null;
}

async function truckKitWarnings(technicianId, { conn, now = new Date() } = {}) {
  try {
    const kit = await truckKit.truckKitStatus(technicianId, { conn, now });
    const warnings = [];
    const openIssues = (kit?.kit || []).filter((item) => Boolean(item?.open_issue));
    if (openIssues.length) {
      const names = openIssues.slice(0, 4).map((i) => i.name || i.label || 'tool').join(', ');
      warnings.push(`Truck gear alert (${openIssues.length}): ${names}.`);
    }
    const missingTools = [...new Set(
      (kit?.gaps || [])
        .flatMap((g) => (Array.isArray(g?.missing) ? g.missing : []))
        .map((label) => String(label || '').trim())
        .filter(Boolean),
    )].slice(0, 4);
    if (missingTools.length) warnings.push(`Not on your truck for today: ${missingTools.join(', ')}.`);
    return warnings;
  } catch {
    // Truck kit is advisory; never block a tech if no vehicle is linked yet.
    return [];
  }
}

async function evaluatePreRollGate(conn, { technicianId, stop, now = new Date() } = {}) {
  if (!technicianId || !stop) return ['No active stop selected for pre-roll check.'];
  if (!(await isOnPaidShift(conn, technicianId))) {
    return ['Pre-roll checks run after your paid shift starts (never off the clock).'];
  }
  const [techRow, kitWarnings] = await Promise.all([
    readTechQualifications(conn, technicianId),
    truckKitWarnings(technicianId, { conn, now }),
  ]);
  const fertWarn = checkFertQualificationWarning(techRow, stop, now);
  const warnings = [fertWarn, ...kitWarnings].filter(Boolean);
  return warnings.length ? warnings : ['Pre-roll check clear: qualifications and truck gear look good for this stop.'];
}

module.exports = {
  openArrivalPromises,
  evaluateArrivalPromises,
  evaluateCompanionServices,
  evaluatePreRollGate,
  _test: { sanitizeFieldLine, sameDrivewayMatch, checkFertQualificationWarning, isOnPaidShift },
};
