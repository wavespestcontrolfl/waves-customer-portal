/**
 * Equipment Maintenance & Fleet Tracking Service
 *
 * Handles maintenance scheduling, mileage tracking, cost analysis,
 * and alert generation for the Waves equipment fleet.
 */
const db = require('../models/db');
const logger = require('./logger');
const { v4: uuidv4 } = require('uuid');
const { etDateString, etYearStart, etCalendarDaysUntil, etCalendarDayOf, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { addDateOnlyDays, addMonthsSameDay, validDateOnly } = require('../utils/date-only');

// Overdue or due soon, by date, miles or hours, whichever comes first. `current_miles` and
// `current_hours` are the equipment's own readings.
function dueStateOf({ next_due_at: at, next_due_miles: miles, next_due_hours: hours, notify_days_before: notice, current_miles: milesNow, current_hours: hoursNow }) {
  const left = [
    [at ? etCalendarDaysUntil(at) : Infinity, notice || 7],
    [miles && milesNow ? miles - milesNow : Infinity, 500],
    [hours && hoursNow ? parseFloat(hours) - parseFloat(hoursNow) : Infinity, 10],
  ];
  const isOverdue = left.some(([remaining]) => remaining <= 0);
  return { isOverdue, isDueSoon: !isOverdue && left.some(([remaining, soon]) => remaining <= soon) };
}

// ─── Nightly Maintenance Check ───────────────────────────────────
/**
 * Check all active maintenance schedules and flag overdue items.
 * Called nightly by equipment-crons.js.
 */
async function checkMaintenanceDue() {
  const tag = '[equipment-maintenance] checkMaintenanceDue';
  try {
    const schedules = await db('maintenance_schedules')
      .join('equipment', 'maintenance_schedules.equipment_id', 'equipment.id')
      .where('maintenance_schedules.is_active', true)
      .whereIn('equipment.status', ['active', 'maintenance', 'in_service'])
      .select(
        'maintenance_schedules.*',
        'equipment.name as equipment_name',
        'equipment.asset_tag',
        'equipment.current_miles',
        'equipment.current_hours',
        'equipment.category'
      );

    // Due dates are ET calendar days; the server clock is UTC, which put
    // "today" a day ahead from 8 PM ET (operations audit OP-15).
    const today = etDateString();
    let overdueCount = 0;
    let dueSoonCount = 0;
    const openBefore = new Set(await db('maintenance_alerts').whereIn('status', ['new', 'acknowledged']).pluck('id'));
    const due = [];

    for (const schedule of schedules) {
      const { isOverdue, isDueSoon } = dueStateOf(schedule);

      // Update overdue flag
      if (isOverdue !== schedule.is_overdue) {
        await db('maintenance_schedules')
          .where('id', schedule.id)
          .update({ is_overdue: isOverdue, updated_at: db.fn.now() });
      }

      // Generate alerts
      if (isOverdue) {
        overdueCount++;
        due.push({ alert: await generateMaintenanceAlert(schedule, true), schedule, isOverdue });
      } else if (isDueSoon) {
        dueSoonCount++;
        due.push({ alert: await generateMaintenanceAlert(schedule, false), schedule, isOverdue });
      }
    }

    await require('./service-due-bell').noteServiceDue(due.filter(({ alert }) => !openBefore.has(alert.id)));

    // Check for follow-ups due
    const followUps = await db('maintenance_records')
      .where('follow_up_needed', true)
      .where('follow_up_date', '<=', today)
      .whereNotExists(function () {
        this.select('id').from('maintenance_alerts')
          .whereRaw('maintenance_alerts.equipment_id = maintenance_records.equipment_id')
          .where('alert_type', 'follow_up_due')
          .where('status', 'new')
          .whereRaw("maintenance_alerts.title LIKE '%' || maintenance_records.task_name || '%'");
      });

    for (const fu of followUps) {
      const equipment = await db('equipment').where('id', fu.equipment_id).first();
      if (equipment) {
        await db('maintenance_alerts').insert({
          id: uuidv4(),
          equipment_id: fu.equipment_id,
          alert_type: 'follow_up_due',
          severity: 'medium',
          title: `Follow-up Due: ${fu.task_name} — ${equipment.name} ${equipment.asset_tag || ''}`.trim(),
          description: fu.follow_up_notes || `Follow-up inspection due for ${fu.task_name}`,
          status: 'new',
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
      }
    }

    logger.info(`${tag} Complete: ${overdueCount} overdue, ${dueSoonCount} due soon, ${followUps.length} follow-ups`);
    return { overdueCount, dueSoonCount, followUpCount: followUps.length };
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Record Maintenance ──────────────────────────────────────────
// The day the work was done, and the moment to store. Work logged for today keeps the clock time;
// a past day is stored at noon ET, so no time zone moves it to the day before.
function serviceDay(performedAt) {
  const today = etDateString();
  if (!performedAt) return { day: today, at: db.fn.now() };
  const parsed = Number.isNaN(new Date(performedAt).getTime()) ? null : etCalendarDayOf(performedAt);
  const problem = !validDateOnly(parsed) ? 'The service date is not a real date' : parsed > today ? 'The service date is in the future' : null;
  if (problem) throw Object.assign(new Error(problem), { isOperational: true, statusCode: 400 });
  return { day: parsed, at: parsed === today ? db.fn.now() : parseETDateTime(`${parsed}T12:00`) };
}

// When a task is due again, counted from the day it was done. Work logged for today with no reading
// uses the one on file; past work with no reading has no mile or hour point, only its date.
function nextDueAfter(schedule, day, equipment, { miles, hours }) {
  const reading = (given, onFile) => Number(given || (day === etDateString() && onFile) || 0);
  const milesDone = reading(miles, equipment?.current_miles);
  const hoursDone = reading(hours, equipment?.current_hours);
  const due = {};
  if (milesDone) due.last_performed_miles = Math.trunc(milesDone);
  if (hoursDone) due.last_performed_hours = hoursDone;
  if (schedule.interval_days) due.next_due_at = addDateOnlyDays(day, schedule.interval_days);
  else if (schedule.interval_months) due.next_due_at = addMonthsSameDay(day, schedule.interval_months);
  if (schedule.interval_miles) due.next_due_miles = milesDone ? Math.trunc(milesDone) + schedule.interval_miles : null;
  if (schedule.interval_hours) due.next_due_hours = hoursDone ? hoursDone + schedule.interval_hours : null;
  return due;
}

/**
 * Record a completed maintenance event, update schedule, update equipment condition.
 */
async function recordMaintenance({
  equipmentId, scheduleId, maintenanceType, taskName, description,
  performedBy, performedAt, vendorName, milesAtService, hoursAtService,
  conditionBefore, conditionAfter, partsCost = 0, laborCost = 0,
  vendorCost = 0, partsUsed, downtimeHours = 0, followUpNeeded = false,
  followUpNotes, followUpDate, warrantyClaim = false, receiptUrl,
}) {
  const tag = '[equipment-maintenance] recordMaintenance';
  try {
    const { day, at } = serviceDay(performedAt);
    const totalCost = parseFloat(partsCost || 0) + parseFloat(laborCost || 0) + parseFloat(vendorCost || 0);

    const recordId = uuidv4();
    const record = {
      id: recordId,
      equipment_id: equipmentId,
      schedule_id: scheduleId || null,
      maintenance_type: maintenanceType || 'scheduled',
      task_name: taskName,
      description: description || null,
      performed_at: at,
      performed_by: performedBy || null,
      vendor_name: vendorName || null,
      miles_at_service: milesAtService || null,
      hours_at_service: hoursAtService || null,
      condition_before: conditionBefore || null,
      condition_after: conditionAfter || null,
      parts_cost: partsCost || 0,
      labor_cost: laborCost || 0,
      vendor_cost: vendorCost || 0,
      total_cost: totalCost,
      receipt_url: receiptUrl || null,
      downtime_hours: downtimeHours || 0,
      equipment_was_down: downtimeHours > 0,
      parts_used: partsUsed ? JSON.stringify(partsUsed) : null,
      follow_up_needed: followUpNeeded,
      follow_up_notes: followUpNotes || null,
      follow_up_date: followUpDate || null,
      warranty_claim: warrantyClaim,
      warranty_claim_status: warrantyClaim ? 'submitted' : null,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    };

    const [inserted] = await db('maintenance_records').insert(record).returning('*');

    // Update equipment condition
    const equipmentUpdates = { updated_at: db.fn.now() };
    if (conditionAfter) equipmentUpdates.condition_rating = conditionAfter;
    // Work logged late carries an older reading: the truck's miles never go down for it.
    if (milesAtService) equipmentUpdates.current_miles = db.raw('GREATEST(COALESCE(current_miles, 0), ?::int)', [parseInt(milesAtService, 10)]);
    // Hours too, but a reading taken today stands as typed: a new engine starts again at zero.
    if (hoursAtService) equipmentUpdates.current_hours = day === etDateString() ? hoursAtService : db.raw('GREATEST(COALESCE(current_hours, 0), ?::numeric)', [hoursAtService]);
    await db('equipment').where('id', equipmentId).update(equipmentUpdates);

    // Update schedule if linked
    if (scheduleId) {
      const schedule = await db('maintenance_schedules').where('id', scheduleId).first();
      // An older job logged after a newer one is history: it never moves the due point back.
      if (schedule && !(schedule.last_performed_at && etCalendarDayOf(schedule.last_performed_at) > day)) {
        const equipment = await db('equipment').where('id', equipmentId).first();
        const scheduleUpdates = {
          last_performed_at: at,
          last_performed_by: performedBy || null,
          updated_at: db.fn.now(),
          ...nextDueAfter(schedule, day, equipment, { miles: milesAtService, hours: hoursAtService }),
        };
        // Past work can already be due again.
        scheduleUpdates.is_overdue = dueStateOf({ ...equipment, ...schedule, ...scheduleUpdates }).isOverdue;

        await db('maintenance_schedules').where('id', scheduleId).update(scheduleUpdates);

        // Resolve any related alerts, unless the task is still overdue
        await db('maintenance_alerts')
          .where('schedule_id', scheduleId)
          .whereIn('status', scheduleUpdates.is_overdue ? [] : ['new', 'acknowledged'])
          .update({
            status: 'resolved',
            resolved_at: db.fn.now(),
            resolved_by: performedBy || 'system',
            updated_at: db.fn.now(),
          });
      }
    }

    // Log downtime if equipment was down
    if (downtimeHours > 0) {
      await db('equipment_downtime_log').insert({
        id: uuidv4(),
        equipment_id: equipmentId,
        maintenance_record_id: recordId,
        reason: taskName,
        started_at: db.fn.now(),
        ended_at: db.fn.now(),
        duration_hours: downtimeHours,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
    }

    logger.info(`${tag} Recorded: ${taskName} on ${equipmentId}, cost: $${totalCost}`);
    return inserted;
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Log Mileage ─────────────────────────────────────────────────
/**
 * Upsert daily mileage for a vehicle. Calculates IRS deduction at $0.70/mile.
 */
async function logMileage({
  vehicleId, logDate, odometerStart, odometerEnd,
  businessMiles, personalMiles = 0, fuelGallons, fuelCost,
  jobsServiced, jobIds, source = 'manual', loggedBy, notes,
}) {
  const tag = '[equipment-maintenance] logMileage';
  try {
    const totalMiles = odometerEnd - odometerStart;
    if (totalMiles < 0) throw new Error('Odometer end must be greater than start');

    const bMiles = businessMiles != null ? parseFloat(businessMiles) : totalMiles - parseFloat(personalMiles || 0);
    const pMiles = parseFloat(personalMiles || 0);
    const businessPct = totalMiles > 0 ? Math.round((bMiles / totalMiles) * 10000) / 100 : 100;
    const irsRate = 0.70;
    const irsDeduction = Math.round(bMiles * irsRate * 100) / 100;
    const fuelPricePerGallon = fuelGallons && fuelCost
      ? Math.round((parseFloat(fuelCost) / parseFloat(fuelGallons)) * 1000) / 1000
      : null;

    const data = {
      vehicle_id: vehicleId,
      log_date: logDate,
      odometer_start: odometerStart,
      odometer_end: odometerEnd,
      total_miles: totalMiles,
      source,
      business_miles: bMiles,
      personal_miles: pMiles,
      business_pct: businessPct,
      fuel_gallons: fuelGallons || null,
      fuel_cost: fuelCost || null,
      fuel_price_per_gallon: fuelPricePerGallon,
      jobs_serviced: jobsServiced || null,
      job_ids: jobIds ? JSON.stringify(jobIds) : null,
      irs_standard_rate: irsRate,
      irs_deduction_amount: irsDeduction,
      logged_by: loggedBy || null,
      notes: notes || null,
      updated_at: db.fn.now(),
    };

    // Upsert: update if exists for this vehicle+date, insert otherwise
    const existing = await db('vehicle_mileage_log')
      .where({ vehicle_id: vehicleId, log_date: logDate })
      .first();

    let result;
    if (existing) {
      [result] = await db('vehicle_mileage_log')
        .where('id', existing.id)
        .update(data)
        .returning('*');
    } else {
      data.created_at = db.fn.now();
      [result] = await db('vehicle_mileage_log')
        .insert(data)
        .returning('*');
    }

    // A trip logged late carries an older reading: the truck's miles never go down for it.
    await db('equipment')
      .where('id', vehicleId)
      .update({ current_miles: db.raw('GREATEST(COALESCE(current_miles, 0), ?::int)', [parseInt(odometerEnd, 10)]), updated_at: db.fn.now() });

    logger.info(`${tag} Logged ${totalMiles} miles for ${vehicleId} on ${logDate}`);
    return result;
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Cost of Ownership ──────────────────────────────────────────
/**
 * Calculate total cost of ownership for an equipment item.
 */
async function costOfOwnership(equipmentId) {
  const tag = '[equipment-maintenance] costOfOwnership';
  try {
    const equipment = await db('equipment').where('id', equipmentId).first();
    if (!equipment) throw new Error('Equipment not found');

    // Total maintenance cost
    const maintenanceAgg = await db('maintenance_records')
      .where('equipment_id', equipmentId)
      .select(
        db.raw('COALESCE(SUM(total_cost), 0) as total_maintenance'),
        db.raw('COUNT(*) as record_count'),
        db.raw('COALESCE(SUM(downtime_hours), 0) as total_downtime_hours')
      )
      .first();

    // Fuel costs (vehicles only)
    const fuelAgg = await db('vehicle_mileage_log')
      .where('vehicle_id', equipmentId)
      .select(
        db.raw('COALESCE(SUM(fuel_cost), 0) as total_fuel'),
        db.raw('COALESCE(SUM(total_miles), 0) as total_miles'),
        db.raw('COALESCE(SUM(business_miles), 0) as total_business_miles'),
        db.raw('COALESCE(SUM(irs_deduction_amount), 0) as total_irs_deduction')
      )
      .first();

    const purchasePrice = parseFloat(equipment.purchase_price || 0);
    const totalMaintenance = parseFloat(maintenanceAgg.total_maintenance);
    const totalFuel = parseFloat(fuelAgg.total_fuel);
    const totalCost = purchasePrice + totalMaintenance + totalFuel;

    // Age in months
    const purchaseDate = equipment.purchase_date ? new Date(equipment.purchase_date) : new Date(equipment.created_at);
    const now = new Date();
    const ageMonths = Math.max(1, (now.getFullYear() - purchaseDate.getFullYear()) * 12 + (now.getMonth() - purchaseDate.getMonth()));
    const monthlyCost = Math.round((totalCost / ageMonths) * 100) / 100;

    const totalMiles = parseFloat(fuelAgg.total_miles);
    const costPerMile = totalMiles > 0 ? Math.round((totalCost / totalMiles) * 100) / 100 : null;

    return {
      equipment_id: equipmentId,
      equipment_name: equipment.name,
      asset_tag: equipment.asset_tag,
      category: equipment.category,
      purchase_price: purchasePrice,
      purchase_date: equipment.purchase_date,
      age_months: ageMonths,
      total_maintenance: totalMaintenance,
      maintenance_count: parseInt(maintenanceAgg.record_count),
      total_fuel: totalFuel,
      total_cost: totalCost,
      monthly_cost: monthlyCost,
      cost_per_mile: costPerMile,
      total_miles: totalMiles,
      total_business_miles: parseFloat(fuelAgg.total_business_miles),
      total_irs_deduction: parseFloat(fuelAgg.total_irs_deduction),
      total_downtime_hours: parseFloat(maintenanceAgg.total_downtime_hours),
      condition_rating: equipment.condition_rating,
      salvage_value: parseFloat(equipment.salvage_value || 0),
    };
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Generate Maintenance Alert ──────────────────────────────────
async function resolveSupersededDueAlerts(scheduleId) {
  await db('maintenance_alerts')
    .where('schedule_id', scheduleId)
    .where('alert_type', 'maintenance_due')
    .whereIn('status', ['new', 'acknowledged'])
    .update({
      status: 'resolved',
      resolved_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
}

/**
 * Create a maintenance alert, deduplicating by schedule + type.
 * When a schedule escalates to overdue, resolve any open due-soon alert for it
 * so the same task never stays open twice.
 */
async function generateMaintenanceAlert(schedule, isOverdue) {
  try {
    const alertType = isOverdue ? 'maintenance_overdue' : 'maintenance_due';
    const severity = isOverdue
      ? (schedule.priority === 'critical' ? 'critical' : 'high')
      : (schedule.priority === 'high' ? 'medium' : 'low');

    // Check for existing unresolved alert for this schedule
    const existing = await db('maintenance_alerts')
      .where('schedule_id', schedule.id)
      .where('alert_type', alertType)
      .whereIn('status', ['new', 'acknowledged'])
      .first();

    if (existing) {
      if (isOverdue) await resolveSupersededDueAlerts(schedule.id);
      return existing;
    }

    const prefix = isOverdue ? 'OVERDUE' : 'DUE SOON';
    const title = `${prefix}: ${schedule.task_name} — ${schedule.equipment_name} ${schedule.asset_tag || ''}`.trim();

    let description = '';
    if (schedule.next_due_at) {
      // A DATE arrives as UTC midnight; formatted in ET it read one day early.
      // Anchor its own calendar day at noon UTC before formatting.
      const dueDate = new Date(`${etCalendarDayOf(schedule.next_due_at)}T12:00:00Z`);
      description += `Due date: ${dueDate.toLocaleDateString('en-US', { timeZone: 'America/New_York' })}. `;
    }
    if (schedule.next_due_miles) description += `Due at ${schedule.next_due_miles.toLocaleString()} miles. `;
    if (schedule.next_due_hours) description += `Due at ${schedule.next_due_hours} hours. `;
    if (schedule.estimated_cost) description += `Est. cost: $${schedule.estimated_cost}. `;

    const alert = {
      id: uuidv4(),
      equipment_id: schedule.equipment_id,
      schedule_id: schedule.id,
      alert_type: alertType,
      severity,
      title,
      description: description.trim(),
      status: 'new',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    };

    const [inserted] = await db('maintenance_alerts').insert(alert).returning('*');
    if (isOverdue) await resolveSupersededDueAlerts(schedule.id);
    logger.info(`[equipment-maintenance] Alert created: ${title}`);
    return inserted;
  } catch (err) {
    logger.error('[equipment-maintenance] generateMaintenanceAlert error:', err);
    throw err;
  }
}

// ─── Fleet Overview ──────────────────────────────────────────────
/**
 * Get fleet health stats for the dashboard.
 */
async function getFleetOverview() {
  try {
    const totalAssets = await db('equipment')
      .whereNotIn('status', ['retired', 'sold', 'lost'])
      .count('id as count')
      .first();

    const overdueSchedules = await db('maintenance_schedules')
      .where('is_overdue', true)
      .where('is_active', true)
      .count('id as count')
      .first();

    // The ET business year: UTC rolled YTD into the new year at 7 PM ET on
    // Dec 31 (operations audit OP-15).
    const yearStart = etYearStart();

    // performed_at is a timestamp: start at midnight ET on Jan 1, not UTC
    // midnight (7 PM ET on Dec 31).
    const ytdMaintenance = await db('maintenance_records')
      .where('performed_at', '>=', parseETDateTime(`${yearStart}T00:00`))
      .select(db.raw('COALESCE(SUM(total_cost), 0) as total'))
      .first();

    const ytdMileage = await db('vehicle_mileage_log')
      .where('log_date', '>=', yearStart)
      .select(
        db.raw('COALESCE(SUM(total_miles), 0) as total_miles'),
        db.raw('COALESCE(SUM(business_miles), 0) as business_miles'),
        db.raw('COALESCE(SUM(fuel_cost), 0) as total_fuel'),
        db.raw('COALESCE(SUM(fuel_gallons), 0) as total_gallons'),
        db.raw('COALESCE(SUM(irs_deduction_amount), 0) as total_irs_deduction')
      )
      .first();

    const activeDowntime = await db('equipment_downtime_log')
      .whereNull('ended_at')
      .count('id as count')
      .first();

    const alerts = await db('maintenance_alerts')
      .where('status', 'new')
      .count('id as count')
      .first();

    const lowCondition = await db('equipment')
      .where('condition_rating', '<=', 5)
      .whereNotIn('status', ['retired', 'sold', 'lost'])
      .count('id as count')
      .first();

    return {
      total_assets: parseInt(totalAssets.count),
      overdue_maintenance: parseInt(overdueSchedules.count),
      ytd_maintenance_spend: parseFloat(ytdMaintenance.total),
      ytd_total_miles: parseFloat(ytdMileage.total_miles),
      ytd_business_miles: parseFloat(ytdMileage.business_miles),
      ytd_fuel_cost: parseFloat(ytdMileage.total_fuel),
      ytd_fuel_gallons: parseFloat(ytdMileage.total_gallons),
      ytd_irs_deduction: parseFloat(ytdMileage.total_irs_deduction),
      active_downtime: parseInt(activeDowntime.count),
      open_alerts: parseInt(alerts.count),
      low_condition_count: parseInt(lowCondition.count),
    };
  } catch (err) {
    logger.error('[equipment-maintenance] getFleetOverview error:', err);
    throw err;
  }
}

// ─── Report Equipment Issue (Tech PWA) ───────────────────────────
/**
 * Technician reports an equipment issue from the field. The truck check
 * (services/truck-kit.js) reuses it with its own alert type and title; a
 * missing tool passes adjustCondition false, since it has no condition to judge.
 */
async function reportEquipmentIssue({ equipmentId, technicianId, description, severity = 'medium', alertType = 'condition_low', title = null, adjustCondition = true, conn = db }) {
  const tag = '[equipment-maintenance] reportEquipmentIssue';
  try {
    const equipment = await conn('equipment').where('id', equipmentId).first();
    if (!equipment) throw new Error('Equipment not found');

    let techName = 'Unknown Tech';
    if (technicianId) {
      const tech = await conn('technicians').where('id', technicianId).first();
      if (tech) techName = tech.name;
    }

    const alert = {
      id: uuidv4(),
      equipment_id: equipmentId,
      alert_type: alertType,
      severity,
      title: title || `Issue Reported: ${equipment.name} ${equipment.asset_tag || ''} — by ${techName}`.trim(),
      description: description || 'Equipment issue reported from the field.',
      status: 'new',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    };

    const [inserted] = await conn('maintenance_alerts').insert(alert).returning('*');

    // Lower condition rating if severity is high/critical
    if (adjustCondition && (severity === 'high' || severity === 'critical')) {
      const newRating = Math.max(1, (equipment.condition_rating || 5) - 2);
      await conn('equipment').where('id', equipmentId).update({
        condition_rating: newRating,
        updated_at: db.fn.now(),
      });
    }

    // Ids only: a field note may name a customer or an address (AGENTS.md: no PII in logs).
    logger.info(`${tag} Issue reported on equipment ${equipmentId} (${alertType}, ${severity}) by technician ${technicianId || 'unknown'}`);
    return inserted;
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Check Warranty Expirations ──────────────────────────────────
/**
 * Check for warranties expiring within 30 days. Called weekly.
 */
async function checkWarrantyExpirations() {
  const tag = '[equipment-maintenance] checkWarrantyExpirations';
  try {
    const today = etDateString();
    const futureDate = etDateString(addETDays(new Date(), 30));

    const expiringWarranties = await db('equipment')
      .whereNotNull('warranty_expiration')
      .where('warranty_expiration', '>=', today)
      .where('warranty_expiration', '<=', futureDate)
      .whereNot('status', 'retired');

    let alertCount = 0;
    for (const eq of expiringWarranties) {
      // Deduplicate
      const existing = await db('maintenance_alerts')
        .where('equipment_id', eq.id)
        .where('alert_type', 'warranty_expiring')
        .whereIn('status', ['new', 'acknowledged'])
        .first();

      if (existing) continue;

      await db('maintenance_alerts').insert({
        id: uuidv4(),
        equipment_id: eq.id,
        alert_type: 'warranty_expiring',
        severity: 'medium',
        title: `Warranty Expiring: ${eq.name} ${eq.asset_tag || ''} — ${new Date(eq.warranty_expiration).toLocaleDateString('en-US', { timeZone: 'America/New_York' })}`.trim(),
        description: `Warranty expires on ${new Date(eq.warranty_expiration).toLocaleDateString('en-US', { timeZone: 'America/New_York' })}. ${eq.warranty_details || ''}`.trim(),
        status: 'new',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      alertCount++;
    }

    logger.info(`${tag} ${alertCount} warranty expiration alerts generated`);
    return { alertCount };
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

module.exports = {
  checkMaintenanceDue,
  recordMaintenance,
  logMileage,
  costOfOwnership,
  generateMaintenanceAlert,
  getFleetOverview,
  reportEquipmentIssue,
  checkWarrantyExpirations,
};
