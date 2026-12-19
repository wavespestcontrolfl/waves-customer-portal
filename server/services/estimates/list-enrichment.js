/**
 * Batched list-enrichment loader for GET /api/admin/estimates.
 *
 * Runs the independent read-only enrichers in two bounded Promise.all waves
 * (peak <= 5–6 concurrent queries so the 10-connection pool never saturates)
 * instead of 10 sequential awaits, and loads service_outline_packets via
 * DISTINCT ON (estimate_id, service_line) without transferring the full
 * content_json JSONB blob over the wire.
 */
const {
  lastCalledAtByEstimateId,
  lastCallOutcomeByEstimateId,
  stillDecidingByEstimateId,
} = require('../estimate-call-list');
const {
  PRODUCT_REGISTRY_VERSION,
  contentLibraryVersion,
  protocolVersion,
  TEMPLATE_VERSION,
} = require('../lawn-service-outline');
const { OUTLINE_PROGRAMS, outlineProgram } = require('../service-outline-programs');

function timestampMs(value) {
  if (!value) return -Infinity;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

// DISTINCT ON (estimate_id, service_line) returns rows ordered by
// (estimate_id, service_line). When an estimate has multiple non-program
// service_line values (all falling into the default lawn bucket), sorting by
// created_at DESC preserves the exact newest-first winner from the old query.
function sortOutlinesNewestFirst(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return rows || [];
  return [...rows].sort((a, b) => {
    const dt = timestampMs(b.created_at) - timestampMs(a.created_at);
    if (dt !== 0) return dt;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
}

function outlineProductCardCount(row) {
  const fromSummary = row.summary_json?.productCardCount;
  if (fromSummary) return Number(fromSummary);
  if (row.content_product_card_count) return Number(row.content_product_card_count);
  return Number(row.content_json?.productCards?.length || 0);
}

function outlineStaleReasons(row, currentContentLibraryVersion, currentProtocolVersion) {
  return [
    row.content_library_version !== currentContentLibraryVersion ? 'content library updated' : null,
    row.protocol_version !== currentProtocolVersion ? 'protocol updated' : null,
    row.product_registry_version !== PRODUCT_REGISTRY_VERSION ? 'product facts updated' : null,
    row.template_version !== TEMPLATE_VERSION ? 'template updated' : null,
  ].filter(Boolean);
}

function buildOutlineSummaryRow(row, program, stats) {
  const currentContentLibraryVersion = program ? program.contentLibraryVersion() : contentLibraryVersion();
  const currentProtocolVersion = program ? program.protocolVersion() : protocolVersion();
  const staleReasons = outlineStaleReasons(row, currentContentLibraryVersion, currentProtocolVersion);
  return {
    id: row.id,
    status: row.status,
    validationStatus: row.validation_status,
    turfType: row.turf_type,
    sentAt: row.sent_at,
    firstViewedAt: row.first_viewed_at,
    lastViewedAt: row.last_viewed_at,
    viewCount: row.view_count || 0,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    ctaClickCount: Number(stats.cta_click_count || 0),
    lastCtaClickedAt: stats.last_cta_clicked_at || null,
    productCardCount: outlineProductCardCount(row),
    contentLibraryVersion: row.content_library_version,
    protocolVersion: row.protocol_version,
    productRegistryVersion: row.product_registry_version,
    templateVersion: row.template_version,
    currentContentLibraryVersion,
    currentProtocolVersion,
    currentProductRegistryVersion: PRODUCT_REGISTRY_VERSION,
    currentTemplateVersion: TEMPLATE_VERSION,
    stale: staleReasons.length > 0,
    staleReasons,
  };
}

// The newest outline per estimate and program: each program's packets
// (service-outline-programs.js: Tree & Shrub, Pest Control, Mosquito) apart;
// every other packet is lawn. Never selects the full content_json blob.
async function loadEstimateOutlineSummaries(db, ids, logger) {
  const outlineByEstimateId = new Map();
  const programOutlines = new Map(Object.keys(OUTLINE_PROGRAMS).map((line) => [line, new Map()]));
  const livePrograms = Object.entries(OUTLINE_PROGRAMS).filter(([, program]) => program.live());
  if (!ids.length) return { outlineByEstimateId, programOutlines, livePrograms };

  try {
    const rawRows = await db('service_outline_packets')
      .whereIn('estimate_id', ids)
      .distinctOn(['estimate_id', 'service_line'])
      .orderBy([
        { column: 'estimate_id', order: 'asc' },
        { column: 'service_line', order: 'asc' },
        { column: 'created_at', order: 'desc' },
        { column: 'id', order: 'desc' },
      ])
      .select(
        'id',
        'estimate_id',
        'service_line',
        'status',
        'validation_status',
        'turf_type',
        'sent_at',
        'first_viewed_at',
        'last_viewed_at',
        'view_count',
        'revoked_at',
        'expires_at',
        'created_at',
        'summary_json',
        db.raw("CASE WHEN jsonb_typeof(content_json->'productCards') = 'array' THEN jsonb_array_length(content_json->'productCards') ELSE 0 END AS content_product_card_count"),
        'content_library_version',
        'protocol_version',
        'product_registry_version',
        'template_version',
      );
    const outlineRows = sortOutlinesNewestFirst(rawRows);
    const selectedRows = [];
    const seenByBucket = new Map();
    for (const row of outlineRows) {
      if (!row.estimate_id) continue;
      const program = outlineProgram(row.service_line);
      const bucketKey = program ? row.service_line : '__lawn__';
      let seen = seenByBucket.get(bucketKey);
      if (!seen) { seen = new Set(); seenByBucket.set(bucketKey, seen); }
      if (seen.has(row.estimate_id)) continue;
      seen.add(row.estimate_id);
      selectedRows.push({ row, program });
    }

    const outlineIds = selectedRows.map(({ row }) => row.id).filter(Boolean);
    let outlineEventStats = new Map();
    if (outlineIds.length) {
      const eventRows = await db('service_outline_events')
        .whereIn('packet_id', outlineIds)
        .whereIn('event_type', ['cta_clicked'])
        .groupBy('packet_id')
        .select('packet_id')
        .count({ cta_click_count: '*' })
        .max({ last_cta_clicked_at: 'created_at' });
      outlineEventStats = new Map(eventRows.map((row) => [row.packet_id, row]));
    }
    for (const { row, program } of selectedRows) {
      const byEstimate = program ? programOutlines.get(row.service_line) : outlineByEstimateId;
      byEstimate.set(row.estimate_id, buildOutlineSummaryRow(row, program, outlineEventStats.get(row.id) || {}));
    }
  } catch (err) {
    logger.warn(`[admin-estimates] service outline summary unavailable: ${err.message}`);
  }
  return { outlineByEstimateId, programOutlines, livePrograms };
}

// Cross-reference confirmed appointments so the UI can flag estimates whose
// customer is already on the schedule (reuses already-parsed estimate_data).
async function loadConfirmedAppointmentsForEstimates(db, estimates, ids, parsedDataById) {
  const customerIdsForAppt = [...new Set(estimates.map((e) => e.customer_id).filter(Boolean))];
  const linkedSvcIds = new Set();
  for (const e of estimates) {
    const data = parsedDataById.get(e.id);
    if (data?.scheduled_service_id) linkedSvcIds.add(data.scheduled_service_id);
  }
  const apptByLinkedId = new Map();
  const apptBySourceEstimateId = new Map();
  const nextApptByCustomer = new Map();
  if (!customerIdsForAppt.length && !linkedSvcIds.size && !ids.length) {
    return { apptByLinkedId, apptBySourceEstimateId, nextApptByCustomer };
  }
  // Compare scheduled_date (YYYY-MM-DD in ET) against today in ET so a
  // late-night UTC server doesn't show today's appointment as past.
  const todayET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const apptRows = await db('scheduled_services')
    .where('status', 'confirmed')
    .where('scheduled_date', '>=', todayET)
    .where(function () {
      if (customerIdsForAppt.length) this.whereIn('customer_id', customerIdsForAppt);
      if (linkedSvcIds.size) this.orWhereIn('id', [...linkedSvcIds]);
      if (ids.length) this.orWhereIn('source_estimate_id', ids);
    })
    .orderBy('scheduled_date', 'asc')
    .orderBy('window_start', 'asc')
    .select('id', 'customer_id', 'source_estimate_id', 'scheduled_date', 'window_start', 'window_display', 'service_type');
  for (const row of apptRows) {
    apptByLinkedId.set(row.id, row);
    if (row.source_estimate_id && !apptBySourceEstimateId.has(row.source_estimate_id)) {
      apptBySourceEstimateId.set(row.source_estimate_id, row);
    }
    if (row.customer_id && !nextApptByCustomer.has(row.customer_id)) {
      nextApptByCustomer.set(row.customer_id, row);
    }
  }
  return { apptByLinkedId, apptBySourceEstimateId, nextApptByCustomer };
}

async function loadSafeLastCalledAt(db, estimates, logger) {
  try {
    return await lastCalledAtByEstimateId(db, estimates);
  } catch (err) {
    // Never err.message: a Knex error carries the SQL with its bindings, i.e.
    // every customer phone in the batch's whereIn (AGENTS.md, PII in logs).
    logger.warn(`[estimates] call-list lastCalledAt read failed (${err?.code || 'no code'})`);
    return new Map();
  }
}

async function loadSafeLastCallOutcome(db, ids, logger) {
  try {
    return await lastCallOutcomeByEstimateId(db, ids);
  } catch (err) {
    logger.warn(`[estimates] call-list call outcome read failed (${err?.code || 'no code'})`);
    return null;
  }
}

async function loadSafeStillDeciding(db, ids, logger) {
  try {
    return await stillDecidingByEstimateId(db, ids);
  } catch (err) {
    logger.warn(`[estimates] call-list still-deciding read failed (${err?.code || 'no code'})`);
    return new Map();
  }
}

module.exports = {
  loadEstimateOutlineSummaries,
  loadConfirmedAppointmentsForEstimates,
  loadSafeLastCalledAt,
  loadSafeLastCallOutcome,
  loadSafeStillDeciding,
};
