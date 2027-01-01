const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { LATE_CLOSE_ASK_MAX_DAYS } = require('../services/review-visit-day');
const { applyStaleVisitEligibility } = require('../services/stale-visit-sweep');
const {
  syncCommandCenterAlerts,
  applyAlertLifecycle,
  updateAlert,
  listEvents,
} = require('../services/admin-alerts');
const { loadCloseoutStatuses, closeoutIssuesForVisit, CLOSEOUT_ALERT_LABELS } = require('../services/closeout-alerts');

router.use(adminAuthenticate, requireAdmin);

const DEFAULTS = {
  agedEstimateDays: 3,
  expiringEstimateDays: 2,
  staleLeadHours: 2,
  highValueEstimateAmount: 1000,
  highValueInvoiceAmount: 1000,
};
// Stale unsent DRAFT invoices are surfaced by the dashboard-alerts
// `stale_draft_invoices` computed alert (services/dashboard-alerts.js) —
// the feed the dashboard actually reads. Deliberately NOT duplicated here.

const PRE_ARRIVAL_JOB_STATUSES = new Set(['pending', 'confirmed', 'rescheduled', 'en_route']);
const DONE_JOB_STATUSES = new Set(['completed', 'cancelled', 'canceled', 'skipped', 'no_show']);
const COMPLETED_JOB_STATUS = 'completed';
const OPEN_ESTIMATE_STATUSES = ['sent', 'viewed', 'open'];
const OPEN_LEAD_STATUSES = ['new', 'open', 'contacted', 'qualified'];

function selectedDate(req) {
  const raw = String(req.query.date || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : etDateString();
}

function nowMinutesET() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  return hour * 60 + minute;
}

function timeToMinutes(value) {
  if (!value) return null;
  const match = String(value).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function customerName(row) {
  return [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || row.customer_name || 'Unknown customer';
}

function customerHref(id) {
  return id ? `/admin/customers?customerId=${encodeURIComponent(id)}` : null;
}

function jobHref(id) {
  return `/admin/dispatch?job=${encodeURIComponent(id)}`;
}

function estimateHref(id) {
  return `/admin/estimates?estimateId=${encodeURIComponent(id)}`;
}

function leadHref(id) {
  return `/admin/leads?leadId=${encodeURIComponent(id)}`;
}

function invoiceHref(row) {
  return `/admin/invoices?invoice=${encodeURIComponent(row.id)}`;
}

function dispatchDayHref(date) {
  // tab=schedule is load-bearing (Codex P2, fix round): AdminDispatchPage
  // defaults a bare /admin/dispatch to the Board tab, which ignores ?date=.
  // Only the Schedule tab mounts DispatchPageV2, whose initializers read the
  // deep-linked day and open Day view on it.
  return `/admin/dispatch?tab=schedule&date=${encodeURIComponent(date)}`;
}

// The same day with this visit's sheet open (DispatchPageV2 reads ?appointment=).
function dispatchVisitHref(date, visitId) {
  return `${dispatchDayHref(date)}&appointment=${encodeURIComponent(visitId)}`;
}

function employee(row, role = 'technician') {
  const id = row.technician_id || row.assigned_to || row.created_by_technician_id || null;
  const name = row.tech_name || row.assigned_name || row.created_by_name || null;
  return id || name ? { id, name: name || 'Unassigned', role } : null;
}

function issue({
  id,
  type,
  severity = 'medium',
  label,
  summary,
  sourceRecordType,
  sourceRecordId,
  href,
  customer,
  employee,
  occurredAt,
  metadata,
}) {
  return { id, type, severity, label, summary, sourceRecordType, sourceRecordId, href, customer, employee, occurredAt, metadata: metadata || {} };
}

function mapJob(row) {
  const name = customerName(row);
  return {
    id: row.id,
    type: 'today_job',
    severity: 'info',
    label: row.service_type || 'Scheduled service',
    summary: `${row.window_start || 'Any time'}${row.window_end ? `-${row.window_end}` : ''} · ${name}`,
    sourceRecordType: 'job',
    sourceRecordId: row.id,
    href: jobHref(row.id),
    customer: { id: row.customer_id, name, href: customerHref(row.customer_id) },
    employee: employee(row),
    occurredAt: row.scheduled_date,
    metadata: {
      serviceType: row.service_type,
      serviceId: row.service_id || null,
      status: row.status,
      scheduledWindow: [row.window_start, row.window_end].filter(Boolean).join(' - '),
      technicianName: row.tech_name || null,
    },
  };
}

async function getTodaysJobs({ date, technicianId, serviceLine }) {
  const q = db('scheduled_services as s')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('technicians as t', 's.technician_id', 't.id')
    .where('s.scheduled_date', date)
    .select(
      's.id',
      's.customer_id',
      's.technician_id',
      's.service_id',
      's.service_type',
      's.scheduled_date',
      's.window_start',
      's.window_end',
      's.status',
      'c.first_name',
      'c.last_name',
      't.name as tech_name',
    )
    .orderByRaw('COALESCE(s.window_start, \'23:59\'), c.last_name NULLS LAST');
  if (technicianId) q.where('s.technician_id', technicianId);
  if (serviceLine) q.whereILike('s.service_type', `%${serviceLine}%`);
  const rows = await q;
  return rows.map(mapJob);
}

async function getJobsNeedingAttention({ date, technicianId, serviceLine }) {
  const rows = await getTodaysJobs({ date, technicianId, serviceLine });
  const currentMinutes = date === etDateString() ? nowMinutesET() : null;
  const attention = [];
  const completedJobIds = rows
    .filter((r) => r.metadata.status === COMPLETED_JOB_STATUS)
    .map((r) => r.sourceRecordId);

  for (const row of rows) {
    const status = String(row.metadata.status || '').toLowerCase();
    if (!row.employee?.id && !DONE_JOB_STATUSES.has(status)) {
      attention.push(issue({
        ...row,
        id: `${row.sourceRecordId}_unassigned`,
        type: 'unassigned_job',
        severity: 'high',
        label: 'Unassigned job',
        summary: `${row.customer.name} has no assigned technician.`,
      }));
    }

    const windowEnd = timeToMinutes(row.metadata.scheduledWindow?.split(' - ')[1]);
    if (currentMinutes != null && windowEnd != null && currentMinutes > windowEnd && PRE_ARRIVAL_JOB_STATUSES.has(status)) {
      attention.push(issue({
        ...row,
        id: `${row.sourceRecordId}_late`,
        type: 'late_job',
        severity: 'high',
        label: 'Late job',
        summary: `${row.customer.name} is past the scheduled window and still ${status}.`,
      }));
    }

    if (['blocked', 'hold', 'problem'].includes(status)) {
      attention.push(issue({
        ...row,
        id: `${row.sourceRecordId}_blocked`,
        type: 'blocked_job',
        severity: 'high',
        label: 'Blocked job',
        summary: `${row.customer.name} is marked ${status}.`,
      }));
    }
  }

  if (completedJobIds.length) {
    // Closeout truth comes from the canonical service (#3647) through the
    // shared fact→issue mapping (services/closeout-alerts.js) — the same
    // mapping the dashboard's live `closeout_gaps_today` action uses, so the
    // two surfaces can never disagree. Alert types, ids, labels, and
    // severities stay byte-identical so admin_alerts lifecycle rows carry
    // over; an outage or a legitimate not_required never renders as
    // "missing" the way the previous inline `.catch(() => [])` queries did.
    const statusByJobId = await loadCloseoutStatuses(completedJobIds);
    for (const row of rows.filter((r) => completedJobIds.includes(r.sourceRecordId))) {
      const status = statusByJobId.get(row.sourceRecordId);
      const closeoutRequirements = status?.requirements || {};
      for (const found of closeoutIssuesForVisit(status)) {
        attention.push(issue({
          ...row,
          // identity (set on contradiction issues) carries the code — two
          // contradiction codes on one visit must not share an id, or the
          // sync's single INSERT ... ON CONFLICT hits the same dedupe_key
          // twice and Postgres rejects the whole statement (pre-push P1).
          id: `${row.sourceRecordId}_${found.identity || found.type}`,
          type: found.type,
          severity: 'medium',
          label: CLOSEOUT_ALERT_LABELS[found.type],
          summary: found.summary,
          metadata: {
            ...row.metadata,
            closeoutRequirements,
            closeoutFact: found.fact,
            closeoutReason: found.reason,
            ...(found.type === 'missing_required_photos'
              ? { actualPhotoCount: found.actualPhotoCount, requiredPhotoCount: found.requiredPhotoCount }
              : {}),
          },
        }));
      }
    }
  }

  return attention.slice(0, 50);
}

async function getPipelineFollowUp() {
  const now = new Date();
  const agedCutoff = new Date(now.getTime() - DEFAULTS.agedEstimateDays * 86400000);
  const expiringCutoff = new Date(now.getTime() + DEFAULTS.expiringEstimateDays * 86400000);
  const rows = await db('estimates as e')
    .leftJoin('customers as c', 'e.customer_id', 'c.id')
    .leftJoin('technicians as t', 'e.created_by_technician_id', 't.id')
    .whereNull('e.archived_at')
    .where((qb) => {
      qb.whereIn('e.status', OPEN_ESTIMATE_STATUSES)
        .orWhere('e.status', 'draft')
        .orWhere(function () {
          this.whereIn('e.status', OPEN_ESTIMATE_STATUSES).where('e.expires_at', '<=', expiringCutoff);
        });
    })
    .select('e.*', 'c.first_name', 'c.last_name', 't.name as created_by_name')
    .orderBy('e.created_at', 'desc')
    .limit(80);

  const items = [];
  for (const row of rows) {
    const name = customerName(row);
    const base = {
      sourceRecordType: 'estimate',
      sourceRecordId: row.id,
      href: estimateHref(row.id),
      customer: { id: row.customer_id, name, href: customerHref(row.customer_id) },
      employee: employee(row, 'sales'),
      occurredAt: row.sent_at || row.created_at,
      metadata: {
        status: row.status,
        amount: Number(row.monthly_total || row.onetime_total || row.total || 0),
        sentAt: row.sent_at,
        expiresAt: row.expires_at,
      },
    };
    if (row.status === 'draft') {
      items.push(issue({ ...base, id: `${row.id}_draft`, type: 'draft_estimate', severity: 'low', label: 'Draft estimate', summary: `${name} has an estimate that has not been sent.` }));
    } else if (row.sent_at && new Date(row.sent_at) < agedCutoff) {
      items.push(issue({ ...base, id: `${row.id}_aged`, type: 'aged_estimate', severity: 'medium', label: 'Aged estimate', summary: `${name} has an open estimate older than ${DEFAULTS.agedEstimateDays} days.` }));
    } else if (row.expires_at && new Date(row.expires_at) <= expiringCutoff) {
      items.push(issue({ ...base, id: `${row.id}_expiring`, type: 'expiring_estimate', severity: 'medium', label: 'Expiring estimate', summary: `${name} has an estimate expiring soon.` }));
    }
    const amount = Number(row.monthly_total || row.onetime_total || 0);
    if (amount >= DEFAULTS.highValueEstimateAmount && OPEN_ESTIMATE_STATUSES.includes(row.status)) {
      items.push(issue({ ...base, id: `${row.id}_high_value`, type: 'high_value_open_estimate', severity: 'medium', label: 'High-value open estimate', summary: `${name} has an open estimate over $${DEFAULTS.highValueEstimateAmount}.` }));
    }
  }
  return items.slice(0, 30);
}

async function getMissedLeads() {
  const staleCutoff = new Date(Date.now() - DEFAULTS.staleLeadHours * 3600000);
  const rows = await db('leads as l')
    .leftJoin('technicians as t', 'l.assigned_to', 't.id')
    .whereNull('l.deleted_at')
    .whereIn('l.status', OPEN_LEAD_STATUSES)
    .where((qb) => {
      qb.whereNull('l.assigned_to')
        .orWhereNull('l.first_contact_at')
        .orWhere('l.created_at', '<', staleCutoff);
    })
    .select('l.*', 't.name as assigned_name')
    .orderBy('l.created_at', 'desc')
    .limit(40);

  return rows.map((row) => {
    const name = [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || row.phone || 'Unknown lead';
    const type = !row.assigned_to ? 'unassigned_lead' : 'stale_lead';
    return issue({
      id: `${row.id}_${type}`,
      type,
      severity: type === 'unassigned_lead' ? 'medium' : 'low',
      label: type === 'unassigned_lead' ? 'Unassigned lead' : 'Stale lead',
      summary: type === 'unassigned_lead' ? `${name} needs an owner.` : `${name} may need follow-up.`,
      sourceRecordType: 'lead',
      sourceRecordId: row.id,
      href: leadHref(row.id),
      customer: row.customer_id ? { id: row.customer_id, name, href: customerHref(row.customer_id) } : null,
      employee: employee(row, 'sales'),
      occurredAt: row.created_at || row.first_contact_at,
      metadata: { status: row.status, serviceInterest: row.service_interest, channel: row.first_contact_channel },
    });
  });
}

async function getMoneyCollections() {
  const rows = await db('invoices as i')
    .leftJoin('customers as c', 'i.customer_id', 'c.id')
    .whereNull('i.archived_at')
    .whereNotIn('i.status', ['draft', 'paid', 'prepaid', 'void', 'processing'])
    .where((qb) => {
      qb.where('i.status', 'overdue').orWhere('i.due_date', '<', etDateString()).orWhere('i.total', '>=', DEFAULTS.highValueInvoiceAmount);
    })
    .select('i.*', 'c.first_name', 'c.last_name')
    .orderBy('i.due_date', 'asc')
    .limit(40);
  return rows.map((row) => {
    const name = customerName(row);
    const highValue = Number(row.total || 0) >= DEFAULTS.highValueInvoiceAmount;
    return issue({
      id: `${row.id}_${row.status === 'overdue' || row.due_date < etDateString() ? 'overdue' : 'high_value_unpaid'}`,
      type: row.status === 'overdue' || row.due_date < etDateString() ? 'overdue_invoice' : 'high_value_unpaid_invoice',
      severity: row.status === 'overdue' || row.due_date < etDateString() ? 'high' : 'medium',
      label: row.status === 'overdue' || row.due_date < etDateString() ? 'Overdue invoice' : 'High-value unpaid invoice',
      summary: `${name} owes $${Number(row.total || 0).toFixed(2)}${highValue ? ' on a high-value invoice' : ''}.`,
      sourceRecordType: 'invoice',
      sourceRecordId: row.id,
      href: invoiceHref(row),
      customer: { id: row.customer_id, name, href: customerHref(row.customer_id) },
      employee: null,
      occurredAt: row.due_date || row.created_at,
      metadata: { invoiceNumber: row.invoice_number, status: row.status, total: Number(row.total || 0), dueDate: row.due_date },
    });
  });
}

async function getCustomerIssues() {
  const messages = await db('messages as m')
    .leftJoin('conversations as v', 'm.conversation_id', 'v.id')
    .leftJoin('customers as c', 'v.customer_id', 'c.id')
    .where('m.channel', 'sms')
    .where('m.direction', 'inbound')
    .andWhere(function () { this.where({ 'm.is_read': false }).orWhereNull('m.is_read'); })
    .select('m.id', 'm.body', 'm.created_at', 'v.customer_id', 'v.contact_phone', 'c.first_name', 'c.last_name')
    .orderBy('m.created_at', 'desc')
    .limit(30)
    .catch(() => []);

  return messages.map((row) => {
    const name = customerName(row) || row.contact_phone || 'Unknown sender';
    return issue({
      id: `${row.id}_unread_message`,
      type: 'unread_inbound_message',
      severity: 'medium',
      label: 'Unread customer message',
      summary: row.body ? String(row.body).slice(0, 120) : `${name} has an unread inbound message.`,
      sourceRecordType: 'message',
      sourceRecordId: row.id,
      href: row.customer_id ? `/admin/communications?customerId=${encodeURIComponent(row.customer_id)}` : '/admin/communications',
      customer: row.customer_id ? { id: row.customer_id, name, href: customerHref(row.customer_id) } : null,
      employee: null,
      occurredAt: row.created_at,
      metadata: { phone: row.contact_phone },
    });
  });
}

const STALE_VISIT_LIST_LIMIT = 50;

// Plain DATE columns come back from pg as Date objects — normalize to the
// YYYY-MM-DD string the hrefs and days-overdue math need.
function dateOnly(value) {
  return value ? String(value instanceof Date ? value.toISOString() : value).slice(0, 10) : null;
}

function daysPast(dateStr, todayStr) {
  const from = Date.parse(dateStr);
  const to = Date.parse(todayStr);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.round((to - from) / 86400000);
}

// Past-dated visits still sitting in an open status — the backlog the 6PM
// missed-appointment check (yesterday→today, pending/confirmed only) and the
const STALE_VISIT_MAX_LIMIT = 200;
const UNBILLED_LOOKBACK_DAYS = 30;
const AMBIGUOUS_CHARGE_MIN_AGE_MS = 30 * 60 * 1000;
const DEAD_INVOICE_STATUSES = ['void', 'cancelled', 'canceled'];

function recordVisitInvoiceMatch(byVisit, visitId, inv) {
  if (!visitId) return;
  const key = String(visitId);
  if (!byVisit.has(key)) byVisit.set(key, inv);
}

async function loadInvoiceStatusByVisitIds(visitRows) {
  const byVisit = new Map();
  const visitIds = visitRows.map((r) => r.id).filter(Boolean);
  if (!visitIds.length) return { ok: true, byVisit };
  let ok = true;
  try {
    const rows = await db('invoices as i')
      .leftJoin('service_records as sr', 'sr.id', 'i.service_record_id')
      .whereNotIn('i.status', DEAD_INVOICE_STATUSES)
      .where((q) => {
        q.whereIn('i.scheduled_service_id', visitIds)
          .orWhereIn('sr.scheduled_service_id', visitIds);
      })
      .orderBy('i.created_at', 'desc')
      .select('i.id', 'i.scheduled_service_id', 'sr.scheduled_service_id as sr_scheduled_service_id', 'i.status');
    for (const r of rows || []) {
      const inv = { id: r.id, status: r.status };
      recordVisitInvoiceMatch(byVisit, r.scheduled_service_id, inv);
      recordVisitInvoiceMatch(byVisit, r.sr_scheduled_service_id, inv);
    }
  } catch (err) {
    logger.warn(`[command-center] stale-visit invoice badge lookup failed: ${err.message}`);
    return { ok: false, byVisit };
  }
  const fromQuotes = visitRows.filter((r) => r.source_estimate_id && !byVisit.has(String(r.id)));
  const mayHaveOne = fromQuotes.length
    ? await require('../services/estimate-first-application-invoice')
      .visitsWithFirstApplicationCandidate(fromQuotes.map((r) => r.id), db).catch(() => null)
    : null;
  const combinedCandidates = mayHaveOne ? fromQuotes.filter((r) => mayHaveOne.has(String(r.id))) : fromQuotes;
  if (combinedCandidates.length) {
    const { siblingInvoiceCoverageVerdict } = require('../services/billing-lane');
    const verdicts = await Promise.all(combinedCandidates.map((r) => siblingInvoiceCoverageVerdict(r, db)));
    verdicts.forEach((v, idx) => {
      if (v?.status === 'covered' && v.invoice) {
        recordVisitInvoiceMatch(byVisit, combinedCandidates[idx].id, { id: v.invoice.id, status: v.invoice.status });
      } else if (v?.status === 'error') {
        ok = false;
      }
    });
  }
  return { ok, byVisit };
}

async function loadUnbilledCompletedVisits() {
  try {
    const { listUninvoicedLeaks } = require('./admin-billing-recovery');
    const result = await listUninvoicedLeaks(UNBILLED_LOOKBACK_DAYS);
    const combined = [...(result?.leaks || []), ...(result?.needs_review || [])];
    const seen = new Set();
    const items = [];
    for (const row of combined) {
      const id = row.scheduled_service_id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        customerId: row.customer_id,
        customerName: row.customer || 'Unknown customer',
        serviceType: row.service_type || 'Scheduled service',
        scheduledDate: row.scheduled_date || null,
        estimatedPrice: Number(row.price || 0),
        href: row.scheduled_date ? dispatchVisitHref(row.scheduled_date, id) : '/admin/billing-recovery',
      });
    }
    return { items, error: null };
  } catch (err) {
    logger.warn(`[command-center] unbilled completed stops load failed: ${err.message}`);
    return { items: [], error: 'Unbilled completed stops could not be loaded.' };
  }
}

async function loadAmbiguousNullPiCharges(now) {
  try {
    const cutoff = new Date(now.getTime() - AMBIGUOUS_CHARGE_MIN_AGE_MS);
    const rows = await db('stripe_invoice_charge_attempts as a')
      .join('invoices as i', 'a.invoice_id', 'i.id')
      .leftJoin('customers as c', 'i.customer_id', 'c.id')
      .where((q) => {
        q.where('a.status', 'ambiguous')
          .orWhere((sub) => sub.where('a.status', 'claimed').whereNotNull('a.submitted_at'));
      })
      .whereNull('a.resolved_at')
      .whereNull('a.stripe_payment_intent_id')
      .where('a.created_at', '<', cutoff)
      .orderBy('a.created_at', 'asc')
      .select('a.id', 'a.invoice_id', 'a.amount', 'a.error_message', 'a.created_at', 'i.invoice_number', 'i.customer_id', 'c.first_name', 'c.last_name');
    const items = (rows || []).map((row) => {
      const createdMs = row.created_at ? new Date(row.created_at).getTime() : now.getTime();
      return {
        id: row.id,
        invoiceId: row.invoice_id,
        invoiceNumber: row.invoice_number || null,
        customerId: row.customer_id,
        customerName: customerName(row),
        amount: Number(row.amount || 0),
        createdAt: row.created_at,
        minutesStuck: Math.max(0, Math.round((now.getTime() - createdMs) / 60000)),
        guidance: 'Verify in Stripe Dashboard first before re-charging — no automatic retry or blind unlock.',
        href: invoiceHref({ id: row.invoice_id }),
      };
    });
    return { items, error: null };
  } catch (err) {
    logger.warn(`[command-center] ambiguous null-PI charges load failed: ${err.message}`);
    return { items: [], error: 'Stuck card charges could not be loaded.' };
  }
}

async function getEodReconciliationExtras(now = new Date()) {
  const [unbilled, ambiguous] = await Promise.all([
    loadUnbilledCompletedVisits(),
    loadAmbiguousNullPiCharges(now),
  ]);
  return {
    unbilledCompleted: unbilled.items,
    unbilledCompletedTotal: unbilled.items.length,
    unbilledCompletedError: unbilled.error,
    ambiguousCharges: ambiguous.items,
    ambiguousChargesTotal: ambiguous.items.length,
    ambiguousChargesError: ambiguous.error,
  };
}

// Past-dated open visits (pending/confirmed/en_route/on_site) — the backlog the
// today-scoped late detectors never see. Shares applyStaleVisitEligibility with
// the nightly stale-visit sweep (services/stale-visit-sweep.js) so the bell
// count and dashboard card always match.
async function getStaleVisits(now = new Date(), { limit = STALE_VISIT_LIST_LIMIT, offset = 0, sort = 'newest' } = {}) {
  const today = etDateString(now);
  const reviewWindowStart = etDateString(addETDays(now, -LATE_CLOSE_ASK_MAX_DAYS));
  const safeLimit = Math.min(Math.max(1, Number(limit) || STALE_VISIT_LIST_LIMIT), STALE_VISIT_MAX_LIMIT);
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeSort = sort === 'oldest' ? 'oldest' : 'newest';

  const base = () => applyStaleVisitEligibility(db('scheduled_services as s'), today, 's');
  const [counts] = await base().select(
    db.raw('COUNT(*) AS count'),
    db.raw('COUNT(*) FILTER (WHERE s.scheduled_date >= ?) AS recent_count', [reviewWindowStart]),
  );
  const listQuery = base()
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('technicians as t', 's.technician_id', 't.id')
    .select('s.id', 's.customer_id', 's.technician_id', 's.service_type', 's.scheduled_date', 's.status', 's.arrived_at', 's.window_start', 's.window_end', 's.estimated_duration_minutes', 's.source_estimate_id', 'c.first_name', 'c.last_name', 't.name as tech_name');
  if (safeSort === 'oldest') {
    listQuery.orderBy('s.scheduled_date', 'asc').orderBy('s.id', 'asc');
  } else {
    listQuery.orderBy('s.scheduled_date', 'desc').orderBy('s.id', 'desc');
  }
  listQuery.limit(safeLimit);
  if (safeOffset > 0) listQuery.offset(safeOffset);
  const rows = await listQuery;
  const invoiceLookup = await loadInvoiceStatusByVisitIds(rows);

  const visits = rows.map((row) => {
    const name = customerName(row);
    const scheduledDate = dateOnly(row.scheduled_date);
    const daysOverdue = daysPast(scheduledDate, today);
    const withinReviewWindow = daysOverdue != null && daysOverdue >= 1 && daysOverdue <= LATE_CLOSE_ASK_MAX_DAYS;
    const inv = invoiceLookup.byVisit.get(String(row.id)) || null;
    const invoiceStatus = invoiceLookup.ok ? (inv?.status || 'none') : null;
    return issue({
      id: `${row.id}_stale_visit`,
      type: 'stale_visit',
      severity: 'medium',
      label: 'Stale visit',
      summary: `${name} · ${row.service_type || 'Scheduled service'} still ${row.status} ${daysOverdue} day${daysOverdue === 1 ? '' : 's'} past its date.`,
      sourceRecordType: 'job',
      sourceRecordId: row.id,
      href: dispatchVisitHref(scheduledDate, row.id),
      customer: { id: row.customer_id, name, href: customerHref(row.customer_id) },
      employee: employee(row),
      occurredAt: scheduledDate,
      metadata: {
        serviceType: row.service_type,
        status: row.status,
        arrived: Boolean(row.arrived_at) || row.status === 'on_site',
        windowStart: row.window_start,
        windowEnd: row.window_end,
        estimatedDuration: row.estimated_duration_minutes,
        scheduledDate,
        daysOverdue,
        withinReviewWindow,
        invoiceId: inv?.id || null,
        invoiceStatus,
      },
    });
  });
  const total = Number(counts?.count || 0);
  return {
    visits,
    total,
    recentCount: Number(counts?.recent_count || 0),
    reviewWindowDays: LATE_CLOSE_ASK_MAX_DAYS,
    limit: safeLimit,
    offset: safeOffset,
    sort: safeSort,
    hasMore: safeOffset + visits.length < total,
    invoiceStatusUnavailable: !invoiceLookup.ok,
  };
}

function rollupTeamAttention(sections) {
  const counts = new Map();
  const sourceSections = ['jobsNeedingAttention', 'pipelineFollowUp', 'missedLeads'];
  for (const section of sourceSections) {
    for (const row of sections[section] || []) {
      if (!row.employee?.id && !row.employee?.name) continue;
      const key = row.employee.id || row.employee.name;
      const existing = counts.get(key) || {
        id: `team_${key}`,
        type: 'team_attention',
        severity: 'medium',
        label: 'Needs follow-up',
        employee: row.employee,
        count: 0,
        issueTypes: new Set(),
      };
      existing.count += 1;
      existing.issueTypes.add(row.label);
      counts.set(key, existing);
    }
  }
  return [...counts.values()].map((row) => ({
    id: row.id,
    type: row.type,
    severity: row.count >= 3 ? 'high' : 'medium',
    label: row.label,
    summary: `${row.employee.name || 'Team member'} has ${row.count} operational item${row.count === 1 ? '' : 's'} needing follow-up.`,
    sourceRecordType: 'employee',
    sourceRecordId: row.employee.id,
    href: '/admin/dashboard',
    customer: null,
    employee: row.employee,
    occurredAt: null,
    metadata: { count: row.count, issueTypes: [...row.issueTypes] },
  })).slice(0, 20);
}

router.get('/', async (req, res, next) => {
  try {
    const date = selectedDate(req);
    const filters = {
      branchId: req.query.branchId || null,
      technicianId: req.query.technicianId || null,
      serviceLine: req.query.serviceLine || null,
    };
    const base = { date, technicianId: filters.technicianId, serviceLine: filters.serviceLine };
    const [
      todaysJobs,
      jobsNeedingAttention,
      pipelineFollowUp,
      missedLeads,
      moneyCollections,
      customerIssues,
    ] = await Promise.all([
      getTodaysJobs(base),
      getJobsNeedingAttention(base),
      getPipelineFollowUp(base),
      getMissedLeads(base),
      getMoneyCollections(base),
      getCustomerIssues(base),
    ]);
    const rawSections = {
      todaysJobs,
      jobsNeedingAttention,
      pipelineFollowUp,
      missedLeads,
      moneyCollections,
      customerIssues,
      teamAttention: [],
    };
    const alertsByKey = await syncCommandCenterAlerts(rawSections);
    const sections = applyAlertLifecycle(rawSections, alertsByKey);
    sections.teamAttention = rollupTeamAttention(sections);
    res.json({
      date,
      filters,
      summary: {
        todaysJobs: todaysJobs.length,
        jobsNeedingAttention: jobsNeedingAttention.length,
        agedEstimates: pipelineFollowUp.length,
        missedLeads: missedLeads.length,
        overdueInvoices: moneyCollections.length,
        openCustomerIssues: customerIssues.length,
        teamAttentionItems: sections.teamAttention.length,
      },
      sections,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/command-center/stale-visits — past-dated open visits, the
// overdue list on Schedule follow-ups. Read-only and deliberately outside the main
// GET / aggregate: these rows are a persistent backlog, not a per-day feed,
// and syncing hundreds of them into admin_alerts lifecycle rows would bury
// the actionable day-of alerts.
router.get('/stale-visits', async (req, res, next) => {
  try {
    const now = new Date();
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const stale = await getStaleVisits(now, {
      limit: req.query.limit,
      offset,
      sort: req.query.sort,
    });
    const extras = offset === 0 ? await getEodReconciliationExtras(now) : {};
    res.json({ ...stale, ...extras, generatedAt: now.toISOString() });
  } catch (err) {
    next(err);
  }
});

router.patch('/alerts/:id', async (req, res, next) => {
  try {
    const action = String(req.body?.action || '').trim();
    const alert = await updateAlert({
      id: req.params.id,
      action,
      actorUserId: req.technicianId,
      ownerUserId: req.body?.ownerUserId,
      snoozedUntil: req.body?.snoozedUntil,
      note: req.body?.note,
    });
    res.json({ alert });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

router.get('/alerts/:id/events', async (req, res, next) => {
  try {
    const events = await listEvents(req.params.id);
    res.json({ events });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.__private = { getJobsNeedingAttention, getStaleVisits, getEodReconciliationExtras };
