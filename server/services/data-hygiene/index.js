/**
 * Data Hygiene Agent — orchestrator.
 *
 * Current responsibilities:
 *
 *   1. Reap stale 'running' rows older than 2 hours so a missed close never
 *      permanently blocks future scans.
 *   2. Open a data_hygiene_runs row with status='running'.
 *   3. Honor the database-backed run lock (P8) — if a concurrent run is
 *      already 'running', the partial unique index `one_running_data_hygiene_scan`
 *      raises a unique-violation; catch it, write a status='lock_busy' row,
 *      and surface a structured result the caller (route or cron) can
 *      translate into a 409.
 *   4. Mark the run 'ok' (or 'failed' on uncaught/row-level errors) in a
 *      finally block.
 *
 * Phase 1 executes deterministic normalizers only. Phase 1.5 plugs in the
 * call_log.ai_extraction bootstrap; Phase 3 plugs in cross-record backfill +
 * conversation/call linking; Phase 3.5 plugs in dedupe; Phase 4 plugs in the
 * LLM extractors.
 *
 * Public API:
 *
 *   runScan({ mode, phases, triggeredBy }) → { run_id, status, lock_busy }
 *
 *     mode         'cron' | 'manual' | 'bootstrap' | 'dry_run'
 *     phases       e.g. ['normalization']; Phase 1 supports deterministic
 *                  normalization and records unsupported phase names as skipped
 *     triggeredBy  technicians.id when mode === 'manual'; otherwise null
 *
 *     Returns the run row id, the final status, and a lock_busy flag the
 *     caller (admin route) maps to HTTP 409.
 *
 * The scanner_version is currently a literal 'v1'. When the scanner gains
 * real rules in Phase 1 this should switch to reading the deployed git sha so
 * a row in data_hygiene_runs is traceable to a specific deploy.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { reapStuckRuns } = require('./reaper');
const {
  normalizationCandidatesForCustomer,
  normalizationCandidatesForCustomerAccount,
  normalizationCandidatesForReminderContact,
  normalizationCandidatesForScheduledService,
} = require('./normalizers');
const {
  upsertProposal,
  stalePendingNormalizationForResource,
} = require('./proposal-store');
const {
  runMessageExtractionPhase,
} = require('./message-extractor');

const SCANNER_VERSION = 'phase1-normalization-v1';
const BATCH_SIZE = 500;

const VALID_MODES = ['cron', 'manual', 'bootstrap', 'dry_run'];
const PHASE_RUNNERS = {
  normalization: async ({ runId, dryRun, counts }) => mergeCounts(counts, await runNormalizationPhase({ runId, dryRun })),
  extraction: async ({ runId, dryRun, counts }) => mergeExtractionCounts(counts, await runMessageExtractionPhase({ runId, dryRun })),
  integrity_phase3: async ({ runId, dryRun, counts }) => {
    const phaseCounts = await require('./integrity-phase3').runIntegrityPhase3Scan({ runId, dryRun });
    counts.scanned.scheduled_services += phaseCounts.scanned || 0;
    if (dryRun) {
      counts.would_create += phaseCounts.would_create || 0;
    } else {
      counts.created += phaseCounts.created || 0;
      counts.duplicates += phaseCounts.duplicates || 0;
    }
    counts.errors += phaseCounts.errors || 0;
  },
};
const SUPPORTED_PHASES = new Set(Object.keys(PHASE_RUNNERS));

async function runScan({ mode, phases = [], triggeredBy = null } = {}) {
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`runScan: invalid mode '${mode}' — must be one of ${VALID_MODES.join(', ')}`);
  }

  const requestedPhases = Array.isArray(phases) && phases.length ? phases : ['normalization'];

  await reapStuckRuns();

  let runId = null;
  try {
    const [row] = await db('data_hygiene_runs')
      .insert({
        mode,
        triggered_by: triggeredBy,
        phases: JSON.stringify(requestedPhases),
        status: 'running',
        counts: '{}',
        scanner_version: SCANNER_VERSION,
      })
      .returning(['id']);
    runId = row.id;
  } catch (err) {
    // P8: partial unique index on (1) WHERE status='running' makes a second
    // concurrent INSERT fail with a unique-violation. Translate to a
    // bookkeeping row so ops can see the contention in the Runs tab.
    if (err && err.code === '23505') {
      try {
        const [lockRow] = await db('data_hygiene_runs')
          .insert({
            mode,
            triggered_by: triggeredBy,
            phases: JSON.stringify(requestedPhases),
            status: 'lock_busy',
            counts: '{}',
            scanner_version: SCANNER_VERSION,
            finished_at: db.fn.now(),
          })
          .returning(['id']);
        logger.info(`[data-hygiene] scan ${mode} skipped — another run is in progress (lock_busy row ${lockRow.id})`);
        return { run_id: lockRow.id, status: 'lock_busy', lock_busy: true };
      } catch (lockWriteErr) {
        logger.error(`[data-hygiene] failed to record lock_busy row: ${lockWriteErr.message}`);
        return { run_id: null, status: 'lock_busy', lock_busy: true };
      }
    }
    throw err;
  }

  let finalStatus = 'ok';
  let errorMessage = null;
  const counts = createCounts(requestedPhases);
  try {
    logger.info(`[data-hygiene] scan ${mode} (run_id=${runId}) starting phases: ${requestedPhases.join(', ')}`);

    for (const phase of requestedPhases) {
      const runPhase = SUPPORTED_PHASES.has(phase) ? PHASE_RUNNERS[phase] : null;
      if (!runPhase) {
        counts.skipped_phases.push(phase);
        logger.info(`[data-hygiene] scan ${mode} (run_id=${runId}) skipped unsupported Phase 1 phase: ${phase}`);
        continue;
      }
      await runPhase({ runId, dryRun: mode === 'dry_run', counts });
    }

    const outcome = buildScanOutcome(counts);
    finalStatus = outcome.status;
    errorMessage = outcome.errorMessage;
    const summary = `[data-hygiene] scan ${mode} (run_id=${runId}) ${outcome.verb}: ` +
      `${counts.created} created, ${counts.would_create} dry-run candidates, ` +
      `${counts.duplicates} duplicates, ${counts.staled} staled, ${counts.errors} errors`;
    if (finalStatus === 'failed') {
      logger.error(summary);
    } else {
      logger.info(summary);
    }
  } catch (err) {
    finalStatus = 'failed';
    errorMessage = err.message || String(err);
    logger.error(`[data-hygiene] scan ${mode} (run_id=${runId}) failed: ${errorMessage}`);
  } finally {
    try {
      await db('data_hygiene_runs')
        .where({ id: runId })
        .update({
          status: finalStatus,
          finished_at: db.fn.now(),
          error_message: errorMessage,
          counts: JSON.stringify(counts),
        });
    } catch (updateErr) {
      // If we cannot close the run row, log it loudly. The next runScan()
      // call reaps stale rows older than two hours before acquiring the
      // database-backed run lock.
      logger.error(`[data-hygiene] failed to close run ${runId}: ${updateErr.message}`);
    }
  }

  return { run_id: runId, status: finalStatus, lock_busy: false };
}

async function runNormalizationPhase({ runId, dryRun = false }) {
  const counts = createCounts(['normalization']);
  await scanCustomers({ runId, counts, dryRun });
  await scanCustomerAccounts({ runId, counts, dryRun });
  await scanReminderContacts({ runId, counts, dryRun });
  await scanScheduledServices({ runId, counts, dryRun });
  return counts;
}

async function scanCustomers({ runId, counts, dryRun }) {
  let lastId = null;
  while (true) {
    const query = db('customers')
      .select('id', 'first_name', 'last_name', 'email', 'phone', 'state', 'zip')
      .orderBy('id', 'asc')
      .limit(BATCH_SIZE);
    if (lastId) query.where('id', '>', lastId);

    const rows = await query;
    if (!rows.length) break;

    for (const row of rows) {
      counts.scanned.customers += 1;
      await handleRow({
        runId,
        counts,
        dryRun,
        row,
        candidates: normalizationCandidatesForCustomer(row),
        resource_type: 'customer',
        resource_id: row.id,
        currentValues: {
          first_name: row.first_name,
          last_name: row.last_name,
          email: row.email,
          phone: row.phone,
          state: row.state,
          zip: row.zip,
        },
      });
    }

    lastId = rows[rows.length - 1].id;
    if (rows.length < BATCH_SIZE) break;
  }
}

async function scanCustomerAccounts({ runId, counts, dryRun }) {
  let lastId = null;
  while (true) {
    const query = db('customer_accounts')
      .select('id', 'first_name', 'last_name', 'email', 'phone')
      .orderBy('id', 'asc')
      .limit(BATCH_SIZE);
    if (lastId) query.where('id', '>', lastId);

    const rows = await query;
    if (!rows.length) break;

    for (const row of rows) {
      counts.scanned.customer_accounts += 1;
      await handleRow({
        runId,
        counts,
        dryRun,
        row,
        candidates: normalizationCandidatesForCustomerAccount(row),
        resource_type: 'customer_account',
        resource_id: row.id,
        currentValues: {
          first_name: row.first_name,
          last_name: row.last_name,
          email: row.email,
          phone: row.phone,
        },
      });
    }

    lastId = rows[rows.length - 1].id;
    if (rows.length < BATCH_SIZE) break;
  }
}

async function scanReminderContacts({ runId, counts, dryRun }) {
  let lastId = null;
  while (true) {
    const query = db('customer_reminder_contacts')
      .select('id', 'customer_id', 'phone_e164', 'phone_key')
      .whereNull('stopped_at')
      .whereNull('texts_stopped_at')
      .orderBy('id', 'asc')
      .limit(BATCH_SIZE);
    if (lastId) query.where('id', '>', lastId);

    const rows = await query;
    if (!rows.length) break;

    for (const row of rows) {
      counts.scanned.customer_reminder_contacts += 1;
      await handleRow({
        runId,
        counts,
        dryRun,
        row,
        candidates: normalizationCandidatesForReminderContact(row),
        resource_type: 'customer_reminder_contact',
        resource_id: row.id,
        currentValues: { phone_e164: row.phone_e164 },
      });
    }

    lastId = rows[rows.length - 1].id;
    if (rows.length < BATCH_SIZE) break;
  }
}

const TERMINAL_VISIT_STATUSES = ['cancelled', 'skipped', 'no_show', 'rescheduled', 'completed'];

async function loadVisitScanContext(rows) {
  const custIds = [...new Set(rows.map((r) => r.customer_id).filter(Boolean))];
  const visitIds = rows.map((r) => r.id);
  const propsByCust = new Map();
  const holdCustIds = new Set();
  const invoicedVisitIds = new Set();
  const addonVisitIds = new Set();

  if (custIds.length) {
    const props = await db('customer_properties')
      .select('id', 'customer_id', 'address_line1', 'address_line2', 'city', 'zip')
      .whereIn('customer_id', custIds)
      .where({ active: true });
    for (const p of props) {
      if (!propsByCust.has(p.customer_id)) propsByCust.set(p.customer_id, []);
      propsByCust.get(p.customer_id).push(p);
    }

    const holds = await db('triage_items as ti')
      .leftJoin('call_log as cl', 'cl.id', 'ti.call_log_id')
      .select(db.raw('coalesce(ti.related_customer_id, cl.customer_id) as cust_id'))
      .where('ti.reason_code', 'second_service_address')
      .whereIn('ti.status', ['open', 'in_progress'])
      .whereRaw('coalesce(ti.related_customer_id, cl.customer_id) = ANY(?::uuid[])', [custIds]);
    for (const h of holds) {
      if (h.cust_id) holdCustIds.add(h.cust_id);
    }
  }

  if (visitIds.length) {
    const invs = await db('invoices as inv')
      .leftJoin('service_records as sr', 'sr.id', 'inv.service_record_id')
      .select(db.raw('coalesce(inv.scheduled_service_id, sr.scheduled_service_id) as visit_id'))
      .whereNot('inv.status', 'void')
      .whereNull('inv.archived_at')
      .whereRaw('coalesce(inv.scheduled_service_id, sr.scheduled_service_id) = ANY(?::uuid[])', [visitIds]);
    for (const inv of invs) {
      if (inv.visit_id) invoicedVisitIds.add(inv.visit_id);
    }

    const addons = await db('scheduled_service_addons')
      .distinct('scheduled_service_id')
      .whereIn('scheduled_service_id', visitIds)
      .whereRaw('(coalesce(estimated_price, 0) > 0 OR coalesce(base_price, 0) > 0)');
    for (const a of addons) {
      if (a.scheduled_service_id) addonVisitIds.add(a.scheduled_service_id);
    }
  }

  return { propsByCust, holdCustIds, invoicedVisitIds, addonVisitIds };
}

async function scanScheduledServices({ runId, counts, dryRun }) {
  let lastId = null;
  while (true) {
    const query = db('scheduled_services as ss')
      .leftJoin('services as svc', 'svc.id', 'ss.service_id')
      .leftJoin('customers as c', 'c.id', 'ss.customer_id')
      .leftJoin('estimates as est', 'est.id', 'ss.source_estimate_id')
      .select(
        'ss.id',
        'ss.customer_id',
        'ss.property_id',
        'ss.source_estimate_id',
        'est.address as quote_address',
        'ss.service_address_line1',
        'ss.service_address_line2',
        'ss.service_address_city',
        'ss.service_address_state',
        'ss.service_address_zip',
        'c.address_line1 as customer_address_line1',
        'c.address_line2 as customer_address_line2',
        'c.city as customer_city',
        'c.zip as customer_zip',
        'ss.followup_included',
        'ss.estimated_price',
        'ss.prepaid_amount',
        'ss.annual_prepay_term_id',
        db.raw('coalesce(svc.service_key, ss.service_key_snapshot) as service_key')
      )
      .whereRaw(`ss.scheduled_date >= (now() at time zone 'America/New_York')::date`)
      .where((q) => q.whereNull('ss.status').orWhereNotIn('ss.status', TERMINAL_VISIT_STATUSES))
      .where((q) => q
        .whereNull('ss.property_id')
        .orWhere((f) => f.where('ss.followup_included', true).where('ss.estimated_price', '>', 0)))
      .orderBy('ss.id', 'asc')
      .limit(BATCH_SIZE);
    if (lastId) query.where('ss.id', '>', lastId);

    const rows = await query;
    if (!rows.length) break;

    const { propsByCust, holdCustIds, invoicedVisitIds, addonVisitIds } = await loadVisitScanContext(rows);
    for (const row of rows) {
      counts.scanned.scheduled_services += 1;
      await handleRow({
        runId,
        counts,
        dryRun,
        row,
        candidates: normalizationCandidatesForScheduledService({
          visit: row,
          properties: propsByCust.get(row.customer_id) || [],
          hasSecondAddressHold: holdCustIds.has(row.customer_id),
          hasActiveInvoice: invoicedVisitIds.has(row.id),
          hasAddons: addonVisitIds.has(row.id),
          serviceKey: row.service_key,
        }),
        resource_type: 'scheduled_service',
        resource_id: row.id,
        currentValues: {
          property_id: row.property_id,
          estimated_price: row.estimated_price,
        },
      });
    }

    lastId = rows[rows.length - 1].id;
    if (rows.length < BATCH_SIZE) break;
  }
}

async function handleRow({
  runId,
  counts,
  dryRun,
  candidates,
  resource_type,
  resource_id,
  currentValues,
}) {
  try {
    if (dryRun) {
      for (const candidate of candidates) {
        counts.would_create += 1;
        increment(counts.by_source, candidate.source);
        increment(counts.by_rule, candidate.rule_id);
        increment(counts.by_tier, candidate.tier);
      }
      return;
    }

    for (const candidate of candidates) {
      const result = await upsertProposal(candidate, { run_id: runId });
      if (result.inserted) {
        counts.created += 1;
        increment(counts.by_source, candidate.source);
        increment(counts.by_rule, candidate.rule_id);
        increment(counts.by_tier, candidate.tier);
      } else {
        counts.duplicates += 1;
      }
    }

    const staled = await stalePendingNormalizationForResource({
      resource_type,
      resource_id,
      currentValues,
    });
    counts.staled += staled;
  } catch (err) {
    counts.errors += 1;
    logger.error(`[data-hygiene] normalization row failed (${resource_type}:${resource_id}): ${err.message}`);
  }
}

function createCounts(phases = []) {
  return {
    phases,
    created: 0,
    would_create: 0,
    duplicates: 0,
    staled: 0,
    auto_applied: 0,
    errors: 0,
    skipped_phases: [],
    scanned: {
      customers: 0,
      customer_accounts: 0,
      customer_reminder_contacts: 0,
      scheduled_services: 0,
      messages: 0,
    },
    by_source: {},
    by_rule: {},
    by_tier: {},
  };
}

function mergeCounts(target, source) {
  target.created += source.created || 0;
  target.would_create += source.would_create || 0;
  target.duplicates += source.duplicates || 0;
  target.staled += source.staled || 0;
  target.auto_applied += source.auto_applied || 0;
  target.errors += source.errors || 0;
  target.skipped_phases.push(...(source.skipped_phases || []));
  target.scanned.customers += source.scanned?.customers || 0;
  target.scanned.customer_accounts += source.scanned?.customer_accounts || 0;
  target.scanned.customer_reminder_contacts += source.scanned?.customer_reminder_contacts || 0;
  target.scanned.scheduled_services += source.scanned?.scheduled_services || 0;
  target.scanned.messages += source.scanned?.messages || 0;
  mergeMap(target.by_source, source.by_source);
  mergeMap(target.by_rule, source.by_rule);
  mergeMap(target.by_tier, source.by_tier);
}

function mergeExtractionCounts(target, source = {}) {
  target.created += source.created || 0;
  target.would_create += source.would_create || 0;
  target.duplicates += source.duplicates || 0;
  target.errors += source.errors || 0;
  target.scanned.messages += source.scanned?.messages || 0;
  target.no_fields = (target.no_fields || 0) + (source.no_fields || 0);
  target.skipped_sources = (target.skipped_sources || 0) + (source.skipped_sources || 0);
  mergeMap(target.by_source, { 'message-extraction': (source.created || 0) + (source.would_create || 0) });
  mergeMap(target.by_rule, source.by_rule);
  mergeMap(target.by_field || (target.by_field = {}), source.by_field);
}

function mergeMap(target, source = {}) {
  for (const [key, value] of Object.entries(source)) {
    target[key] = (target[key] || 0) + value;
  }
}

function increment(target, key) {
  target[key] = (target[key] || 0) + 1;
}

function buildScanOutcome(counts) {
  const errors = Number(counts?.errors || 0);
  if (errors > 0) {
    return {
      status: 'failed',
      verb: 'failed with row-level errors',
      errorMessage: `${errors} row-level data hygiene scan error${errors === 1 ? '' : 's'} encountered`,
    };
  }
  return { status: 'ok', verb: 'completed', errorMessage: null };
}

module.exports = {
  runScan,
  reapStuckRuns,
  SCANNER_VERSION,
  runNormalizationPhase,
  buildScanOutcome,
};
