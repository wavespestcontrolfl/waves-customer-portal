'use strict';

/**
 * On-site mowing-day capture during Lawn Care Service visits (owner 2026-12-21, "mow line").
 * Shown only when nothing is saved under Mowing (mowingNothingSaved), the visit is a Lawn Care
 * Service, and it is at the customer's primary home. Never overwrites a customer's saved entry:
 * uses compare-and-swap on both the property-preferences advisory lock and SQL WHERE predicate.
 */

const logger = require('./logger');
const { PREFS_FIELD_SCHEMAS } = require('./property-preferences-schema');
const { parseDays } = require('../utils/mowing-schedule');
const { mowingNothingSaved } = require('./irrigation-weekly-email');
const { isLawnCareService } = require('./auto-dispatch/mowing-days');
const { verifyVisitMatchesPrimaryHome } = require('./tech-irrigation-capture');

const EMPTY_MOW_SQL = "(mowing_days IS NULL OR mowing_days = '[]'::jsonb OR mowing_days = 'null'::jsonb) AND COALESCE(BTRIM(mowing_time_of_day), '') = '' AND COALESCE(BTRIM(mowing_notes), '') = ''";
const REPLACE_MOW_SQL = "mowing_days = ?::jsonb AND COALESCE(BTRIM(mowing_time_of_day), '') = '' AND COALESCE(BTRIM(mowing_notes), '') = ''";

function validateSingleDay(raw, fieldName) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { value: null, error: `${fieldName} must be one of Mon, Tue, Wed, Thu, Fri, Sat, Sun` };
  }
  const trimmed = raw.trim();
  const { value, error } = PREFS_FIELD_SCHEMAS.mowingDays.label(fieldName).validate([trimmed]);
  if (error || !Array.isArray(value) || value.length !== 1) {
    return { value: null, error: `${fieldName} must be one of Mon, Tue, Wed, Thu, Fri, Sat, Sun` };
  }
  return { value: value[0], error: null };
}

function parseTechMowingDayCapture(source = {}) {
  const errors = [];
  const day = validateSingleDay(source.mowingDay ?? source.mowing_day, 'mowingDay');
  if (day.error) errors.push(day.error);

  const rawReplace = source.replacingDay ?? source.replacing_day;
  let replacingDay = null;
  if (rawReplace !== undefined && rawReplace !== null && rawReplace !== '') {
    const rep = validateSingleDay(rawReplace, 'replacingDay');
    if (rep.error) errors.push(rep.error);
    else replacingDay = rep.value;
  }

  return { errors, mowingDay: day.value, replacingDay };
}

function mowingHasExtraDetails(row) {
  return Boolean(String(row?.mowing_time_of_day || '').trim() || String(row?.mowing_notes || '').trim());
}

function matchesExpectedMowing(row, replacingDay) {
  if (replacingDay == null) return mowingNothingSaved(row || {});
  if (mowingHasExtraDetails(row)) return false;
  const days = parseDays(row?.mowing_days);
  return days.length === 1 && days[0] === replacingDay;
}

function alreadySavedConflict(row) {
  return {
    ok: false,
    status: 409,
    code: 'MOWING_ALREADY_SAVED',
    error: 'Mowing schedule is already saved on this customer profile',
    existingMowingDays: parseDays(row?.mowing_days),
    hasMowingDetails: mowingHasExtraDetails(row),
  };
}

async function readPrefsMowingRow(conn, customerId) {
  return conn('property_preferences')
    .where({ customer_id: customerId })
    .first('id', 'mowing_days', 'mowing_time_of_day', 'mowing_notes');
}

/**
 * Decides whether FastCompleteLawnSheet should display the one-line mowing-day prompt.
 * Fails closed (false) on any read error so a failed lookup hides the line cleanly.
 */
async function canShowTechMowDayCapture({ svc, knex }) {
  if (!svc?.id || !svc?.customer_id || !isLawnCareService(svc.service_type)) return false;
  try {
    const homeCheck = await verifyVisitMatchesPrimaryHome(knex, svc.customer_id, svc.id);
    if (!homeCheck.ok) return false;
    const prefs = await readPrefsMowingRow(knex, svc.customer_id);
    return mowingNothingSaved(prefs || {});
  } catch (err) {
    logger.warn(`[lawn-fast] mow-day capture check unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return false;
  }
}

async function writeMowingDayCas(trx, { existing, customerId, mowingDay, replacingDay, now }) {
  const encoded = JSON.stringify([mowingDay]);
  if (!existing) {
    const inserted = await trx('property_preferences')
      .insert({ customer_id: customerId, mowing_days: encoded, created_at: now, updated_at: now })
      .onConflict('customer_id')
      .ignore()
      .returning('id');
    return Array.isArray(inserted) ? inserted.length > 0 : Boolean(inserted);
  }
  const query = trx('property_preferences').where({ customer_id: customerId });
  if (replacingDay == null) query.whereRaw(EMPTY_MOW_SQL);
  else query.whereRaw(REPLACE_MOW_SQL, [JSON.stringify([replacingDay])]);
  const updated = await query.update({ mowing_days: encoded, updated_at: now });
  return Number(updated) > 0;
}

async function applyTechMowingDayCaptureToPrefs({ trx, customerId, serviceId, mowingDay, replacingDay = null }) {
  if (!trx || !customerId || !mowingDay) return { ok: false, status: 400, error: 'customerId, serviceId, and mowingDay are required' };

  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    ['property-preferences', String(customerId)],
  );
  const homeCheck = await verifyVisitMatchesPrimaryHome(trx, customerId, serviceId);
  if (!homeCheck.ok) {
    return homeCheck.status === 409
      ? { ok: false, status: 409, error: 'Mowing day only applies to the customer primary home' }
      : homeCheck;
  }
  const visitType = await trx('scheduled_services').where({ id: serviceId }).first('service_type');
  if (!isLawnCareService(visitType?.service_type)) {
    return { ok: false, status: 400, error: 'Mowing day capture only applies to Lawn Care Service visits' };
  }

  const existing = await readPrefsMowingRow(trx, customerId);
  if (replacingDay != null && replacingDay === mowingDay && matchesExpectedMowing(existing, mowingDay)) {
    return { ok: true, mowingDays: [mowingDay], unchanged: true };
  }
  if (!matchesExpectedMowing(existing, replacingDay)) {
    return alreadySavedConflict(existing);
  }

  const wrote = await writeMowingDayCas(trx, { existing, customerId, mowingDay, replacingDay, now: new Date() });
  if (!wrote) {
    const latest = await readPrefsMowingRow(trx, customerId);
    return alreadySavedConflict(latest);
  }
  return { ok: true, mowingDays: [mowingDay] };
}

module.exports = {
  parseTechMowingDayCapture,
  canShowTechMowDayCapture,
  applyTechMowingDayCaptureToPrefs,
};
