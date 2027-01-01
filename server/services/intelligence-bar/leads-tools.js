/**
 * Intelligence Bar — Leads Pipeline Tools
 * server/services/intelligence-bar/leads-tools.js
 *
 * Tools for lead pipeline management. Virginia's daily driver alongside Comms.
 * Covers the full funnel: new → contacted → estimate_sent → won/lost,
 * plus source attribution, response time tracking, and bulk status updates.
 */

const db = require('../../models/db');
const { matchingTotals } = require('./matching-totals');
const logger = require('../logger');
const { bridgeLeadFunnelStage, bridgeLeadsFunnelStage } = require('../lead-funnel-bridge');
const { toE164, isValidNanpNumber } = require('../../utils/phone');
const { cleanValidEmailOrNull } = require('../../utils/intake-normalize');
const leadAttribution = require('../lead-attribution');
const { scopeToProspects, unlessHandledSince } = require('../lead-statuses');
const { answersBetween, usualWait } = require('../speed-to-lead');
const { quoteSteps } = require('../quote-charts');
const { excludeInternalTestLeads } = require('../lead-waiting-queue');
const { INTERNAL_TEST_CUSTOMERS } = require('../internal-test-customers');
const ClaudeDone = require('../claude-done');

const LEAD_STATUSES = [
  'new',
  'contacted',
  'estimate_sent',
  'estimate_viewed',
  'won',
  'lost',
  'unresponsive',
  'disqualified',
  'duplicate',
  'handled',
];
// 'handled' is system-set only (a /book request closed by the customer's own
// booking, codex #5477 r9): readable and filterable, never written by a tool.
const WRITABLE_LEAD_STATUSES = LEAD_STATUSES.filter((s) => s !== 'handled');
const WRITABLE_LEAD_STATUS_SET = new Set(WRITABLE_LEAD_STATUSES);
const ACTIVE_STATUSES = ['new', 'contacted', 'estimate_sent', 'estimate_viewed'];
const CLOSED_STATUSES = ['won', 'lost', 'disqualified', 'duplicate', 'unresponsive', 'handled'];

const LEADS_TOOLS = [
  {
    name: 'get_lead_overview',
    description: `Get lead pipeline overview: total leads, active/won/lost counts, conversion rate, avg response time, and the cost to win a plan customer (all paid marketing in the last 90 days over the plan customers it won; one-time customers are left out).
Use for: "how's the pipeline?", "lead conversion rate this month?", "how many active leads?"`,
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Lookback period in days (default 30)' },
      },
    },
  },
  {
    name: 'query_leads',
    description: `Search and filter leads by status, source, name, phone, service interest, or date range.
Use for: "show me all new leads", "leads from Google Ads", "find the Henderson lead", "unresponsive leads older than 2 weeks"`,
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: LEAD_STATUSES },
        source: { type: 'string', description: 'Lead source name (e.g. Google Ads, Referral, Door Knock)' },
        search: { type: 'string', description: 'Search name, phone, email, address, or service interest' },
        days_back: { type: 'number', description: 'Only leads from last N days' },
        sort: { type: 'string', enum: ['newest', 'oldest', 'value', 'response_time'], description: 'Default: newest' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'get_stale_leads',
    description: `Find leads that haven't been contacted or followed up on in a given time window. These are leads going cold and need immediate attention.
Use for: "which leads haven't been contacted in 48 hours?", "stale leads", "leads going cold", "who needs a follow-up?"`,
    input_schema: {
      type: 'object',
      properties: {
        hours_threshold: { type: 'number', description: 'Consider stale after this many hours with no activity (default 48)' },
        status: { type: 'string', description: 'Filter by status (default: active statuses only)' },
      },
    },
  },
  {
    name: 'get_lead_funnel',
    description: `Get the lead funnel, as the Quotes dashboard counts it: of the people who first asked in the period, how many got at least as far as each step (asked, contacted, estimate sent, estimate opened, won), and the share of the step before. Also every lead of the period by its status now.
Use for: "show me the funnel", "where are leads getting stuck?", "stage conversion rates"`,
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Lookback period (default 30)' },
      },
    },
  },
  {
    name: 'get_source_performance',
    description: `Compare lead source performance, as the Leads page's Sources table does: leads, conversion rate, cost, CPA, revenue and ROI for each source. cpa and roi_pct are null when no cost is on record.
Use for: "which source converts best?", "Google Ads ROI?", "compare referrals vs paid leads", "cost per acquisition by source"`,
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Lookback period (default 30)' },
      },
    },
  },
  {
    name: 'get_lost_analysis',
    description: `Why people who asked for a quote were lost: each reason with its count and share, and the competitors named. Counts lost estimates (declined, or ran out with no answer) and people who never had an estimate and went quiet, the same as Lost reasons on the Quotes dashboard. When most ran out or have no reason, say that the reason is not known.
Use for: "why are we losing leads?", "top lost reasons", "are we losing to competitors or price?"`,
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Lookback period (default 90)' },
      },
    },
  },
  {
    name: 'get_response_times',
    description: `Analyze lead response times: of everyone who asked, how many a person answered live, within 5 minutes, within 1 hour, the same day, later or not at all (from the call, text, email and quote records), and how that goes with conversion.
Use for: "how fast are we responding to leads?", "response time breakdown", "does faster response = more conversions?"`,
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'number' },
      },
    },
  },
  {
    name: 'update_lead_status',
    description: `Update the status of a single lead. ALWAYS confirm with the operator before executing.
Use for: "move Henderson to contacted", "mark the Smith lead as lost — chose competitor", "mark lead #42 as won"`,
    input_schema: {
      type: 'object',
      properties: {
        lead_id: { type: 'string' },
        lead_name: { type: 'string', description: 'Find lead by name (partial match)' },
        new_status: { type: 'string', enum: WRITABLE_LEAD_STATUSES },
        lost_reason: { type: 'string', description: 'Required when marking as lost' },
        notes: { type: 'string' },
      },
      required: ['new_status'],
    },
  },
  {
    name: 'bulk_update_leads',
    description: `Bulk-update lead statuses matching criteria. ALWAYS show what will be affected and confirm before executing.
Use for: "move all unresponsive leads older than 30 days to lost", "mark all no-response leads as unresponsive"`,
    input_schema: {
      type: 'object',
      properties: {
        current_status: { type: 'string', description: 'Only update leads with this status' },
        older_than_days: { type: 'number', description: 'Only leads older than N days' },
        new_status: { type: 'string', enum: ['contacted', 'unresponsive', 'lost', 'disqualified'] },
        lost_reason: { type: 'string' },
        dry_run: { type: 'boolean', description: 'If true, just count matches without updating. Default true.' },
      },
      required: ['current_status', 'new_status'],
    },
  },
  {
    name: 'update_lead_contact',
    description: `Correct a lead's contact details: first name, last name, phone, email, or address — the lead record only; a linked customer account is NOT changed. Pass ONLY the name/phone/email fields to change; a blank last_name / phone / email clears it, and first_name cannot be cleared. An address change ALWAYS passes all three of address (street line), city and zip, none blank — even when only the street changes, pass the lead's current city and zip; an address cannot be cleared here. Ask the operator for any part you do not know. Leads have no state field.
Use for: "the Henderson lead's first name is Mike, not Michael", "fix the phone on the Smith lead", "update lead #42's email", "the Smith lead's address is 12 Palm Ave, Bradenton 34208"
ALWAYS show the operator the before → after values and get approval before saving.`,
    input_schema: {
      type: 'object',
      properties: {
        lead_id: { type: 'string' },
        lead_name: { type: 'string', description: 'Find the lead by name (partial match, active leads only) when lead_id is unknown' },
        first_name: { type: 'string' },
        last_name: { type: 'string' },
        phone: { type: 'string', description: 'Any US format; stored as E.164' },
        email: { type: 'string' },
        address: { type: 'string', description: 'Street line only (unit allowed), no city or ZIP. Only together with city and zip, all non-blank. Stored as written, trimmed.' },
        city: { type: 'string', description: 'Only together with address and zip, non-blank.' },
        zip: { type: 'string', description: '5-digit ZIP code. Only together with address and city, non-blank.' },
      },
    },
  },
];


// ─── EXECUTION ──────────────────────────────────────────────────

const RUN = {
  get_lead_overview: ({ days }) => getLeadOverview(days || 30),
  query_leads: (input, { readCustomerIds }) => queryLeads(input, readCustomerIds),
  get_stale_leads: (input, { readCustomerIds }) => getStaleLeads(input, readCustomerIds),
  get_lead_funnel: ({ days }) => getLeadFunnel(days || 30),
  get_source_performance: ({ days }) => getSourcePerformance(days || 30),
  get_lost_analysis: ({ days }) => getLostAnalysis(days || 90),
  get_response_times: ({ days }) => getResponseTimes(days || 30),
  update_lead_status: (input, { operationId }) => (input._proof?.repeats ? fileProvenRepeat : updateLeadStatus)(input, operationId),
  bulk_update_leads: (input) => bulkUpdateLeads(input),
  update_lead_contact: (input) => updateLeadContact(input),
};

async function executeLeadsTool(toolName, input, actionContext = {}) {
  if (!Object.hasOwn(RUN, toolName)) return { error: `Unknown leads tool: ${toolName}` };
  try {
    return await RUN[toolName](input, actionContext);
  } catch (err) {
    logger.error(`[intelligence-bar:leads] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

async function getLeadOverview(days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();

  // Prospects only (the Leads dashboard's own denominator): a /book request its own
  // booking closed ('handled') is neither won nor lost and must not dilute the rate.
  const leads = await db('leads').whereNull('deleted_at').where('first_contact_at', '>=', since).modify(scopeToProspects);
  const total = leads.length;
  const won = leads.filter(l => l.status === 'won').length;
  const lost = leads.filter(l => l.status === 'lost').length;
  const active = leads.filter(l => ACTIVE_STATUSES.includes(l.status)).length;
  const unresponsive = leads.filter(l => l.status === 'unresponsive').length;

  const waits = (await answersBetween(new Date(since))).filter(a => a.at != null && !a.live).map(a => a.minutes);
  const avgResponseMinutes = waits.length > 0 ? Math.round(waits.reduce((s, m) => s + m, 0) / waits.length) : null;

  // Revenue from won leads
  const revenue = leads.filter(l => l.status === 'won')
    .reduce((s, l) => s + parseFloat(l.initial_service_value || 0) + parseFloat(l.monthly_value || 0) * 12, 0);

  // Cost to win a plan customer: the scorecard's one figure, all paid marketing in the last 90 days
  // over the plan customers it won (owner 2026-12-22), whatever `days` asks. Null when unreadable.
  const costToWin = await require('../../routes/admin-ads').capitalAllocationFor('quarter')
    .then(({ headline: h }) => ({
      amount: h.blendedCac,
      paid_marketing_spend: h.paidSpend,
      plan_customers_won_by_paid_marketing: h.blendedPlanCustomers,
      lifetime_value_to_cost: h.blendedLtvCac,
      basis: 'all paid marketing in the last 90 days, over the plan customers it won; one-time customers are left out',
    }))
    .catch(() => null);

  return {
    period_days: days,
    total_leads: total,
    active,
    won,
    lost,
    unresponsive,
    conversion_rate: total > 0 ? Math.round(won / total * 1000) / 10 : 0,
    avg_response_minutes: avgResponseMinutes,
    estimated_annual_revenue: Math.round(revenue),
    cost_to_win_a_customer: costToWin,
  };
}


async function queryLeads(input, readCustomerIds = []) {
  const { status, source, search, days_back, sort = 'newest', limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 20, 100);

  let query = db('leads')
    .leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id')
    .leftJoin('technicians', 'leads.assigned_to', 'technicians.id')
    .select(
      'leads.*', 'lead_sources.name as source_name', 'lead_sources.channel',
      'technicians.name as assigned_name',
    )
    .whereNull('leads.deleted_at');

  // Inside a customer-scoped task only that customer's linked leads are
  // searchable: another customer's or an unlinked same-named lead never
  // reaches the model.
  if (readCustomerIds.length) query = query.whereIn('leads.customer_id', readCustomerIds);
  if (status) query = query.where('leads.status', status);
  if (source) query = query.whereILike('lead_sources.name', `%${source}%`);
  if (days_back) query = query.where('leads.first_contact_at', '>=', new Date(Date.now() - days_back * 86400000).toISOString());
  if (search) {
    const s = `%${search}%`;
    query = query.where(function () {
      this.whereILike('leads.first_name', s).orWhereILike('leads.last_name', s)
        .orWhereILike('leads.phone', s).orWhereILike('leads.email', s)
        .orWhereILike('leads.service_interest', s).orWhereILike('leads.address', s);
    });
  }

  const sortMap = {
    newest: ['leads.first_contact_at', 'desc'],
    oldest: ['leads.first_contact_at', 'asc'],
    value: ['leads.monthly_value', 'desc'],
    response_time: ['leads.response_time_minutes', 'asc'],
  };
  const [col, dir] = sortMap[sort] || sortMap.newest;
  query = query.orderBy(col, dir);

  const leads = await query.limit(limit);

  return {
    leads: leads.map(l => ({
      id: l.id,
      name: `${l.first_name} ${l.last_name || ''}`.trim(),
      phone: l.phone, email: l.email,
      status: l.status, source: l.source_name, channel: l.channel,
      service_interest: l.service_interest, urgency: l.urgency,
      assigned_to: l.assigned_name,
      // zip too: an address edit passes street, city and ZIP together, so the
      // bar needs the stored ZIP when only the street changes.
      city: l.city, address: l.address, zip: l.zip,
      monthly_value: l.monthly_value ? parseFloat(l.monthly_value) : null,
      response_time_min: l.response_time_minutes,
      first_contact: l.first_contact_at,
      last_activity: l.updated_at,
      notes: l.notes,
    })),
    ...await matchingTotals(query, { returned: leads.length, limit }),
  };
}


async function getStaleLeads(input, readCustomerIds = []) {
  const { hours_threshold = 48, status } = input;
  const cutoff = new Date(Date.now() - hours_threshold * 3600000).toISOString();

  let query = db('leads')
    .leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id')
    .select('leads.*', 'lead_sources.name as source_name')
    .whereNull('leads.deleted_at')
    .where('leads.updated_at', '<', cutoff);
  if (readCustomerIds.length) query = query.whereIn('leads.customer_id', readCustomerIds);

  if (status) {
    query = query.where('leads.status', status);
  } else {
    query = query.whereIn('leads.status', ACTIVE_STATUSES);
  }

  const leads = await query.orderBy('leads.updated_at', 'asc').limit(30);
  const totals = await matchingTotals(query, { returned: leads.length, limit: 30 });

  return {
    stale_leads: leads.map(l => ({
      id: l.id,
      name: `${l.first_name} ${l.last_name || ''}`.trim(),
      phone: l.phone,
      status: l.status,
      source: l.source_name,
      service_interest: l.service_interest,
      hours_since_activity: Math.round((Date.now() - new Date(l.updated_at)) / 3600000),
      first_contact: l.first_contact_at,
      monthly_value: l.monthly_value ? parseFloat(l.monthly_value) : null,
    })),
    ...totals,
    threshold_hours: hours_threshold,
    note: leads.length > 0 ? `${totals.total} leads with no activity in ${hours_threshold}+ hours` : 'No stale leads — pipeline is fresh.',
  };
}


const share = (part, whole) => (whole > 0 ? Math.round(part / whole * 100) : null);

async function getLeadFunnel(days) {
  const now = new Date();
  const from = new Date(now - days * 86400000);
  const [steps, statuses] = await Promise.all([
    quoteSteps({ from, before: now }),
    excludeInternalTestLeads(db('leads').whereNull('deleted_at').where('first_contact_at', '>=', from).modify(scopeToProspects), db)
      .select('status', db.raw('COUNT(*)::int as count')).groupBy('status'),
  ]);

  const counts = Object.entries(steps);
  const funnel = counts.map(([stage, count], i) => ({
    stage, count, conversion_from_prev: i > 0 ? share(count, counts[i - 1][1]) : null,
  }));

  return {
    period_days: days,
    people_who_asked: steps.asked,
    funnel,
    bottleneck: funnel.filter((s) => s.conversion_from_prev !== null).sort((a, b) => a.conversion_from_prev - b.conversion_from_prev)[0] || null,
    leads_by_status_now: Object.fromEntries(statuses.map(({ status, count }) => [status, count])),
  };
}


// Each lead source's usual minutes to an answer (speed-to-lead.js), by the source of the person's first request.
async function usualWaitBySource(from) {
  const answers = await answersBetween(from);
  const rows = await db('leads').whereIn('id', answers.map((a) => a.leads[0].id)).select('id', 'lead_source_id');
  const sourceOf = new Map(rows.map((row) => [row.id, row.lead_source_id]));
  return (sourceId) => usualWait(answers.filter((a) => sourceOf.get(a.leads[0].id) === sourceId));
}

async function getSourcePerformance(days) {
  const from = new Date(Date.now() - days * 86400000);
  const [results, waitOf, noSource] = await Promise.all([
    leadAttribution.calculateAllSourceROI(from, new Date(), { includeInactive: true, excludeCustomerNames: INTERNAL_TEST_CUSTOMERS }),
    usualWaitBySource(from),
    excludeInternalTestLeads(db('leads').whereNull('deleted_at').whereNull('lead_source_id').where('first_contact_at', '>=', from).modify(scopeToProspects), db)
      .count('* as count').first(),
  ]);

  return {
    period_days: days,
    sources: results.filter((r) => r.totalLeads > 0 || r.totalCost > 0).map((r) => ({
      source: r.source.name,
      channel: r.source.channel,
      total_leads: r.totalLeads,
      won: r.conversions,
      conversion_rate: share(r.conversions, r.totalLeads),
      usual_response_min: waitOf(r.source.id),
      cost: r.totalCost,
      revenue: r.totalRevenue,
      cpa: r.conversions > 0 && r.totalCost > 0 ? r.costPerAcquisition : null,
      roi_pct: r.totalCost > 0 ? r.roi : null,
    })).sort((a, b) => b.total_leads - a.total_leads),
    leads_with_no_source: parseInt(noSource.count),
  };
}


// What each code in the lost reasons means, in the words of the Quotes dashboard (client quote-slides.js).
const LOST_REASON_WORDS = {
  price: 'Price', competitor: 'Went with someone else', diy: 'Doing it themselves', not_ready: 'Not ready', no_response: 'No response', out_of_area: 'Outside our area',
  no_need: 'No need', other: 'Other', none: 'No reason given', expired_unviewed: 'Estimate ran out, never opened', expired_viewed: 'Estimate ran out, opened but no answer',
  archived_unresolved: 'Put away without an answer', declined_by_customer: 'Said no online',
};

// The same people as "Lost reasons" on the Quotes dashboard (services/quote-charts.js): a lost estimate, or a person who asked, never had one and went quiet.
async function getLostAnalysis(days) {
  const { lostReasonsBetween } = require('../quote-charts');
  const before = new Date();
  const from = new Date(before.getTime() - days * 86400000);
  const [reasons, named] = await Promise.all([
    lostReasonsBetween({ from, before }),
    db('leads').whereNull('deleted_at').where('status', 'lost').where('first_contact_at', '>=', from)
      .whereNotNull('lost_to_competitor').distinct('lost_to_competitor').orderBy('lost_to_competitor'),
  ]);
  const totalLost = reasons.reduce((sum, r) => sum + r.count, 0);
  return {
    period_days: days,
    total_lost: totalLost,
    reasons: reasons.map((r) => ({
      reason: r.reason,
      meaning: LOST_REASON_WORDS[r.reason] || r.reason,
      count: r.count,
      pct: Math.round(r.count / totalLost * 100),
    })),
    competitors_named: named.map((r) => r.lost_to_competitor),
  };
}


// The same figure as the Quotes dashboard (services/speed-to-lead.js): every person who asked, by how soon one of us answered.
async function getResponseTimes(days) {
  const { speedSummary, usualWait, bucketOf } = require('../speed-to-lead');
  const answers = await answersBetween(new Date(Date.now() - (days || 30) * 86400000));
  const { since, people, real, office } = await speedSummary(answers);
  const label = {
    live: 'Answered live, on their own call', five: 'Within 5 min', hour: 'Within 1 hour', day: 'Same day', later: 'Later than that day',
    booked: 'Booked, no contact on record', none: 'Not answered', unclear: 'Unclear',
  };
  const won = answers.filter(a => a.leads.some(lead => lead.status === 'won')).map(a => bucketOf(a));
  const share = (count) => (people > 0 ? Math.round(count / people * 100) : 0);
  return {
    period_days: days, counting_since: since, people_who_asked: people,
    buckets: Object.keys(label).map(key => ({
      label: label[key], count: real[key], share_pct: share(real[key]), count_in_office_hours: office[key],
      conversion_rate: real[key] > 0 ? Math.round(won.filter(k => k === key).length / real[key] * 100) : 0,
    })),
    median_minutes: usualWait(answers),
    note: 'Calls made from a personal phone are in no record. Automatic texts and quotes are not answers.',
  };
}


// Resolve a lead for a status write. A name must match exactly ONE active
// lead — the old `.first()` (no ORDER BY, no ambiguity check) silently
// flipped whichever matching lead Postgres returned first. Returns a lead
// row, null, or a structured { error, ambiguous, candidates } object.
async function resolveLeadForUpdate({ lead_id, lead_name }) {
  if (lead_id) return db('leads').where('id', lead_id).whereNull('deleted_at').first();
  if (!lead_name) return null;
  const matches = await db('leads').where(function () {
    const s = `%${lead_name}%`;
    this.whereILike('first_name', s).orWhereILike('last_name', s)
      .orWhereRaw("TRIM(first_name || ' ' || COALESCE(last_name, '')) ILIKE ?", [s]);
  }).whereIn('status', ACTIVE_STATUSES).whereNull('deleted_at').limit(2);
  if (matches.length > 1) {
    return {
      // Generic string: persisted in tool-health telemetry, must not carry
      // the typed name (candidates hold the detail).
      error: 'Multiple active leads match that name. Ask the operator which one, then retry with lead_id.',
      ambiguous: true,
      candidates: matches.map(l => ({
        id: l.id,
        name: `${l.first_name} ${l.last_name || ''}`.trim(),
        status: l.status,
        phone_last4: (l.phone || '').replace(/\D/g, '').slice(-4) || null,
      })),
    };
  }
  return matches[0] || null;
}


// A repeat no one tapped (claude-done.js) is filed the way the nightly sweep files it: both leads locked and read again.
async function fileProvenRepeat({ lead_id: id }, operationId) {
  const { filed, bridged, lead } = await ClaudeDone.fileRepeat(id, operationId);
  return filed ? { success: true, lead: `${lead.first_name} ${lead.last_name || ''}`.trim(), old_status: 'new', new_status: 'duplicate', lost_reason: null, ...(bridged === false && { warning: 'The ad reports were not updated.' }) }
    : { error: 'Lead changed while the update was being applied. Re-check the lead and rebuild the confirmation card.', code: 'lead_changed', preview_changed: true };
}

async function updateLeadStatus(input, operationId) {
  const { new_status, lost_reason, notes } = input;
  if (!WRITABLE_LEAD_STATUS_SET.has(new_status)) {
    return { error: `Invalid lead status: ${new_status}` };
  }

  const lead = await resolveLeadForUpdate(input);
  if (!lead) return { error: 'Lead not found' };
  if (lead.error) return lead;
  // _expected_status rides on a proposal-pinned confirmation: the card showed
  // "X → new_status", so if the lead moved in the pending window the approved
  // transition is stale — refuse and rebuild rather than overwrite.
  if (input._expected_status && lead.status !== input._expected_status) {
    return {
      error: `Lead status changed after the card was approved (now "${lead.status}"). Rebuild the confirmation card.`,
      code: 'lead_changed',
      preview_changed: true,
    };
  }

  const oldStatus = lead.status;
  const updates = { status: new_status, updated_at: new Date() };
  if (lost_reason) updates.lost_reason = lost_reason;
  if (notes) updates.notes = db.raw("COALESCE(notes, '') || '\n' || ?", [notes]);

  // Atomic guard: the UPDATE's own WHERE re-asserts the status we just read
  // (and liveness), so a concurrent transition between the SELECT above and
  // this statement matches zero rows instead of being overwritten — the
  // _expected_status pre-check alone cannot close that race (codex P1).
  // The activity-history entry commits WITH the status change (GH r14 P2):
  // the card promises the audit entry, and the claimed card cannot be
  // retried — a failed insert must roll the whole transition back rather
  // than leave a changed status with the promised entry absent.
  const updatedRows = await db.transaction(async (trx) => {
    const rows = await trx('leads')
      .where('id', lead.id)
      .where('status', oldStatus)
      // A change no one tapped (claude-changes.js) stands only on the stage and quote that proved it.
      .where({ ...input._proof })
      .whereNull('deleted_at')
      // Leaving 'handled' only from the very close the card showed (codex #5477 r18):
      // a request reopened and closed again by a later booking, or a call with no
      // pinned version, matches nothing.
      .where(unlessHandledSince('handled', input._expected_updated_at))
      .update(updates, ['id', 'customer_id']);
    if (!rows || rows.length === 0) return rows;
    const [move] = await trx('lead_activities').insert({
      lead_id: lead.id,
      activity_type: 'status_change',
      description: `Status: ${oldStatus} → ${new_status}${lost_reason ? ` (${lost_reason})` : ''}`,
      performed_by: 'Intelligence Bar',
    }, ['id']);
    await ClaudeDone.keep(trx, operationId, { was: oldStatus, now: new_status, move: move.id, quote: lead.estimate_id });
    return rows;
  });
  if (!updatedRows || updatedRows.length === 0) {
    return {
      error: 'Lead changed while the update was being applied. Re-check the lead and rebuild the confirmation card.',
      code: 'lead_changed',
      preview_changed: true,
    };
  }

  // Mirror the transition onto the lead's ad_service_attribution funnel row
  // (same guarded pattern as the admin-leads routes — monotonic, best-effort).
  // The card describes this as conditional on a linked row; a bridge ERROR
  // still surfaces as a warning, never a silent Done (GH r13 P2). A WON is a
  // conversion and runs the shared settlement, so a wizard repeat's win lands
  // on its root's row (codex #3834 r34 P1).
  // The settlement takes the customer the claimed UPDATE returned, never the
  // pre-update read: a reassignment that left the status alone lands in
  // between and the old customer would book the old root (codex r35 P1).
  const funnel = new_status === 'won'
    ? await leadAttribution.settleWonFunnelRow(lead.id, updatedRows[0].customer_id || null)
    : await bridgeLeadFunnelStage(lead.id, new_status);
  const funnelWarning = funnel?.reason === 'error'
    ? "Status updated, but mirroring it onto the lead's ad-attribution funnel row failed — attribution reporting may lag this transition."
    : null;

  logger.info(`[intelligence-bar:leads] Updated lead ${lead.id} ${lead.first_name} ${lead.last_name}: ${oldStatus} → ${new_status}`);

  return {
    success: true,
    lead: `${lead.first_name} ${lead.last_name || ''}`.trim(),
    old_status: oldStatus,
    new_status,
    lost_reason: lost_reason || null,
    ...(funnelWarning ? { warning: funnelWarning } : {}),
  };
}


// Confirm-time executions must operate on the SAME set the operator saw on
// the card — pinned `lead_ids` intersect the criteria, so the executed set is
// always a subset of the previewed one (a lead whose status changed after the
// preview drops out instead of being clobbered).
const BULK_LEAD_UPDATE_CAP = 500;

function bulkLeadCriteriaQuery({ current_status, older_than_days, lead_ids }) {
  const cutoff = older_than_days ? new Date(Date.now() - older_than_days * 86400000).toISOString() : null;
  let query = db('leads').where('status', current_status).whereNull('deleted_at');
  if (cutoff) query = query.where('updated_at', '<', cutoff);
  if (Array.isArray(lead_ids)) query = query.whereIn('id', lead_ids.slice(0, BULK_LEAD_UPDATE_CAP));
  return query;
}

async function matchBulkLeads(input) {
  return bulkLeadCriteriaQuery(input).select('id', 'first_name', 'last_name', 'status', 'updated_at', db.raw('updated_at::text as version'));
}

// Read-only preview of a bulk update — the route runs this at proposal time
// to pin the matched ids into the stored pending-action params.
// ─── CONTACT DETAILS (two-step write) ───────────────────────────
//
// Preview→confirmed executor (write-gates WRITE_TWO_STEP): without
// `confirmed` it resolves the lead, validates the requested fields and
// returns the before → after diff for the card; nothing is written. The
// route pins that preview's fingerprint and re-runs it at Confirm, so a
// lead edited in the pending window refuses with preview_changed instead
// of overwriting a value the card never showed. The UPDATE's own WHERE
// re-asserts every old value as well (same atomic guard as the status
// write) — the fingerprint check and the commit are not one statement.

// One spec per editable lead field: `blank` (when set) is the refusal for an
// empty value — otherwise empty clears the field; `normalize` turns trimmed
// text into { value } or { error }; `max` is the column's length cap,
// checked on the normalized value (refused at preview, never at commit).
//
// Address parts take the lead editor's own rules (PUT /api/admin/leads/:id
// stores them as sent; its create-side schema caps them at these lengths): no
// street normalization, because leads.address often holds a whole "street,
// city, FL zip" line. An address edit must give street, city and ZIP together
// and none may be blank, so the three columns always change as one set
// (Codex #6099 r5–r7: a city- or ZIP-only edit could contradict a full-line
// address). Leads have no state column.
const ADDRESS_TOGETHER = 'Give the street, city and ZIP together. Nothing was proposed.';
const asText = (text) => ({ value: text });
// The street part is the street line only: a ZIP inside it would be printed
// again beside the zip column (estimate and inspection readers append city
// and zip). A ZIP is the unambiguous sign of a full line; a unit after a
// comma ("Apt 4B", "Fl 2") is still a street line (Codex #6099 r10/r11).
function normalizeLeadStreet(text) {
  return /\b\d{5}(?:-\d{4})?\b/.test(text.split(',').slice(1).join(',')) || /\b\d{5}(?:-\d{4})?\s*$/.test(text)
    ? { error: 'address is the street line only — put the city and ZIP in city and zip. Nothing was proposed.' }
    : { value: text };
}
const LEAD_FIELD_SPECS = {
  first_name: { blank: 'first_name cannot be blank — a lead needs a first name.', normalize: asText, max: 255 },
  last_name: { normalize: asText, max: 255 },
  phone: { normalize: normalizeLeadPhone, max: 255 },
  email: {
    normalize: (text) => {
      const email = cleanValidEmailOrNull(text);
      return email ? { value: email } : { error: 'email is not a valid email address.' };
    },
    max: 255,
  },
  address: { blank: ADDRESS_TOGETHER, normalize: normalizeLeadStreet, max: 255 },
  city: { blank: ADDRESS_TOGETHER, normalize: asText, max: 120 },
  zip: {
    blank: ADDRESS_TOGETHER,
    normalize: (text) => (/^\d{5}(?:-\d{4})?$/.test(text) ? { value: text } : { error: 'zip must be a 5-digit ZIP (or ZIP+4). Nothing was proposed.' }),
    max: 20,
  },
};
const LEAD_CONTACT_FIELDS = Object.keys(LEAD_FIELD_SPECS);
const LEAD_ADDRESS_FIELDS = ['address', 'city', 'zip'];

// Strict shape first (pre-push P1): the shared normalizer keeps the LAST ten
// digits of a bare number, so a mistyped 12-digit string would be silently
// truncated to a different phone. Accept exactly a 10-digit US number, 11
// digits with a leading 1, or a full +country number. Only digits and
// formatting punctuation (Codex r1 P2): "ext 23" or any letters would
// otherwise be folded into the destination number.
function normalizeLeadPhone(text) {
  if (!/^\+?[\d\s().-]+$/.test(text)) return { error: 'phone is not a valid phone number — digits only, no extension.' };
  const digits = text.replace(/\D/g, '');
  const wellFormed = text.startsWith('+')
    ? /^\+\d{8,15}$/.test(`+${digits}`)
    : (digits.length === 10 || (digits.length === 11 && digits.startsWith('1')));
  const e164 = wellFormed ? toE164(text) : null;
  // Canonical E.164 (Codex r2 P2): a non-zero country code then 7–14 more
  // digits — not the looser isLikelyE164 helper, which both admits a leading
  // zero and rejects valid 8–9 digit international numbers. NANP (+1)
  // numbers are exactly ten more digits, area code and exchange both 2-9.
  const canonical = e164 && (e164.startsWith('+1') ? isValidNanpNumber(e164) : /^\+[2-9]\d{7,14}$/.test(e164));
  return canonical ? { value: e164 } : { error: 'phone is not a valid phone number — give a 10-digit US number or full +country format.' };
}

// Normalize one requested contact field. Returns { value } (null = clear)
// or { error }.
function normalizeLeadContactField(field, raw) {
  const spec = LEAD_FIELD_SPECS[field];
  const text = String(raw ?? '').trim();
  if (!text) return spec.blank ? { error: spec.blank } : { value: null };
  const out = spec.normalize(text);
  if (out.error) return out;
  return out.value.length > spec.max ? { error: `${field} is too long (${spec.max} characters max).` } : out;
}

const emptyAsNull = (v) => (v === undefined || v === null || v === '' ? null : String(v));

// { field: { from, to } } for every requested field whose stored value
// differs (empty string and NULL both read as "empty").
function diffLeadContact(lead, requested) {
  const changes = {};
  for (const [field, next] of Object.entries(requested)) {
    let current = emptyAsNull(lead[field]);
    // Emails compare normalized (the requested value is trimmed + lowercased)
    // so a legacy mixed-case stored address re-saved unchanged is not a change.
    if (field === 'email' && current !== null) current = current.trim().toLowerCase() || null;
    if (current !== next) changes[field] = { from: current, to: next };
  }
  // An address edit carries all three parts (the card shows the whole new
  // address, and the commit re-asserts all three stored values), even the
  // ones that do not change.
  if (LEAD_ADDRESS_FIELDS.some(f => changes[f])) {
    for (const f of LEAD_ADDRESS_FIELDS) changes[f] = { from: emptyAsNull(lead[f]), to: requested[f] };
  }
  return changes;
}

// The route-pinned diff for a confirmed run: every field must be a contact
// field whose target equals what this call requests, or the pin is refused.
function approvedLeadContactChanges(pinned, requested) {
  if (pinned === undefined || pinned === null) return null;
  if (typeof pinned !== 'object' || Array.isArray(pinned) || Object.keys(pinned).length === 0) {
    return { error: 'Approved changes are malformed. Rebuild the confirmation card.', preview_changed: true };
  }
  const changes = {};
  for (const [field, change] of Object.entries(pinned)) {
    const from = change?.from === undefined || change?.from === null ? null : String(change.from);
    const to = change?.to === undefined || change?.to === null ? null : String(change.to);
    if (!LEAD_CONTACT_FIELDS.includes(field) || !(field in requested) || requested[field] !== to) {
      return { error: 'Approved changes do not match this request. Rebuild the confirmation card.', preview_changed: true };
    }
    changes[field] = { from, to };
  }
  return changes;
}

async function updateLeadContact(input) {
  const requested = {};
  for (const field of LEAD_CONTACT_FIELDS) {
    if (input[field] === undefined) continue;
    const norm = normalizeLeadContactField(field, input[field]);
    if (norm.error) return { error: norm.error };
    requested[field] = norm.value;
  }
  if (Object.keys(requested).length === 0) {
    return { error: 'Nothing to update — pass at least one of first_name, last_name, phone, email, address, city, zip.' };
  }
  if (![0, LEAD_ADDRESS_FIELDS.length].includes(LEAD_ADDRESS_FIELDS.filter(f => f in requested).length)) {
    return { error: ADDRESS_TOGETHER };
  }

  const lead = await resolveLeadForUpdate(input);
  if (!lead) return { error: 'No active lead matches that id or name.' };
  if (lead.error) return lead;

  // Only fields whose stored value actually differs are written (and shown).
  // A confirmed run uses the APPROVED diff the route pinned at proposal
  // (pre-push P1): the route's fingerprint re-check and this executor's own
  // read are two reads, so a write landing between them would otherwise be
  // re-asserted against the newer value and overwritten. The approved
  // "from" values ride into the UPDATE's WHERE instead.
  const approved = input.confirmed === true ? approvedLeadContactChanges(input._approved_changes, requested) : null;
  if (approved?.error) return approved;
  const changes = approved || diffLeadContact(lead, requested);
  const leadName = [lead.first_name, lead.last_name].filter(Boolean).join(' ');
  if (Object.keys(changes).length === 0) {
    return { error: `Lead ${leadName} already has those contact details — nothing to change.` };
  }

  const preview = {
    lead_id: lead.id,
    lead_name: leadName,
    lead_status: lead.status,
    changes,
    ...(lead.customer_id ? { linked_customer_unchanged: true } : {}),
    // The customer link the card was built on; the route pins it and the
    // commit re-asserts it, so a conversion or relink in between refuses.
    _customer_id: lead.customer_id,
    // The lead editor runs no address fan-out: an estimate keeps the address
    // it was drafted with (estimates.address is its own column).
    ...(changes.address ? { estimates_keep_address: true } : {}),
  };

  if (input.confirmed !== true) {
    return {
      preview: true,
      ...preview,
      note: 'PREVIEW ONLY — nothing was saved. Updates the lead record only (a linked customer account, if any, is NOT changed). '
        + 'After the operator approves, this commits via the confirmation card.',
    };
  }

  const updates = { updated_at: new Date() };
  for (const [field, { to }] of Object.entries(changes)) updates[field] = to;
  // A real email change stamps its confirmation time (Codex r1 P1), as the
  // lead editor does: admin-triage's emailDisagreementConfirmed reads
  // email_confirmed_at — not updated_at — as the only proof a customer-less
  // voicemail lead's email-disagreement card was corrected after it was filed.
  if (changes.email) updates.email_confirmed_at = updates.updated_at;

  const updatedRows = await db.transaction(async (trx) => {
    let q = trx('leads').where('id', lead.id).whereNull('deleted_at');
    // The approved customer link (Codex #6099 r11): a lead converted or
    // relinked after the card refuses instead of keeping a stale customer.
    if (input._approved_customer_link === 'none') q = q.whereNull('customer_id');
    else if (input._approved_customer_link) q = q.where('customer_id', input._approved_customer_link);
    // Re-assert every value the card showed as "from" — a concurrent edit
    // matches zero rows instead of being overwritten.
    for (const [field, { from }] of Object.entries(changes)) {
      if (from === null) q = q.where(function () { this.whereNull(field).orWhere(field, ''); });
      else if (field === 'email') q = q.whereRaw('LOWER(TRIM(email)) = ?', [from]);
      else q = q.where(field, from);
    }
    const rows = await q.update(updates, ['id']);
    if (!rows || rows.length === 0) return rows;
    await trx('lead_activities').insert({
      lead_id: lead.id,
      activity_type: 'updated',
      description: `Contact updated: ${Object.keys(changes).join(', ')}`,
      performed_by: 'Intelligence Bar',
      metadata: JSON.stringify(changes),
    });
    return rows;
  });
  if (!updatedRows?.length) {
    return {
      error: 'Lead changed while the update was being applied. Re-check the lead and rebuild the confirmation card.',
      preview_changed: true,
    };
  }

  // Log which fields changed only — the values are contact PII.
  logger.info(`[intelligence-bar:leads] Updated lead ${lead.id} contact: ${Object.keys(changes).join(', ')}`);

  return {
    success: true,
    ...preview,
    updated_fields: Object.keys(changes),
  };
}

async function previewBulkLeadUpdate(input) {
  return bulkUpdateLeads({ ...input, dry_run: true });
}

// A bulk WON keeps the ONE set-based bridge for the batch (500 leads must not
// become 1,000 round trips, codex r35 P2); only the rows that are confirmed
// wizard repeats — quote_wizard with a server duplicate marker, the only
// rows the bridge cannot land — run the shared per-lead settlement (the
// repeat's own bridge inside it is a monotonic no-op). The bridge result is
// the card's warning source, as for every other status.
// Best-effort like the bridges it sits between (codex r37 P2): the statuses
// have committed, so a failed repeat discovery surfaces as the card's
// attribution warning and never fails the tool.
async function settleBulkWon(ids) {
  const funnel = await bridgeLeadsFunnelStage(ids, 'won');
  try {
    const repeats = await db('leads')
      .whereIn('id', ids)
      .where({ lead_type: 'quote_wizard' })
      .whereRaw("extracted_data->>'duplicate_of_lead_id' IS NOT NULL")
      .select('id', 'customer_id');
    for (const row of repeats) await leadAttribution.settleWonFunnelRow(row.id, row.customer_id || null);
  } catch (err) {
    logger.error(`[intelligence-bar:leads] bulk won repeat settlement failed: ${err.message}`);
    return { reason: 'error' };
  }
  return funnel;
}

async function bulkUpdateLeads(input) {
  const { current_status, older_than_days, new_status, lost_reason, dry_run = true, _approved_lead_ids: lead_ids } = input;
  if (!WRITABLE_LEAD_STATUS_SET.has(new_status)) {
    return { error: `Invalid lead status: ${new_status}` };
  }

  if (dry_run) {
    const matching = await matchBulkLeads({ current_status, older_than_days, lead_ids });
    return {
      dry_run: true,
      matches: matching.length,
      matched_ids: matching.map(l => l.id),
      versions: Object.fromEntries(matching.map(lead => [lead.id, lead.version])),
      // Complete identity list for the confirmation card (W0B): the exact-
      // effects disclosure names EVERY pinned lead, not a sample.
      all_names: matching.map(l => `${l.first_name || ''} ${l.last_name || ''}`.trim() || `lead ${l.id}`),
      preview: matching.slice(0, 10).map(l => ({
        name: `${l.first_name} ${l.last_name || ''}`.trim(),
        current_status: l.status,
        last_activity: l.updated_at,
      })),
      action: `Would move ${matching.length} leads from "${current_status}" to "${new_status}"${older_than_days ? ` (older than ${older_than_days} days)` : ''}`,
      note: 'This is a preview. Say "do it" or "execute" to apply the changes.',
    };
  }

  // Execute: ONE guarded UPDATE that re-asserts the full criteria (status,
  // deleted_at, cutoff, pinned ids) in its own WHERE clause — a lead whose
  // status changed between preview and confirm is skipped, never clobbered
  // (codex P1: the old SELECT-ids-then-UPDATE-by-id pair raced). RETURNING
  // yields the ids actually updated, which feed the funnel bridge + activity
  // log, and `updated` reports the real count.
  const updates = { status: new_status, updated_at: new Date() };
  if (lost_reason) updates.lost_reason = lost_reason;

  // W0B exact-set enforcement (codex r5): a card that listed N leads must
  // move ALL N or none. Inside one transaction: lock the still-matching
  // rows, refuse if any pinned lead left current_status, then update the
  // locked set. Non-pinned callers keep the legacy intersect behavior.
  let rows;
  if (input._expect_full_set && Array.isArray(lead_ids) && lead_ids.length) {
    try {
      rows = await db.transaction(async (trx) => {
        const rows = await bulkLeadCriteriaQuery({ current_status, older_than_days, lead_ids })
          .transacting(trx).forUpdate().select('id', trx.raw('updated_at::text as version'));
        if (rows.length !== lead_ids.length || (input._approved_lead_versions
          && rows.some(row => input._approved_lead_versions[row.id] !== row.version))) {
          const err = new Error('bulk_set_changed');
          err.previewChanged = true;
          throw err;
        }
        return trx('leads').whereIn('id', rows.map(r => r.id)).update(updates, ['id']);
      });
    } catch (err) {
      if (err && err.previewChanged) {
        return {
          error: 'One or more of the approved leads changed status after the card was shown — nothing was updated. Ask again for a fresh card.',
          preview_changed: true,
        };
      }
      throw err;
    }
  } else {
    // An unpinned bulk move never takes leads off 'handled' (codex #5477 r18): only a
    // confirmed card, which pins every lead's version above, can.
    if (current_status === 'handled') return { blocked: true, updated: 0, note: "Handled requests move only from a confirmed card (each one's version pinned)." };
    rows = await bulkLeadCriteriaQuery({ current_status, older_than_days, lead_ids })
      .update(updates, ['id']);
  }
  const ids = rows.map(r => r.id);
  if (ids.length === 0) return { blocked: true, updated: 0, note: 'No matching leads found' };

  // Funnel-row mirror for the whole batch — one set-based UPDATE with the
  // same monotonic stage predicate as the single-lead bridge. Conditional
  // on linked rows; an ERROR surfaces as a warning (GH r13 P2). A bulk WON
  // also settles its wizard repeats (settleBulkWon, codex #3834 r34 P1).
  const funnel = new_status === 'won' ? await settleBulkWon(ids) : await bridgeLeadsFunnelStage(ids, new_status);
  const funnelWarning = funnel?.reason === 'error'
    ? "Statuses updated, but mirroring them onto the leads' ad-attribution funnel rows failed — attribution reporting may lag this transition."
    : null;

  // Log activity for each
  const activities = ids.map(id => ({
    lead_id: id,
    activity_type: 'status_change',
    description: `Bulk update: ${current_status} → ${new_status}${lost_reason ? ` (${lost_reason})` : ''}`,
    performed_by: 'Intelligence Bar',
  }));
  // Best-effort, but never a silent Done (GH r11 P2): the contract
  // discloses the per-lead activity-history append, so a failed insert
  // after the committed status changes must surface as a card warning.
  let activityWarning = null;
  await db('lead_activities').insert(activities).catch((err) => {
    logger.error(`[intelligence-bar:leads] Failed to log bulk activities: ${err.message}`);
    activityWarning = `Statuses updated, but the ${ids.length} activity-history entries could not be written — the leads' histories are missing this bulk change.`;
  });

  logger.info(`[intelligence-bar:leads] Bulk updated ${ids.length} leads: ${current_status} → ${new_status}`);

  return {
    success: true,
    updated: ids.length,
    from_status: current_status,
    to_status: new_status,
    // ONE warning key (card renders result.warning only) — combine, never
    // overwrite.
    ...(activityWarning || funnelWarning
      ? { warning: [activityWarning, funnelWarning].filter(Boolean).join(' ') }
      : {}),
  };
}


module.exports = { LEADS_TOOLS, executeLeadsTool, resolveLeadForUpdate, previewBulkLeadUpdate, BULK_LEAD_UPDATE_CAP };
