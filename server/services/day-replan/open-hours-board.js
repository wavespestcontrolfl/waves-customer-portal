/**
 * Interactive Fill Open Hours board (admin-only, read-only, $0/mo).
 *
 * Consumes the shared morning snapshot (`open-blocks-alert.js` + `fill-list.js`)
 * and enriches each fitted candidate with customer contact, price, and a
 * Waves-only prefill SMS draft for the Communications composer. Zero paid map
 * calls, zero automatic customer messages, and zero visit moves.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { buildOpenBlocksSnapshot, _internals: { dayLabel, clock, span } } = require('./open-blocks-alert');
const { matchWinbackToBlocks } = require('./fill-winback-candidates');

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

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

function servicePriceDollars(row) {
  const n = Number(row?.estimated_price || 0) || Number(row?.primary_line_price || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function buildDraftText(item, block) {
  const hi = firstName(item.name) ? `Hi ${firstName(item.name)}, ` : 'Hi, ';
  const day = dayLabel(block.day);
  const time = item.windowStart ? clock(Number(item.windowStart.slice(0, 2)) * 60 + Number(item.windowStart.slice(3, 5))) : clock(block.start);
  if (item.kind === 'visit') {
    return `${hi}this is Waves. We have an opening near you on ${day} around ${time} if you want to move your ${item.label || 'visit'} up. Want that spot?`;
  }
  if (item.kind === 'lead') {
    const isAssessment = /assessment/i.test(String(item.label || '')) || !item.label;
    const offer = isAssessment ? 'free Waves Assessment' : item.label;
    return `${hi}this is Waves. We have an opening near you on ${day} around ${time} for your ${offer}. Want us to hold that hour?`;
  }
  return `${hi}this is Waves. We have an opening near you on ${day} around ${time} to start your ${item.label || 'service'}. Want that spot?`;
}

async function loadCandidateContext(conn, items) {
  const estimateIds = [...new Set(items.filter((i) => i.kind === 'estimate').map((i) => i.id))];
  const leadIds = [...new Set(items.filter((i) => i.kind === 'lead').map((i) => i.id))];
  const visitIds = [...new Set(items.filter((i) => i.kind === 'visit').map((i) => i.id))];

  const [estimates, leads, visits] = await Promise.all([
    estimateIds.length
      ? conn('estimates as e')
        .leftJoin('customers as c', 'c.id', 'e.customer_id')
        .whereIn('e.id', estimateIds)
        .select('e.id', 'e.customer_id', 'e.token', 'e.customer_phone', 'e.monthly_total', 'e.annual_total', 'e.onetime_total', 'c.phone as cust_phone', 'c.city as cust_city')
      : [],
    leadIds.length
      ? conn('leads as l')
        .leftJoin('customers as c', 'c.id', 'l.customer_id')
        .whereIn('l.id', leadIds)
        .select('l.id', 'l.customer_id', 'l.phone', 'l.city', 'c.phone as cust_phone', 'c.city as cust_city')
      : [],
    visitIds.length
      ? conn('scheduled_services as ss')
        .leftJoin('customers as c', 'c.id', 'ss.customer_id')
        .whereIn('ss.id', visitIds)
        .select('ss.id', 'ss.customer_id', 'ss.estimated_price', 'ss.primary_line_price', 'c.phone as cust_phone', 'c.city as cust_city')
      : [],
  ]);

  return {
    estimate: new Map(estimates.map((r) => [String(r.id), r])),
    lead: new Map(leads.map((r) => [String(r.id), r])),
    visit: new Map(visits.map((r) => [String(r.id), r])),
  };
}

function fromSummary(from) {
  if (!from) return null;
  return {
    day: from.day,
    dayLabel: dayLabel(from.day),
    startMin: from.start,
    startLabel: from.start == null ? null : clock(from.start),
  };
}

function priceLabelForItem(kind, row) {
  if (kind === 'estimate') return estimatePriceLabel(row);
  if (kind === 'visit') {
    const dollars = servicePriceDollars(row);
    return dollars != null ? `$${dollars}` : null;
  }
  return null;
}

function formatItem(item, block, ctxMap) {
  const row = ctxMap[item.kind]?.get(String(item.id)) || null;
  const priceDollars = item.kind === 'visit' ? servicePriceDollars(row) : null;
  return {
    kind: item.kind,
    id: item.id,
    name: item.name || 'No name on file',
    label: item.label,
    lengthMin: item.length,
    onSiteMin: item.onSiteMin || item.length,
    addedDriveMin: item.addedDriveMin,
    windowStart: item.windowStart,
    startMin: item.startMin,
    endMin: item.endMin,
    inRain: Boolean(item.inRain),
    from: fromSummary(item.from),
    customerId: row?.customer_id || null,
    phone: row?.cust_phone || row?.phone || row?.customer_phone || null,
    city: row?.cust_city || row?.city || null,
    priceDollars,
    priceLabel: priceLabelForItem(item.kind, row),
    estimateToken: item.kind === 'estimate' ? row?.token || null : null,
    draftText: buildDraftText(item, block),
  };
}

async function getOpenHoursBoard({ conn = db, now = new Date() } = {}) {
  const { fresh, sum, listed, fill, rulesRead } = await buildOpenBlocksSnapshot({ conn, now, live: true });
  if (rulesRead === false) {
    throw new Error('Could not read live schedule openings right now.');
  }
  const rawByBlock = fill && !fill.error && Array.isArray(fill.byBlock) ? fill.byBlock : listed.map(() => []);
  const allItems = rawByBlock.flat();
  const ctxMap = allItems.length ? await loadCandidateContext(conn, allItems) : { estimate: new Map(), lead: new Map(), visit: new Map() };

  let winback = {
    byBlock: listed.map(() => []),
    counts: { expiredQuotesChecked: 0, expiredQuotesFitted: 0, lapsedChecked: 0, lapsedFitted: 0 },
  };
  let winbackFailed = false;
  try {
    winback = await matchWinbackToBlocks(conn, listed, now);
  } catch (err) {
    winbackFailed = true;
    logger.warn(`[open-hours-board] winback match skipped (${err.message})`);
  }

  const blocks = listed.map((block, i) => {
    const endMin = block.end != null ? block.end : Number(block.start) + Number(block.min);
    return {
      day: block.day,
      dayLabel: dayLabel(block.day),
      techId: block.techId,
      techName: block.tech || block.techName || 'Technician',
      startMin: block.start,
      startLabel: clock(block.start),
      endMin,
      endLabel: clock(endMin),
      openMin: block.min,
      openSpan: span(block.min),
      source: block.source || null,
      candidates: (rawByBlock[i] || []).map((item) => formatItem(item, block, ctxMap)),
      winbackCandidates: winback.byBlock[i] || [],
    };
  });

  return {
    generatedAt: now.toISOString(),
    hasNightPlan: Boolean(fresh),
    totalOpenMin: sum.totalMin,
    totalOpenHours: Number((sum.totalMin / 60).toFixed(1)),
    slots: sum.slots,
    blockCount: sum.blocks.length,
    fillError: fill?.error || null,
    winbackFailed,
    summary: fill && !fill.error ? {
      estimatesChecked: fill.checked,
      estimatesFitted: fill.fitted,
      leadsChecked: fill.leads.checked,
      leadsFitted: fill.leads.fitted,
      visitsChecked: fill.visits.checked,
      visitsFitted: fill.visits.fitted,
      rainLeftOut: fill.rain?.leftOut || 0,
      ...winback.counts,
    } : null,
    blocks,
  };
}

module.exports = { getOpenHoursBoard, _internals: { buildDraftText, formatItem, estimatePriceLabel, priceLabelForItem, servicePriceDollars } };
