/**
 * Read-only, $0/mo winback candidates for the Fill Open Hours admin board
 * (owner 2026-12-01, Build 5).
 *
 * Surfaces two high-intent pools alongside open fits without adding paid calls,
 * route changes, or automatic customer messages:
 *  1. Viewed-expired quotes (viewed within lookback, expired <= 90d, not yet booked)
 *  2. Lapsed / one-time customers (last completed visit 60-365d ago, no active plan
 *     or upcoming visit or open estimate)
 *
 * Drive times use stored customer coords + day stops (or tech home fallback)
 * via RouteOptimizer.haversine + fallbackLegMetrics — zero paid Google calls.
 */
const RouteOptimizer = require('../route-optimizer');
const { isInternalTestContact } = require('../internal-test-customers');
const { CUSTOMER_STAGES } = require('../customer-stages');
const { NON_MEMBERSHIP_TIER_KEYS, hasMembership } = require('../membership-state');
const { dayStopsQuery, guardedCoordSelects } = require('../scheduling/day-stops');
const { QUALITY_EXCLUDED_STATUSES } = require('../scheduling/day-quality');
const { loadTechStartPoints, homeFromMap } = require('../scheduling/tech-start-point');
const { _internals: { dayLabel, clock } } = require('./open-blocks-alert');

const EXPIRED_LOOKBACK_DAYS = 90;
const LAPSED_MIN_DAYS = 60;
const LAPSED_MAX_DAYS = 365;
const MAX_DRIVE_MIN = 20;
const MAX_PER_KIND_PER_BLOCK = 3;
const MAX_POOL = 80;

const FIRST_NAME = (name) => String(name || '').trim().split(/\s+/)[0] || '';

function toCoords(row) {
  const lat = Number(row?.lat ?? row?.latitude);
  const lng = Number(row?.lng ?? row?.longitude);
  if (row?.lat == null && row?.latitude == null) return null;
  if (row?.lng == null && row?.longitude == null) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) return null;
  return { lat, lng };
}

function estimatePriceLabel(row) {
  const monthly = Number(row?.monthly_total || 0);
  const annual = Number(row?.annual_total || 0);
  const onetime = Number(row?.onetime_total || 0);
  const parts = [];
  if (monthly > 0) parts.push(`$${Math.round(monthly)}/mo`);
  else if (annual > 0) parts.push(`$${Math.round(annual)}/yr`);
  if (onetime > 0) parts.push(`$${Math.round(onetime)} one-time`);
  return parts.length ? parts.join(' + ') : null;
}

function fullName(row) {
  const custName = [row?.first_name, row?.last_name].map((p) => String(p || '').trim()).filter(Boolean).join(' ');
  return custName || String(row?.customer_name || '').trim() || 'No name on file';
}

function buildWinbackDraftText(kind, item, block) {
  const first = FIRST_NAME(item.name);
  const hi = first ? `Hi ${first}, ` : 'Hi, ';
  const day = dayLabel(block.day);
  const time = clock(block.start);
  if (kind === 'expired_quote') {
    return `${hi}this is Waves. We have an opening near you on ${day} around ${time} if you want to revisit your ${item.label || 'quote'}. Want us to check times?`;
  }
  return `${hi}this is Waves. Our truck is near your home on ${day} around ${time} if you would like a pest or lawn check. Want that spot?`;
}

function isLiveOpenEstimate(row, now) {
  if (!row || row.archived_at) return false;
  if (!['sent', 'viewed', 'accepted'].includes(row.status)) return false;
  return !row.expires_at || new Date(row.expires_at) > now;
}

async function loadViewedExpiredQuotes(conn, now) {
  const since = new Date(now.getTime() - EXPIRED_LOOKBACK_DAYS * 86400000);
  const rows = await conn('estimates as e')
    .join('customers as c', 'c.id', 'e.customer_id')
    .whereNull('e.archived_at')
    .whereNull('c.deleted_at')
    .whereNotNull('e.viewed_at')
    .whereNotNull('e.expires_at')
    .where('e.expires_at', '<=', now)
    .where('e.expires_at', '>=', since)
    .whereRaw("COALESCE(e.disposition, '') <> 'expired_unsent'")
    .whereIn('e.status', ['sent', 'viewed', 'expired'])
    .whereNotNull('c.latitude')
    .whereNotNull('c.longitude')
    .orderBy('e.viewed_at', 'desc')
    .limit(MAX_POOL * 2)
    .select(
      'e.id', 'e.customer_id', 'e.token', 'e.customer_name', 'e.customer_email', 'e.customer_phone',
      'e.service_interest', 'e.monthly_total', 'e.annual_total', 'e.onetime_total',
      'e.created_at', 'e.viewed_at', 'e.expires_at',
      'c.first_name', 'c.last_name', 'c.email as cust_email', 'c.phone as cust_phone',
      'c.city as cust_city', 'c.latitude', 'c.longitude',
    );

  const unique = [];
  const seenCustomerIds = new Set();
  for (const row of rows) {
    const cid = String(row.customer_id);
    if (seenCustomerIds.has(cid)) continue;
    const coords = toCoords(row);
    if (!coords) continue;
    if (isInternalTestContact({
      customerId: row.customer_id,
      firstName: row.first_name,
      lastName: row.last_name,
      email: row.cust_email || row.customer_email,
      phone: row.cust_phone || row.customer_phone,
    })) {
      continue;
    }
    seenCustomerIds.add(cid);
    unique.push({ ...row, ...coords });
    if (unique.length >= MAX_POOL) break;
  }
  if (!unique.length) return [];

  const customerIds = unique.map((r) => r.customer_id);
  const [otherEstimates, recentServices] = await Promise.all([
    conn('estimates').whereIn('customer_id', customerIds)
      .select('customer_id', 'status', 'expires_at', 'archived_at'),
    conn('scheduled_services').whereIn('customer_id', customerIds)
      .whereNotIn('status', ['cancelled', 'rescheduled', 'no_show', 'skipped'])
      .select('customer_id', 'created_at', 'scheduled_date'),
  ]);

  const hasNewerOpenQuote = new Set(
    otherEstimates.filter((e) => isLiveOpenEstimate(e, now)).map((e) => String(e.customer_id)),
  );
  const bookedAfterQuote = new Set();
  for (const row of unique) {
    const quoteTs = new Date(row.created_at).getTime();
    const hit = recentServices.some((s) => String(s.customer_id) === String(row.customer_id)
      && new Date(s.created_at || s.scheduled_date).getTime() >= quoteTs);
    if (hit) bookedAfterQuote.add(String(row.customer_id));
  }

  return unique
    .filter((r) => !hasNewerOpenQuote.has(String(r.customer_id)) && !bookedAfterQuote.has(String(r.customer_id)))
    .map((r) => ({
      kind: 'expired_quote',
      id: String(r.id),
      customerId: String(r.customer_id),
      name: fullName(r),
      label: r.service_interest || 'Viewed quote',
      phone: r.cust_phone || r.customer_phone || null,
      city: r.cust_city || null,
      priceLabel: estimatePriceLabel(r),
      estimateToken: r.token || null,
      lat: r.lat,
      lng: r.lng,
    }));
}

async function loadLapsedOneTimeCustomers(conn, now, excludeCustomerIds = new Set()) {
  const oldest = new Date(now.getTime() - LAPSED_MAX_DAYS * 86400000);
  const cutoff = new Date(now.getTime() - LAPSED_MIN_DAYS * 86400000);
  const nonMembershipSqlList = [...NON_MEMBERSHIP_TIER_KEYS].map((k) => `'${k}'`).join(', ');
  const pageSize = MAX_POOL * 3;
  const maxPages = 5;
  const excludeList = excludeCustomerIds?.size ? [...excludeCustomerIds] : [];

  const unique = [];
  const seen = new Set();
  for (let page = 0; page < maxPages && unique.length < MAX_POOL; page += 1) {
    let query = conn('scheduled_services as ss')
      .join('customers as c', 'c.id', 'ss.customer_id')
      .where('ss.status', 'completed')
      .where('ss.scheduled_date', '>=', oldest)
      .where('ss.scheduled_date', '<=', cutoff)
      .whereNull('c.deleted_at')
      .whereNotNull('c.latitude')
      .whereNotNull('c.longitude')
      // Filter active recurring members in SQL before LIMIT so active routes do not starve one-time/lapsed leads.
      .whereRaw(
        `NOT (
          c.active IS TRUE
          AND c.pipeline_stage IN (${CUSTOMER_STAGES.map(() => '?').join(', ')})
          AND (
            (
              NULLIF(regexp_replace(lower(trim(coalesce(c.waveguard_tier, ''))), '[^a-z0-9]+', '', 'g'), '') IS NOT NULL
              AND regexp_replace(lower(trim(coalesce(c.waveguard_tier, ''))), '[^a-z0-9]+', '', 'g') NOT IN (${nonMembershipSqlList})
            )
            OR (
              NULLIF(regexp_replace(lower(trim(coalesce(c.waveguard_tier, ''))), '[^a-z0-9]+', '', 'g'), '') IS NULL
              AND COALESCE(c.monthly_rate, 0) > 0
            )
          )
        )`,
        CUSTOMER_STAGES,
      );
    if (excludeList.length) {
      query = query.whereNotIn('ss.customer_id', excludeList);
    }
    const rows = await query
      .orderBy('ss.scheduled_date', 'desc')
      .limit(pageSize)
      .offset(page * pageSize)
      .select(
        'ss.id as service_id', 'ss.customer_id', 'ss.service_type', 'ss.scheduled_date',
        'c.first_name', 'c.last_name', 'c.email', 'c.phone', 'c.city', 'c.latitude', 'c.longitude',
        'c.active', 'c.pipeline_stage', 'c.waveguard_tier', 'c.monthly_rate',
      );

    for (const row of rows) {
      const cid = String(row.customer_id);
      if (seen.has(cid) || excludeCustomerIds.has(cid)) continue;
      seen.add(cid);
      const coords = toCoords(row);
      if (!coords) continue;
      if (isInternalTestContact({
        customerId: row.customer_id,
        firstName: row.first_name,
        lastName: row.last_name,
        email: row.email,
        phone: row.phone,
      })) {
        continue;
      }
      const liveMember = row.active === true
        && CUSTOMER_STAGES.includes(row.pipeline_stage)
        && hasMembership(row);
      if (liveMember) continue;
      unique.push({ ...row, ...coords });
      if (unique.length >= MAX_POOL) break;
    }
    if (rows.length < pageSize) break;
  }
  if (!unique.length) return [];

  const customerIds = unique.map((r) => r.customer_id);
  const [recentOrUpcomingVisits, openQuotes] = await Promise.all([
    conn('scheduled_services').whereIn('customer_id', customerIds)
      .where((q) => q.whereIn('status', ['pending', 'confirmed', 'en_route', 'on_site'])
        .orWhere((done) => done.where('status', 'completed').where('scheduled_date', '>', cutoff)))
      .select('customer_id'),
    conn('estimates').whereIn('customer_id', customerIds)
      .select('customer_id', 'status', 'expires_at', 'archived_at'),
  ]);

  const busyCustomers = new Set(recentOrUpcomingVisits.map((v) => String(v.customer_id)));
  const quotedCustomers = new Set(
    openQuotes.filter((e) => isLiveOpenEstimate(e, now)).map((e) => String(e.customer_id)),
  );

  return unique
    .filter((r) => !busyCustomers.has(String(r.customer_id)) && !quotedCustomers.has(String(r.customer_id)))
    .map((r) => ({
      kind: 'lapsed_customer',
      id: String(r.customer_id),
      customerId: String(r.customer_id),
      name: fullName(r),
      label: r.service_type || 'Previous service',
      phone: r.phone || null,
      city: r.city || null,
      priceLabel: null,
      estimateToken: null,
      lat: r.lat,
      lng: r.lng,
    }));
}

function minAnchorDriveMinutes(candidate, anchors) {
  let best = Infinity;
  for (const anchor of anchors) {
    const miles = RouteOptimizer.haversine(anchor.lat, anchor.lng, candidate.lat, candidate.lng);
    const { minutes } = RouteOptimizer.fallbackLegMetrics(miles);
    if (minutes < best) best = minutes;
  }
  return Number.isFinite(best) ? Math.max(0, Math.round(best)) : Infinity;
}

function pickMatchesForKind(pool, anchors, block, kind, matchedSet) {
  const scored = [];
  for (const candidate of pool) {
    const drive = minAnchorDriveMinutes(candidate, anchors);
    if (drive <= MAX_DRIVE_MIN) scored.push({ candidate, addedDriveMin: drive });
  }
  scored.sort((a, b) => a.addedDriveMin - b.addedDriveMin || a.candidate.id.localeCompare(b.candidate.id));
  return scored.slice(0, MAX_PER_KIND_PER_BLOCK).map(({ candidate, addedDriveMin }) => {
    matchedSet.add(candidate.id);
    return {
      kind,
      id: candidate.id,
      name: candidate.name,
      label: candidate.label,
      lengthMin: 60,
      onSiteMin: 60,
      addedDriveMin,
      windowStart: null,
      startMin: block.start,
      endMin: Number(block.start) + 60,
      inRain: false,
      from: null,
      customerId: candidate.customerId,
      phone: candidate.phone,
      city: candidate.city,
      priceDollars: null,
      priceLabel: candidate.priceLabel,
      estimateToken: candidate.estimateToken,
      draftText: buildWinbackDraftText(kind, candidate, block),
    };
  });
}

async function matchWinbackToBlocks(conn, blocks, now = new Date()) {
  if (!Array.isArray(blocks) || !blocks.length) {
    return {
      byBlock: [],
      counts: { expiredQuotesChecked: 0, expiredQuotesFitted: 0, lapsedChecked: 0, lapsedFitted: 0 },
    };
  }

  const expiredQuotes = await loadViewedExpiredQuotes(conn, now);
  const quotedCustomerIds = new Set(expiredQuotes.map((q) => String(q.customerId)));
  const lapsedCustomers = await loadLapsedOneTimeCustomers(conn, now, quotedCustomerIds);
  if (!expiredQuotes.length && !lapsedCustomers.length) {
    return {
      byBlock: blocks.map(() => []),
      counts: { expiredQuotesChecked: 0, expiredQuotesFitted: 0, lapsedChecked: 0, lapsedFitted: 0 },
    };
  }

  const days = [...new Set(blocks.map((b) => b.day))];
  const techIds = [...new Set(blocks.map((b) => b.techId).filter(Boolean))];
  const homes = await loadTechStartPoints(conn, techIds);
  const dayAnchors = new Map();
  for (const day of days) {
    const stops = await dayStopsQuery(conn, {
      dateStr: day,
      excludeStatuses: QUALITY_EXCLUDED_STATUSES,
      select: ['scheduled_services.technician_id', ...guardedCoordSelects(conn)],
    });
    dayAnchors.set(day, stops);
  }

  const fittedExpired = new Set();
  const fittedLapsed = new Set();
  const byBlock = blocks.map((block) => {
    const stops = (dayAnchors.get(block.day) || [])
      .filter((s) => String(s.technician_id || '') === String(block.techId || ''))
      .map(toCoords)
      .filter(Boolean);
    const anchors = stops.length ? stops : [homeFromMap(homes, block.techId)];
    const expiredMatches = pickMatchesForKind(expiredQuotes, anchors, block, 'expired_quote', fittedExpired);
    const lapsedMatches = pickMatchesForKind(lapsedCustomers, anchors, block, 'lapsed_customer', fittedLapsed);
    return [...expiredMatches, ...lapsedMatches].sort((a, b) => a.addedDriveMin - b.addedDriveMin);
  });

  return {
    byBlock,
    counts: {
      expiredQuotesChecked: expiredQuotes.length,
      expiredQuotesFitted: fittedExpired.size,
      lapsedChecked: lapsedCustomers.length,
      lapsedFitted: fittedLapsed.size,
    },
  };
}

module.exports = {
  EXPIRED_LOOKBACK_DAYS,
  LAPSED_MIN_DAYS,
  LAPSED_MAX_DAYS,
  MAX_DRIVE_MIN,
  MAX_PER_KIND_PER_BLOCK,
  loadViewedExpiredQuotes,
  loadLapsedOneTimeCustomers,
  matchWinbackToBlocks,
  _internals: { buildWinbackDraftText, estimatePriceLabel, minAnchorDriveMinutes, toCoords },
};
