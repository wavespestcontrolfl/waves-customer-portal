const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { scopeToProspects } = require('../services/lead-statuses');
const leadAttribution = require('../services/lead-attribution');
const agentActivity = require('../services/agent-activity');
const modelSwitchboard = require('../services/model-switchboard');
const hubRead = require('../services/agent-control/hub-read');
const runIndex = require('../services/agent-control/run-index');
const agentRuns = require('../services/agent-control/runs');
const modelDiscovery = require('../services/model-discovery');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const { ibFullAccess } = require('../services/intelligence-bar/ib-access');
const { addETDays, etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');

router.use(adminAuthenticate, requireAdmin);

const AGENTS = [
  {
    id: 'lead_conversion',
    name: 'Lead Conversion Agent',
    shortName: 'Conversion',
    description: 'Speed-to-lead, lead qualification, follow-up, and booking handoffs.',
    primaryUrl: '/admin/leads',
  },
  {
    id: 'seo_geo',
    name: 'SEO/GEO Agent',
    shortName: 'SEO/GEO',
    description: 'Search Console opportunities, content briefs, PR review, and AI visibility work.',
    primaryUrl: '/admin/seo',
  },
  {
    id: 'ads',
    name: 'Ads Agent',
    shortName: 'Ads',
    description: 'Paid search monitoring, budget risk, and campaign optimization.',
    primaryUrl: '/admin/ppc',
  },
  {
    id: 'reviews',
    name: 'Review Agent',
    shortName: 'Reviews',
    description: 'Google review replies, reputation gaps, and review velocity.',
    primaryUrl: '/admin/reviews',
  },
  {
    id: 'website_cro',
    name: 'Website/CRO Agent',
    shortName: 'Website/CRO',
    description: 'Landing-page fixes, CTA improvements, technical SEO, and conversion experiments.',
    primaryUrl: '/admin/seo',
  },
  {
    id: 'dispatch',
    name: 'Dispatch Agent',
    shortName: 'Dispatch',
    description: 'Auto-Dispatch runs, route optimization, and scheduling exceptions.',
    primaryUrl: '/admin/agents?tab=dispatch',
  },
  {
    id: 'pricing',
    name: 'Pricing Agent',
    shortName: 'Pricing',
    description: 'Pricing engine proposals, margin guardrails, and config-change review.',
    primaryUrl: '/admin/pricing-logic',
  },
];

const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const ACTIVE_LEAD_STATUSES = ['new', 'contacted', 'estimate_sent', 'estimate_viewed'];
const CLOSED_LEAD_STATUSES = ['won', 'lost', 'unresponsive', 'disqualified', 'duplicate', 'handled'];
const TASK_LIFECYCLE_STATUSES = new Set(['done', 'dismissed']);
const { DRAFT_REPLY_PREFIX } = require('../services/review-reply/draft-prefix');

async function tableExists(table) {
  return db.schema.hasTable(table).catch(() => false);
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_err) {
    return fallback;
  }
}

function compact(value, max = 160) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trim()}…`;
}

function customerName(row) {
  return [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
}

function firstName(row = {}) {
  const raw = String(row.first_name || row.reviewer_name || '').trim();
  const [first] = raw.split(/\s+/);
  return /^[a-z][a-z'-]{1,24}$/i.test(first || '') ? first : '';
}

// technicians has one `name` column (no first_name / last_name), so reading those
// always fell through to the staff email.
function actorName(req) {
  return req.technician?.name
    || req.technician?.email
    || req.technicianId
    || 'Admin';
}

function dateValue(value) {
  if (!value) return 0;
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : 0;
}

function ageMinutes(value) {
  const startedAt = dateValue(value);
  if (!startedAt) return 0;
  const ms = Date.now() - startedAt;
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms / 60000);
}

function isPastDue(value) {
  return Boolean(value && dateValue(value) <= Date.now());
}

function isMissedCallLead(row) {
  const leadType = String(row.lead_type || '').toLowerCase();
  const duration = row.call_duration_seconds == null ? null : asNumber(row.call_duration_seconds, null);
  return leadType === 'voicemail' || (leadType === 'inbound_call' && (duration === null || duration <= 0));
}

function formatETWallDate(date, hour = 9, minute = 0) {
  const p = etParts(date);
  return parseETDateTime(
    `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  );
}

function followUpDateFromPreset(preset, explicitDate) {
  if (explicitDate) {
    const parsed = parseETDateTime(String(explicitDate));
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }

  if (preset === 'later_today') return new Date(Date.now() + 4 * 60 * 60 * 1000);

  let offset = preset === 'two_days' ? 2 : 1;
  let candidate = addETDays(new Date(), offset);
  while ([0, 6].includes(etParts(candidate).dayOfWeek)) {
    offset += 1;
    candidate = addETDays(new Date(), offset);
  }
  return formatETWallDate(candidate, 9, 0);
}

function leadDraftMessage(lead, taskType) {
  const name = firstName(lead);
  const greeting = `Hi${name ? ` ${name}` : ''}, it's Waves.`;
  const service = compact(lead.service_interest || '', 42);
  const servicePhrase = service ? ` with ${service}` : '';

  if (taskType === 'missed_call_unanswered') {
    return `${greeting} Sorry we missed your call. I can help${servicePhrase}. What is the best time today for a quick call?`;
  }
  if (taskType === 'estimate_viewed_not_booked') {
    return `${greeting} I saw you viewed your estimate. Any questions I can answer, or would you like help getting scheduled?`;
  }
  if (taskType === 'follow_up_due') {
    return `${greeting} Just following up on your${servicePhrase || ' pest control'} request. Can I answer questions or help get you scheduled?`;
  }
  return `${greeting} Thanks for reaching out${servicePhrase ? ` about${servicePhrase.replace(/^ with/, '')}` : ''}. I can help get this moving. What is the best time to talk today?`;
}

function reviewDraftMessage(review) {
  const rating = asNumber(review.star_rating, 0);
  const name = firstName(review);
  const greeting = name ? `Hi ${name},` : 'Hi there,';

  if (rating > 0 && rating <= 3) {
    return `${greeting} thank you for sharing this feedback. I am sorry your experience did not meet expectations. Please call or text us so we can review the visit and make it right. - Waves Pest Control`;
  }
  if (review.review_text) {
    return `${greeting} thank you for the kind review. We appreciate you choosing Waves Pest Control and are glad our team could help. - Waves Pest Control`;
  }
  return `${greeting} thank you for the ${rating || 5}-star review. We appreciate you choosing Waves Pest Control. - Waves Pest Control`;
}

function stableStringify(value) {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function task(input) {
  return {
    id: input.id,
    agentId: input.agentId,
    title: compact(input.title, 120),
    summary: compact(input.summary, 220),
    priority: input.priority || 'medium',
    status: input.status || 'needs_review',
    source: input.source,
    sourceLabel: input.sourceLabel || input.source,
    sourceId: input.sourceId || null,
    createdAt: input.createdAt || null,
    dueAt: input.dueAt || null,
    actionUrl: input.actionUrl,
    actionLabel: input.actionLabel || 'Review',
    impact: input.impact || null,
    confidence: input.confidence ?? null,
    actions: input.actions || [],
    metadata: input.metadata || {},
  };
}

function taskFingerprint(item) {
  return crypto.createHash('sha256')
    .update(stableStringify({
      id: item.id,
      agentId: item.agentId,
      title: item.title,
      summary: item.summary,
      priority: item.priority,
      status: item.status,
      source: item.source,
      sourceId: item.sourceId,
      dueAt: item.dueAt,
      impact: item.impact,
      metadata: item.metadata,
    }))
    .digest('hex')
    .slice(0, 32);
}

function lifecycleActions(item, fingerprint) {
  const actions = [...(item.actions || [])];
  if (!actions.length && item.actionUrl) {
    actions.push({
      type: 'link',
      key: 'open_task',
      label: item.actionLabel || 'Open',
      url: item.actionUrl,
      variant: 'primary',
    });
  }

  // Informational entries (autonomous run ledgers) carry no lifecycle — they
  // are not work awaiting anyone, so no Done/Dismiss mutations (hands-off /
  // exception-based rule: only exceptions surface as actionable).
  if (item.status === 'info') return actions;

  const endpoint = `/admin/agents/tasks/${encodeURIComponent(item.id)}/state`;
  actions.push(
    {
      type: 'mutation',
      key: 'done',
      label: 'Done',
      endpoint,
      method: 'POST',
      body: { status: 'done', fingerprint },
      variant: 'secondary',
    },
    {
      type: 'mutation',
      key: 'dismiss',
      label: 'Dismiss',
      endpoint,
      method: 'POST',
      body: { status: 'dismissed', fingerprint },
      variant: 'ghost',
    }
  );
  return actions;
}

function enrichTask(item) {
  const fingerprint = taskFingerprint(item);
  return {
    ...item,
    fingerprint,
    actions: lifecycleActions(item, fingerprint),
  };
}

async function loadSource(sourceId, label, loader) {
  try {
    const result = await loader();
    return {
      source: {
        id: sourceId,
        label,
        status: result.missing ? 'missing' : 'ok',
        count: result.count ?? (result.tasks || []).length,
        lastActivityAt: result.lastActivityAt || latestDate(result.tasks || []),
      },
      tasks: result.tasks || [],
    };
  } catch (err) {
    logger.warn(`[admin-agents] ${sourceId} source failed: ${err.message}`);
    return {
      source: {
        id: sourceId,
        label,
        status: 'error',
        count: 0,
        error: err.message,
      },
      tasks: [],
    };
  }
}

function latestDate(tasks) {
  return tasks
    .map((item) => item.createdAt || item.dueAt)
    .filter(Boolean)
    .sort((a, b) => dateValue(b) - dateValue(a))[0] || null;
}

function agentForDecision(row) {
  const haystack = `${row.workflow || ''} ${row.agent_name || ''} ${row.entity_type || ''}`.toLowerCase();
  if (/route|dispatch|schedule/.test(haystack)) return 'dispatch';
  if (/price|pricing|margin|quote/.test(haystack)) return 'pricing';
  if (/seo|content|blog|geo|search/.test(haystack)) return 'seo_geo';
  if (/ad|ppc|campaign/.test(haystack)) return 'ads';
  if (/review|reputation/.test(haystack)) return 'reviews';
  return 'lead_conversion';
}

function isWebsiteAction(row) {
  const haystack = `${row.issue_type || ''} ${row.action_type || ''} ${row.summary || ''}`.toLowerCase();
  return /conversion|cta|landing|layout|speed|performance|technical|schema|canonical|404|crawl|index/.test(haystack);
}

async function loadAgentDecisionTasks() {
  if (!(await tableExists('agent_decisions'))) return { missing: true, tasks: [] };
  const rows = await db('agent_decisions')
    .where('status', 'pending_review')
    // Pending house-voice suggestions resolve in the comms composer, not
    // the Agent Review queue — surfacing them here as "needs review" tasks
    // points at a path the review endpoint rejects.
    .whereNot('workflow', require('../services/sms-suggest-mode').SUGGEST_WORKFLOW)
    .select('id', 'workflow', 'agent_name', 'entity_type', 'confidence', 'reasoning_summary', 'recommended_actions', 'safety_flags', 'created_at')
    .orderBy('created_at', 'desc')
    .limit(14);

  return {
    count: rows.length,
    tasks: rows.map((row) => {
      const recommended = parseJson(row.recommended_actions, []);
      const safetyFlags = parseJson(row.safety_flags, []);
      const confidence = row.confidence == null ? null : asNumber(row.confidence, null);
      const priority = safetyFlags.length ? 'high' : confidence != null && confidence < 0.65 ? 'medium' : 'low';
      return task({
        id: `agent_decision:${row.id}`,
        agentId: agentForDecision(row),
        title: `${row.agent_name || 'Agent'} decision needs review`,
        summary: row.reasoning_summary || recommended.slice(0, 3).join(', ') || row.workflow || 'Review pending shadow decision.',
        priority,
        source: 'agent_decisions',
        sourceLabel: 'Agent Review',
        sourceId: row.id,
        createdAt: row.created_at,
        actionUrl: '/admin/agents?tab=decisions',
        actionLabel: 'Open Agent Review',
        confidence,
        impact: safetyFlags.length ? `${safetyFlags.length} safety flag${safetyFlags.length === 1 ? '' : 's'}` : null,
      });
    }),
  };
}

async function loadOperatorInboxTasks() {
  if (!(await tableExists('operator_inbox_items'))) return { missing: true, tasks: [] };
  const rows = await db('operator_inbox_items')
    .where(function openOrDue() {
      this.where('status', 'open')
        .orWhere(function dueSnooze() {
          this.where('status', 'snoozed').where('snoozed_until', '<=', db.fn.now());
        });
    })
    .select('id', 'source', 'channel', 'priority', 'needs_reply', 'at_risk', 'title', 'summary', 'occurred_at', 'created_at', 'metadata')
    .orderBy('occurred_at', 'desc')
    .limit(12);

  return {
    count: rows.length,
    tasks: rows.map((row) => task({
      id: `operator_inbox:${row.id}`,
      agentId: 'lead_conversion',
      title: row.title || `${row.channel || row.source || 'Customer'} item needs attention`,
      summary: row.summary || (row.needs_reply ? 'Customer follow-up is waiting.' : 'Open operator inbox item.'),
      priority: row.at_risk ? 'high' : row.priority || 'medium',
      source: 'operator_inbox_items',
      sourceLabel: 'Operator Inbox',
      sourceId: row.id,
      createdAt: row.occurred_at || row.created_at,
      // metadata is part of the task fingerprint — attach it ONLY for
      // ai_report rows (none can predate the constraint migration), so
      // existing tasks' fingerprints and their handled-state overlays
      // stay stable.
      metadata: row.source === 'ai_report' ? (row.metadata || {}) : undefined,
      actionUrl: '/admin/communications',
      actionLabel: 'Open Inbox',
      impact: row.needs_reply ? 'Needs reply' : null,
    })),
  };
}

async function loadLeadTasks() {
  if (!(await tableExists('leads'))) return { missing: true, tasks: [] };
  const rows = await db('leads')
    .whereNull('deleted_at')
    .where(function activeLeadWork() {
      this.where('status', 'new')
        .orWhere('next_follow_up_at', '<=', db.fn.now())
        .orWhere('status', 'estimate_viewed');
    })
    .whereNotIn('status', CLOSED_LEAD_STATUSES)
    .select(
      'id',
      'first_name',
      'last_name',
      'phone',
      'email',
      'status',
      'lead_type',
      'service_interest',
      'urgency',
      'first_contact_at',
      'next_follow_up_at',
      'created_at',
      'response_time_minutes',
      'call_duration_seconds',
      'estimate_id',
      'customer_id'
    )
    .orderByRaw("CASE WHEN status = 'new' THEN 0 ELSE 1 END")
    .orderBy('first_contact_at', 'desc')
    .limit(20);

  return {
    count: rows.length,
    tasks: rows.map((row) => {
      const name = customerName(row) || 'New lead';
      const phone = row.phone || null;
      const missedCall = isMissedCallLead(row);
      const dueFollowUp = isPastDue(row.next_follow_up_at);
      const speedToLeadMinutes = row.response_time_minutes == null
        ? ageMinutes(row.first_contact_at || row.created_at)
        : null;
      const due = row.next_follow_up_at || row.first_contact_at;
      const taskType = missedCall && row.status === 'new'
        ? 'missed_call_unanswered'
        : row.status === 'new'
          ? 'new_unanswered'
          : row.status === 'estimate_viewed'
            ? 'estimate_viewed_not_booked'
            : 'follow_up_due';
      const actionUrl = phone
        ? `/admin/leads?search=${encodeURIComponent(phone)}`
        : '/admin/leads';
      const actions = [
        (phone || row.customer_id) ? {
          type: 'mutation',
          key: 'create_lead_draft',
          label: 'Create draft',
          endpoint: `/admin/agents/leads/${row.id}/draft-response`,
          method: 'POST',
          body: { taskType },
          variant: 'primary',
        } : null,
        phone ? {
          type: 'link',
          key: 'open_sms',
          label: 'Open SMS',
          url: `/admin/communications?phone=${encodeURIComponent(phone)}&action=sms`,
          variant: 'secondary',
        } : null,
        row.status === 'new' ? {
          type: 'mutation',
          key: 'mark_contacted',
          label: 'Mark contacted',
          endpoint: `/admin/agents/leads/${row.id}/mark-contacted`,
          method: 'POST',
          variant: 'secondary',
        } : null,
        {
          type: 'mutation',
          key: 'schedule_follow_up',
          label: dueFollowUp ? 'Snooze to tomorrow' : 'Follow up tomorrow',
          endpoint: `/admin/agents/leads/${row.id}/schedule-follow-up`,
          method: 'POST',
          body: { preset: 'tomorrow_morning' },
          variant: 'secondary',
        },
        {
          type: 'link',
          key: 'open_lead',
          label: 'Open lead',
          url: actionUrl,
          variant: 'ghost',
        },
      ].filter(Boolean);

      return task({
        id: `lead:${row.id}`,
        agentId: 'lead_conversion',
        title: {
          missed_call_unanswered: `Missed call: ${name}`,
          new_unanswered: `New lead: ${name}`,
          estimate_viewed_not_booked: `Estimate viewed: ${name}`,
          follow_up_due: `Follow up with ${name}`,
        }[taskType],
        summary: [
          row.service_interest,
          phone,
          row.urgency && row.urgency !== 'normal' ? `${row.urgency} urgency` : null,
          row.status === 'new' && speedToLeadMinutes != null ? `${speedToLeadMinutes} min since lead` : null,
          `status: ${row.status}`,
        ].filter(Boolean).join(' · '),
        priority: taskType === 'missed_call_unanswered'
          ? 'critical'
          : row.urgency === 'high' || (row.status === 'new' && speedToLeadMinutes >= 15)
            ? 'high'
            : dueFollowUp || row.status === 'new'
              ? 'high'
              : 'medium',
        source: 'leads',
        sourceLabel: 'Lead Pipeline',
        sourceId: row.id,
        createdAt: row.first_contact_at || row.created_at,
        dueAt: due,
        actionUrl,
        actionLabel: 'Open Leads',
        impact: {
          missed_call_unanswered: 'Missed call',
          new_unanswered: 'Speed-to-lead',
          estimate_viewed_not_booked: 'Viewed estimate',
          follow_up_due: 'Follow-up SLA',
        }[taskType],
        actions,
        metadata: {
          taskType,
          leadId: row.id,
          phone,
          email: row.email || null,
          status: row.status,
          speedToLeadMinutes,
          estimateId: row.estimate_id || null,
          customerId: row.customer_id || null,
        },
      });
    }),
  };
}

async function loadLeadConversionDetails() {
  if (!(await tableExists('leads'))) return { missing: true, metrics: {} };

  const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const since7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const activeRows = await db('leads')
    .whereNull('deleted_at')
    .whereIn('status', ACTIVE_LEAD_STATUSES)
    .select('id', 'status', 'lead_type', 'first_contact_at', 'next_follow_up_at', 'response_time_minutes', 'call_duration_seconds');
  const recentRows = await db('leads')
    .whereNull('deleted_at')
    .where('first_contact_at', '>=', since30)
    .modify(scopeToProspects)
    .select('status', 'response_time_minutes', 'first_contact_at');

  const responded = recentRows.filter((row) => row.response_time_minutes != null);
  const avgResponseMinutes = responded.length
    ? Math.round(responded.reduce((sum, row) => sum + asNumber(row.response_time_minutes), 0) / responded.length)
    : null;

  const metrics = {
    activeLeads: activeRows.length,
    newLeads: activeRows.filter((row) => row.status === 'new').length,
    unanswered: activeRows.filter((row) => row.response_time_minutes == null).length,
    overdueFollowUps: activeRows.filter((row) => isPastDue(row.next_follow_up_at)).length,
    missedCalls: activeRows.filter((row) => row.response_time_minutes == null && isMissedCallLead(row)).length,
    staleSpeedToLead: activeRows.filter((row) => row.status === 'new' && ageMinutes(row.first_contact_at) >= 15).length,
    booked30d: recentRows.filter((row) => row.status === 'won').length,
    avgResponseMinutes,
    agentRuns7d: 0,
    agentQueued7d: 0,
    draftsQueued7d: 0,
  };

  if (await tableExists('lead_agent_responses')) {
    const rows = await db('lead_agent_responses')
      .select('action_taken')
      .where('created_at', '>=', since7);
    metrics.agentRuns7d = rows.length;
    metrics.agentQueued7d = rows.filter((row) => /queued|review/i.test(row.action_taken || '')).length;
  }

  if (await tableExists('lead_activities')) {
    const draftRows = await db('lead_activities')
      .where('activity_type', 'draft_queued')
      .where('created_at', '>=', since7)
      .count('* as count')
      .first();
    metrics.draftsQueued7d = asNumber(draftRows?.count);
  }

  return {
    missing: false,
    metrics,
  };
}

async function loadContentReviewTasks() {
  if (!(await tableExists('opportunity_queue'))) return { missing: true, tasks: [] };
  const rows = await db('opportunity_queue')
    .where('status', 'pending_review')
    .select('id', 'action_type', 'bucket', 'query', 'page_url', 'service', 'city', 'score', 'skip_reason', 'updated_at', 'mined_at')
    .orderBy('score', 'desc')
    .limit(12);

  return {
    count: rows.length,
    tasks: rows.map((row) => task({
      id: `content_review:${row.id}`,
      agentId: 'seo_geo',
      title: `${labelize(row.action_type)} awaiting review`,
      summary: compact([row.query || row.page_url, row.city, row.service, row.skip_reason].filter(Boolean).join(' · '), 220),
      priority: asNumber(row.score) >= 75 ? 'high' : 'medium',
      source: 'opportunity_queue',
      sourceLabel: 'Content Engine',
      sourceId: row.id,
      createdAt: row.updated_at || row.mined_at,
      actionUrl: '/admin/content-engine',
      actionLabel: 'Open Content Engine',
      impact: row.score != null ? `score ${row.score}` : row.bucket,
    })),
  };
}

async function loadSeoActionTasks() {
  if (!(await tableExists('seo_actions'))) return { missing: true, tasks: [] };
  const rows = await db('seo_actions')
    .where({ status: 'open', approval_status: 'pending' })
    .select('id', 'url', 'domain', 'issue_type', 'action_type', 'summary', 'priority_score', 'impact_score', 'effort_score', 'created_at')
    .orderBy('priority_score', 'desc')
    .limit(14);

  return {
    count: rows.length,
    tasks: rows.map((row) => {
      const agentId = isWebsiteAction(row) ? 'website_cro' : 'seo_geo';
      return task({
        id: `seo_action:${row.id}`,
        agentId,
        title: row.summary || `${labelize(row.action_type)} for ${row.domain || 'site'}`,
        summary: [row.issue_type && labelize(row.issue_type), row.url].filter(Boolean).join(' · '),
        priority: asNumber(row.priority_score) >= 80 ? 'high' : 'medium',
        source: 'seo_actions',
        sourceLabel: 'SEO Actions',
        sourceId: row.id,
        createdAt: row.created_at,
        actionUrl: '/admin/seo',
        actionLabel: agentId === 'website_cro' ? 'Open SEO/CRO' : 'Open SEO',
        impact: row.impact_score != null ? `impact ${row.impact_score}` : `priority ${row.priority_score || 0}`,
      });
    }),
  };
}

async function loadAdTasks() {
  if (!(await tableExists('ad_campaigns'))) return { missing: true, tasks: [] };
  if (!(await tableExists('ad_performance_daily'))) return { missing: true, tasks: [] };

  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const campaigns = await db('ad_campaigns')
    .where('status', 'active')
    .select('id', 'campaign_name', 'campaign_type', 'target_area', 'service_category', 'budget_mode', 'daily_budget_current', 'created_at')
    .orderBy('campaign_name')
    .limit(100);
  const campaignIds = campaigns.map((row) => row.id);
  if (!campaignIds.length) return { count: 0, tasks: [] };

  const perf = await db('ad_performance_daily')
    .whereIn('campaign_id', campaignIds)
    .where('date', '>=', since)
    .select('campaign_id')
    .sum('cost as cost')
    .sum('conversions as conversions')
    .sum('conversion_value as conversion_value')
    .groupBy('campaign_id');

  const perfByCampaign = new Map(perf.map((row) => [row.campaign_id, row]));
  const rows = campaigns
    .map((campaign) => {
      const p = perfByCampaign.get(campaign.id) || {};
      const cost = asNumber(p.cost);
      const conversions = asNumber(p.conversions);
      const value = asNumber(p.conversion_value);
      const roas = cost > 0 ? value / cost : null;
      return { ...campaign, cost, conversions, value, roas };
    })
    .filter((row) => (row.cost >= 50 && row.conversions < 1) || (row.cost >= 75 && row.roas != null && row.roas < 1.5))
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 10);

  return {
    count: rows.length,
    tasks: rows.map((row) => task({
      id: `ad_campaign:${row.id}`,
      agentId: 'ads',
      title: `Review spend: ${row.campaign_name}`,
      summary: [
        row.campaign_type,
        row.target_area,
        `$${Math.round(row.cost)} spent in 7d`,
        `${Math.round(row.conversions)} conv`,
      ].filter(Boolean).join(' · '),
      priority: row.cost >= 100 && row.conversions < 1 ? 'high' : 'medium',
      source: 'ad_campaigns',
      sourceLabel: 'PPC',
      sourceId: row.id,
      createdAt: row.created_at,
      actionUrl: '/admin/ppc',
      actionLabel: 'Open PPC',
      impact: row.roas != null ? `${row.roas.toFixed(1)}x ROAS` : 'No conversions',
    })),
  };
}

async function loadReviewTasks() {
  if (!(await tableExists('google_reviews'))) return { missing: true, tasks: [] };
  const rows = await db('google_reviews')
    .where('reviewer_name', '!=', '_stats')
    // A review Google removed (missing_since stamped) can't be replied to —
    // presenting it as a task would loop forever as "Refresh draft" while
    // the Reviews page keeps submission disabled.
    .whereNull('missing_since')
    .where(function needsReply() {
      this.whereNull('review_reply').orWhere('review_reply', 'like', '[DRAFT]%');
    })
    .select('id', 'reviewer_name', 'star_rating', 'review_text', 'review_reply', 'review_created_at', 'created_at')
    .orderBy('review_created_at', 'desc')
    .limit(12);

  return {
    count: rows.length,
    tasks: rows.map((row) => {
      const hasDraft = String(row.review_reply || '').trim().startsWith(DRAFT_REPLY_PREFIX);
      return task({
        id: `google_review:${row.id}`,
        agentId: 'reviews',
        title: `Reply to ${row.reviewer_name || 'Google review'}`,
        summary: compact(row.review_text || `${row.star_rating || '?'} star review`, 180),
        priority: asNumber(row.star_rating, 5) <= 3 ? 'high' : 'medium',
        source: 'google_reviews',
        sourceLabel: 'Google Reviews',
        sourceId: row.id,
        createdAt: row.review_created_at || row.created_at,
        actionUrl: '/admin/reviews',
        actionLabel: 'Open Reviews',
        impact: row.star_rating ? `${row.star_rating} star` : null,
        actions: [
          {
            type: 'mutation',
            key: 'create_review_draft',
            label: hasDraft ? 'Refresh draft' : 'Create draft',
            endpoint: `/admin/agents/reviews/${row.id}/draft-response`,
            method: 'POST',
            variant: 'primary',
          },
          {
            type: 'link',
            key: 'open_reviews',
            label: 'Open Reviews',
            url: '/admin/reviews',
            variant: 'secondary',
          },
        ],
        metadata: {
          reviewId: row.id,
          hasDraft,
        },
      });
    }),
  };
}

// ROUTE-TIERS is fully autonomous — there is NO approval flow, so the dispatch
// card reads the nightly planner-run LEDGER (route_optimization_planner_runs)
// as READ-ONLY informational entries: what ran, what it applied/skipped, and
// where to look (the dispatch board). No mutation actions on purpose.
async function loadPlannerRunTasks() {
  if (!(await tableExists('route_optimization_planner_runs'))) return { missing: true, tasks: [] };
  const rows = await db('route_optimization_planner_runs')
    .where('created_at', '>=', addETDays(new Date(), -7))
    // Planner RUNS only. Every ordinary schedule mutation also writes a
    // zero-apply `schedule_quality_change` measurement snapshot to this
    // ledger (scheduling/quality-after-change.js, dark behind
    // GATE_SCHEDULE_QUALITY_MEASUREMENTS); three daytime edits would
    // otherwise push last night's failed or lock-skipped route_tiers_nightly
    // row — the exception this card exists to surface — out of the
    // newest-three read (codex #4295 r6 P2).
    .whereNot('run_type', 'schedule_quality_change')
    .select('id', 'run_type', 'status', 'start_date', 'end_date', 'applied_count', 'skipped_count', 'failed_count', 'result', 'created_at')
    .orderBy('created_at', 'desc')
    .limit(3);

  return {
    count: rows.length,
    tasks: rows.map((row) => {
      const result = parseJson(row.result, {});
      const savedMeters = Array.isArray(result.reorders)
        ? result.reorders.reduce((sum, r) => sum + asNumber(r.saved_meters), 0)
        : 0;
      const savedMiles = savedMeters / 1609.344;
      const dayMoves = asNumber(result?.auto_dispatch?.run?.changed);
      // ET calendar day, not UTC — an evening ET run must not label tomorrow.
      const dateLabel = row.created_at ? etDateString(new Date(row.created_at)) : '';
      // The nightly ledger row carries BOTH passes: the paired 4:10 day-move
      // run rides in result.auto_dispatch.run. A degraded/failed day-move
      // pass must surface as an exception even when the 4:20 reorder itself
      // was healthy (codex GitHub round P2).
      const adStatus = result?.auto_dispatch?.run?.status;
      // result.auto_dispatch.error = the summary READ failed (codex GitHub
      // round P2): the paired day-move pass could not be audited at all,
      // which must surface as an exception, not render as a healthy night.
      const failedRun = asNumber(row.failed_count) > 0 || row.status === 'failed'
        || adStatus === 'failed' || adStatus === 'completed_with_errors'
        || result?.auto_dispatch?.error != null;
      // A 'skipped' row is a TICK that never ran (writer lock still held at
      // 4:20 — see recordSkippedTick). Its zero counts are not "0 problems";
      // the night had NO reorder pass at all, which must read as an
      // exception, not as a quiet healthy run (codex GitHub round P2).
      const skippedTick = row.run_type === 'route_tiers_nightly' && row.status === 'skipped';
      return task({
        id: `planner_run:${row.id}`,
        agentId: 'dispatch',
        title: `Route run ${dateLabel}${row.run_type === 'route_tiers_nightly' ? ' (route tiers)' : ''}`,
        summary: skippedTick
          ? `Nightly reorder did not run (${result.skip_reason || 'tick skipped'}) — no routes touched`
          : `${row.applied_count || 0} reorders applied · ${row.skipped_count || 0} skipped · ${dayMoves} day-moves · ${savedMiles.toFixed(1)} mi saved`,
        priority: failedRun || skippedTick ? 'high' : 'low',
        // Informational, not review work: a healthy autonomous run is nobody's
        // task. Failed runs and never-ran ticks surface as exceptions
        // (needs_review) — hands-off, exception-based.
        status: failedRun || skippedTick ? 'needs_review' : 'info',
        source: 'route_optimization_planner_runs',
        sourceLabel: 'Route Planner',
        sourceId: row.id,
        createdAt: row.created_at,
        actionUrl: '/admin/dispatch',
        actionLabel: 'Open Dispatch',
        impact: row.status === 'failed' ? 'Run failed' : skippedTick ? 'Reorder tick skipped' : savedMiles > 0 ? `${savedMiles.toFixed(1)} mi saved` : 'Informational',
      });
    }),
  };
}

// Day-move runs have their own ledger: their visibility must not depend on
// the separately gated reorder pass creating a planner row later that night.
async function loadAutoDispatchTasks() {
  if (!(await tableExists('auto_dispatch_runs'))) return { missing: true, tasks: [] };
  const rows = await db('auto_dispatch_runs')
    .where('started_at', '>=', addETDays(new Date(), -7))
    .orderBy('started_at', 'desc')
    .limit(3);
  return {
    tasks: rows.map((row) => {
      const failed = row.status === 'failed' || row.status === 'completed_with_errors';
      return task({
        id: `auto_dispatch_run:${row.id}`,
        agentId: 'dispatch',
        title: `Auto-Dispatch ${row.mode === 'apply' ? 'apply' : 'dry-run'} · ${row.status.replace(/_/g, ' ')}`,
        summary: `${row.total_evaluated || 0} evaluated · ${row.total_changed || 0} changed · ${row.total_recommended || 0} recommended · ${row.total_failed || 0} failed`,
        priority: failed ? 'high' : 'low',
        status: failed ? 'needs_review' : 'info',
        source: 'auto_dispatch_runs',
        sourceLabel: 'Auto-Dispatch',
        sourceId: row.id,
        createdAt: row.started_at,
        actionUrl: `/admin/agents?tab=dispatch&run=${encodeURIComponent(row.id)}`,
        actionLabel: 'Open run',
        impact: failed ? 'Run needs attention' : 'Informational',
      });
    }),
  };
}

async function loadPricingProposalTasks() {
  if (!(await tableExists('pricing_engine_proposals'))) return { missing: true, tasks: [] };
  const rows = await db('pricing_engine_proposals')
    .where('status', 'pending')
    .select('id', 'trigger_source', 'config_key', 'current_value', 'proposed_value', 'pct_change', 'created_at')
    .orderBy('created_at', 'desc')
    .limit(10);

  return {
    count: rows.length,
    tasks: rows.map((row) => task({
      id: `pricing_proposal:${row.id}`,
      agentId: 'pricing',
      title: `Pricing change: ${row.config_key}`,
      summary: `${row.current_value ?? 'unset'} → ${row.proposed_value}${row.trigger_source ? ` · ${row.trigger_source}` : ''}`,
      priority: Math.abs(asNumber(row.pct_change)) >= 15 ? 'high' : 'medium',
      source: 'pricing_engine_proposals',
      sourceLabel: 'Pricing Proposals',
      sourceId: String(row.id),
      createdAt: row.created_at,
      actionUrl: '/admin/pricing-logic',
      actionLabel: 'Open Pricing',
      impact: row.pct_change != null ? `${Number(row.pct_change).toFixed(1)}% change` : null,
    })),
  };
}

function labelize(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function buildAgents(tasks, sources) {
  return AGENTS.map((agent) => {
    const agentTasks = tasks.filter((item) => item.agentId === agent.id);
    // status 'info' = non-actionable activity (autonomous run ledgers) — it
    // renders in the feed but must never count as open/approval workload.
    const actionable = agentTasks.filter((item) => item.status !== 'info');
    const critical = actionable.filter((item) => item.priority === 'critical').length;
    const high = actionable.filter((item) => item.priority === 'high').length;
    const needsApproval = actionable.filter((item) => ['needs_review', 'approval'].includes(item.status)).length;
    const erroredSource = sources.find((source) => source.status === 'error' && sourceAgentHint(source.id) === agent.id);
    const status = erroredSource
      ? 'blocked'
      : critical || high
        ? 'needs_review'
        : needsApproval
          ? 'active'
          : 'idle';

    return {
      ...agent,
      status,
      openTasks: actionable.length,
      // Every loaded task of this agent, info rows included — the same unit as
      // feed rows, so the feed can say how many of them its window shows.
      totalTasks: agentTasks.length,
      needsApproval,
      highPriority: critical + high,
      lastActivityAt: latestDate(agentTasks),
      headline: headlineForAgent(agent, actionable, status),
    };
  });
}

function sourceAgentHint(sourceId) {
  if (['agent_decisions', 'operator_inbox_items', 'leads'].includes(sourceId)) return 'lead_conversion';
  if (['opportunity_queue', 'seo_actions'].includes(sourceId)) return 'seo_geo';
  if (sourceId === 'ad_campaigns') return 'ads';
  if (sourceId === 'google_reviews') return 'reviews';
  if (['route_optimization_planner_runs', 'auto_dispatch_runs'].includes(sourceId)) return 'dispatch';
  if (sourceId === 'pricing_engine_proposals') return 'pricing';
  return null;
}

function headlineForAgent(agent, tasks, status) {
  if (status === 'blocked') return 'Source error';
  if (!tasks.length) return 'No open work';
  const high = tasks.filter((item) => item.priority === 'critical' || item.priority === 'high').length;
  if (high) return `${high} high-priority item${high === 1 ? '' : 's'}`;
  return `${tasks.length} open item${tasks.length === 1 ? '' : 's'}`;
}

async function loadOverviewSources() {
  return Promise.all([
    loadSource('agent_decisions', 'Agent Review', loadAgentDecisionTasks),
    loadSource('operator_inbox_items', 'Operator Inbox', loadOperatorInboxTasks),
    loadSource('leads', 'Lead Pipeline', loadLeadTasks),
    loadSource('opportunity_queue', 'Content Engine', loadContentReviewTasks),
    loadSource('seo_actions', 'SEO Actions', loadSeoActionTasks),
    loadSource('ad_campaigns', 'PPC', loadAdTasks),
    loadSource('google_reviews', 'Google Reviews', loadReviewTasks),
    loadSource('route_optimization_planner_runs', 'Route Planner', loadPlannerRunTasks),
    loadSource('auto_dispatch_runs', 'Auto-Dispatch', loadAutoDispatchTasks),
    loadSource('pricing_engine_proposals', 'Pricing Proposals', loadPricingProposalTasks),
  ]);
}

function sortTasks(tasks) {
  return tasks.sort((a, b) => {
    const priorityDelta = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
    if (priorityDelta !== 0) return priorityDelta;
    return dateValue(b.createdAt || b.dueAt) - dateValue(a.createdAt || a.dueAt);
  });
}

async function applyTaskStates(tasks) {
  const enriched = tasks.map(enrichTask);
  if (!enriched.length || !(await tableExists('agent_ops_task_states'))) {
    return { tasks: enriched, hiddenCount: 0 };
  }

  const rows = await db('agent_ops_task_states')
    .whereIn('task_id', [...new Set(enriched.map((item) => item.id))])
    .whereIn('fingerprint', [...new Set(enriched.map((item) => item.fingerprint))])
    .whereIn('status', [...TASK_LIFECYCLE_STATUSES])
    .select('task_id', 'fingerprint', 'status');
  const handled = new Set(rows.map((row) => `${row.task_id}:${row.fingerprint}`));
  const visible = enriched.filter((item) => !handled.has(`${item.id}:${item.fingerprint}`));
  return { tasks: visible, hiddenCount: enriched.length - visible.length };
}

async function loadCurrentGeneratedTask(taskId) {
  const loaded = await loadOverviewSources();
  const current = loaded
    .flatMap((item) => item.tasks)
    .find((item) => item.id === taskId);
  return current ? enrichTask(current) : null;
}

function uuidOrNull(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''))
    ? value
    : null;
}

// Activity feed (GATE_AGENT_ACTIVITY). ?hours=24|168 window; gate off →
// { available: false }. Read-only; see server/services/agent-activity.js.
// ?focus=<notification id> (the bell's deep link, admin-alerts-brevity
// scope): loads that ONE ops_digest row regardless of its read state or
// age, so an older read ACT/REVIEW row (already dropped from the pinned
// set, its full report now living only in `detail`) is still reachable —
// an invalid/non-UUID value is silently ignored rather than erroring.
router.get('/activity', async (req, res, next) => {
  try {
    const feed = await agentActivity.getActivity({ windowHours: req.query.hours, focus: uuidOrNull(req.query.focus), fullAccess: ibFullAccess(req) });
    res.json(feed);
  } catch (err) {
    next(err);
  }
});

// Models tab: every AI lane resolved against the live registry
// (config/models.js + the per-lane env pins), plus the model catalog the
// picker may offer. Read-only — the switch itself is a Railway env change the
// client composes; nothing here writes. See services/model-switchboard.js.
router.get('/models', (_req, res) => {
  res.json(modelSwitchboard.getSwitchboard());
});

// Live model search across the providers' list endpoints (cached 10 min) so a
// model released today is pickable without a deploy. ?q=fable 5.1
// &providers=anthropic,openai&cap=text|vision. Read-only, no tokens spent.
router.get('/models/search', async (req, res, next) => {
  try {
    const providers = String(req.query.providers || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cap = String(req.query.cap || 'text');
    const out = await modelDiscovery.search(String(req.query.q || '').slice(0, 80), { ...(providers.length ? { providers } : {}), cap });
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// Entitlement check for a searched id before the composer offers its env
// line: the provider's retrieve endpoint (no tokens). Nothing is written.
router.post('/models/probe', async (req, res, next) => {
  try {
    const { provider, id } = req.body || {};
    res.json(await modelDiscovery.probe(String(provider || ''), String(id || '')));
  } catch (err) {
    next(err);
  }
});

// ── Ops queue (GATE_ADMIN_OPS_QUEUE) — read-only, admin-only (router-level
// requireAdmin).
function opsQueueGateOn() {
  const { gateEnvValue } = require('../config/feature-gates');
  return gateEnvValue('GATE_ADMIN_OPS_QUEUE') === true;
}

// Hub probe: one read that tells the Agents hub which gated surfaces exist
// (so a dark gate renders nothing new) and the product areas its area strip
// filters by. Feature flags land as their server layers ship — ledger, runs,
// cost and verification are the agent-control phases; queue is the existing
// ops-queue gate. Cheap by design: no ledger read, no DB.
router.get('/control/hub', (_req, res) => {
  res.json({
    features: {
      queue: opsQueueGateOn(), ledger: hubRead.readGateOn(), runs: agentRuns.runGateOn(), cost: require('../config/feature-gates').llmCostTrackingLive(), verification: false,
      // GATE_TYPED_DECISIONS: the Typed review tab exists only while the lane is live.
      typed: require('../config/feature-gates').typedDecisionsLive(),
      // GATE_DATA_HYGIENE_UI: the Hygiene review tab exists only while the gate is on.
      hygiene: require('../config/feature-gates').isEnabled('dataHygieneReviewUi') === true,
    },
    areas: modelSwitchboard.AREAS,
  });
});

// Control center reads (GATE_AGENT_CONTROL_READ; off → 404 like /queue so a
// dark gate is indistinguishable from an unshipped route). Both read the
// call ledger through services/agent-control/hub-read.js; a bad
// ?window / ?area / ?status is a 400 from the service.
router.get('/control/areas', async (req, res, next) => {
  try {
    if (!hubRead.readGateOn()) return res.status(404).json({ error: 'Not found' });
    return res.json(await hubRead.readAreas({ window: req.query.window || undefined }));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

router.get('/control/lanes', async (req, res, next) => {
  try {
    if (!hubRead.readGateOn()) return res.status(404).json({ error: 'Not found' });
    return res.json(await hubRead.readLanes({
      area: req.query.area || null,
      window: req.query.window || undefined,
      status: req.query.status || undefined,
    }));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

// Runs (S3): every run ledger — the canonical agent_runs family plus the
// legacy ledgers projected through services/agent-control/sources — behind
// the same read gate as the other control reads (404 while off). The hub
// probe's features.runs says whether canonical rows are being WRITTEN
// (GATE_AGENT_RUNS); the reads work on legacy rows alone.
router.get('/control/runs', async (req, res, next) => {
  try {
    if (!hubRead.readGateOn()) return res.status(404).json({ error: 'Not found' });
    return res.json(await runIndex.listRuns({
      lane: req.query.lane || null,
      area: req.query.area || null,
      status: req.query.status || undefined,
      window: req.query.window || undefined,
      cursor: req.query.cursor || null,
      limit: req.query.limit || undefined,
    }));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

router.get('/control/runs/:source/:id', async (req, res, next) => {
  try {
    if (!hubRead.readGateOn()) return res.status(404).json({ error: 'Not found' });
    const detail = await runIndex.getRun(req.params.source, req.params.id);
    if (!detail) return res.status(404).json({ error: 'Run not found' });
    return res.json(detail);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

router.get('/queue', async (_req, res, next) => {
  try {
    if (!opsQueueGateOn()) return res.status(404).json({ error: 'Not found' });
    const { getOpsQueue } = require('../services/ops-queue');
    return res.json(await getOpsQueue());
  } catch (err) { return next(err); }
});

const OVERVIEW_FEED_LIMIT = 80;

router.get('/overview', async (_req, res, next) => {
  try {
    // Lead details are optional enrichment: a failed read degrades that panel
    // only, never the whole Overview.
    const [loaded, leadConversion] = await Promise.all([
      loadOverviewSources(),
      loadLeadConversionDetails().catch((err) => {
        logger.warn(`[admin-agents] lead conversion details failed: ${err.message}`);
        return { unavailable: true, metrics: {} };
      }),
    ]);

    const sources = loaded.map((item) => item.source);
    // Every source loader is bounded on its own, so this list is "what the
    // sources loaded". KPIs and agent statuses use all of it; only the feed
    // below is cut to the top OVERVIEW_FEED_LIMIT.
    const stateApplied = await applyTaskStates(sortTasks(loaded.flatMap((item) => item.tasks)));
    const allTasks = sortTasks(stateApplied.tasks);
    const tasks = allTasks.slice(0, OVERVIEW_FEED_LIMIT);

    const agents = buildAgents(allTasks, sources);
    res.json({
      generatedAt: new Date().toISOString(),
      summary: {
        agents: agents.length,
        activeAgents: agents.filter((agent) => agent.status !== 'idle').length,
        blockedAgents: agents.filter((agent) => agent.status === 'blocked').length,
        // 'info' items are activity, not workload — excluded from open/approval
        // counts (they still render in the task feed itself).
        openTasks: allTasks.filter((item) => item.status !== 'info').length,
        hiddenTasks: stateApplied.hiddenCount,
        needsApproval: allTasks.filter((item) => ['needs_review', 'approval'].includes(item.status)).length,
        highPriority: allTasks.filter((item) => item.status !== 'info' && (item.priority === 'critical' || item.priority === 'high')).length,
        shownTasks: tasks.length,
        totalTasks: allTasks.length,
        truncated: allTasks.length > tasks.length,
      },
      agents,
      tasks,
      sources,
      agentDetails: {
        lead_conversion: leadConversion,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/tasks/:taskId/state', async (req, res, next) => {
  try {
    if (!(await tableExists('agent_ops_task_states'))) {
      return res.status(503).json({ error: 'Agent Ops task state table is not migrated yet' });
    }

    const status = String(req.body?.status || '').trim();
    if (!TASK_LIFECYCLE_STATUSES.has(status)) {
      return res.status(400).json({ error: "status must be 'done' or 'dismissed'" });
    }

    const current = await loadCurrentGeneratedTask(req.params.taskId);
    if (!current) return res.status(404).json({ error: 'Task is no longer active' });

    const requestedFingerprint = String(req.body?.fingerprint || '').trim();
    if (requestedFingerprint && requestedFingerprint !== current.fingerprint) {
      return res.status(409).json({ error: 'Task changed since the page loaded. Refresh Agent Ops and review it again.' });
    }

    const now = new Date();
    const snapshot = {
      id: current.id,
      fingerprint: current.fingerprint,
      agentId: current.agentId,
      title: current.title,
      summary: current.summary,
      priority: current.priority,
      status: current.status,
      source: current.source,
      sourceId: current.sourceId,
      createdAt: current.createdAt,
      dueAt: current.dueAt,
      impact: current.impact,
      metadata: current.metadata || {},
    };

    const [state] = await db('agent_ops_task_states')
      .insert({
        task_id: current.id,
        fingerprint: current.fingerprint,
        status,
        agent_id: current.agentId,
        source: current.source,
        source_id: current.sourceId == null ? null : String(current.sourceId),
        title: current.title,
        note: compact(req.body?.note || '', 500) || null,
        handled_by: actorName(req),
        handled_by_technician_id: uuidOrNull(req.technicianId),
        handled_at: now,
        snapshot: JSON.stringify(snapshot),
        created_at: now,
        updated_at: now,
      })
      .onConflict(['task_id', 'fingerprint'])
      .merge({
        status,
        note: compact(req.body?.note || '', 500) || null,
        handled_by: actorName(req),
        handled_by_technician_id: uuidOrNull(req.technicianId),
        handled_at: now,
        snapshot: JSON.stringify(snapshot),
        updated_at: now,
      })
      .returning('*');

    // Closing an operator-inbox task also closes the underlying row — the
    // state overlay only hides it, so a forever-'open' row would permanently
    // occupy the loader's 12-row window and crowd out newer items.
    if (current.source === 'operator_inbox_items' && current.sourceId) {
      try {
        if (await tableExists('operator_inbox_items')) {
          const [closedInbox] = await db('operator_inbox_items')
            .where({ id: String(current.sourceId) })
            .update({
              status: status === 'done' ? 'resolved' : 'dismissed',
              [status === 'done' ? 'resolved_at' : 'dismissed_at']: now,
              acted_by: uuidOrNull(req.technicianId),
              last_action_at: now,
              updated_at: now,
            })
            .returning(['source', 'source_id']);
          // An ai_report mirror points at its durable ai_escalations row —
          // resolve that too, or handled reports keep counting as pending in
          // the escalation queue and stats.
          if (closedInbox?.source === 'ai_report' && closedInbox.source_id
            && await tableExists('ai_escalations')) {
            await db('ai_escalations')
              .where({ id: closedInbox.source_id })
              .update({
                status: status === 'done' ? 'resolved' : 'dismissed',
                resolution_notes: `Closed from Agent Ops by ${actorName(req)}`,
                updated_at: now,
              });
          }
        }
      } catch (err) {
        logger.warn(`[admin-agents] operator inbox close failed for ${current.sourceId}: ${err.message}`);
      }
    }

    res.json({ state, task: current });
  } catch (err) {
    next(err);
  }
});

router.post('/leads/:id/mark-contacted', async (req, res, next) => {
  try {
    if (!(await tableExists('leads'))) return res.status(404).json({ error: 'Lead pipeline is not available' });

    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (CLOSED_LEAD_STATUSES.includes(lead.status)) {
      return res.status(409).json({ error: 'Closed leads cannot be marked contacted from Agent Ops' });
    }

    // Conditional on the lead STILL being open (codex #5477 r9-r12): a booking may
    // have closed it as 'handled' (or staff closed it) since the read above.
    const [updated] = await db('leads').where('id', req.params.id)
      .whereNotIn('status', CLOSED_LEAD_STATUSES)
      .update({
        status: lead.status === 'new' ? 'contacted' : lead.status,
        next_follow_up_at: null,
        updated_at: new Date(),
      }).returning('*');
    if (!updated) return res.status(409).json({ error: 'Closed leads cannot be marked contacted from Agent Ops' });

    if (lead.response_time_minutes == null) await leadAttribution.logFirstResponse(req.params.id);

    await db('lead_activities').insert({
      lead_id: req.params.id,
      activity_type: 'contacted',
      description: 'Marked contacted from Agent Ops.',
      performed_by: actorName(req),
      metadata: JSON.stringify({ source: 'agent_ops', prior_status: lead.status }),
    }).catch(() => {});

    const responseLead = await db('leads').where('id', req.params.id).first();
    res.json({ lead: responseLead || updated, action: 'mark_contacted' });
  } catch (err) {
    next(err);
  }
});

router.post('/leads/:id/schedule-follow-up', async (req, res, next) => {
  try {
    if (!(await tableExists('leads'))) return res.status(404).json({ error: 'Lead pipeline is not available' });

    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (CLOSED_LEAD_STATUSES.includes(lead.status)) {
      return res.status(409).json({ error: 'Closed leads cannot be scheduled from Agent Ops' });
    }

    const followUpAt = followUpDateFromPreset(req.body?.preset || 'tomorrow_morning', req.body?.followUpAt);
    if (!followUpAt || Number.isNaN(followUpAt.getTime())) {
      return res.status(400).json({ error: 'Invalid follow-up date' });
    }

    const [updated] = await db('leads').where('id', req.params.id)
      .whereNotIn('status', CLOSED_LEAD_STATUSES) // still open at the write (see mark-contacted)
      .update({
        next_follow_up_at: followUpAt,
        follow_up_count: db.raw('COALESCE(follow_up_count, 0) + 1'),
        last_follow_up_at: new Date(),
        updated_at: new Date(),
      }).returning('*');
    if (!updated) return res.status(409).json({ error: 'Closed leads cannot be scheduled from Agent Ops' });

    await db('lead_activities').insert({
      lead_id: req.params.id,
      activity_type: 'callback_scheduled',
      description: `Agent Ops follow-up scheduled for ${followUpAt.toLocaleString('en-US', { timeZone: 'America/New_York' })}.`,
      performed_by: actorName(req),
      metadata: JSON.stringify({
        source: 'agent_ops',
        preset: req.body?.preset || 'tomorrow_morning',
        follow_up_at: followUpAt.toISOString(),
        notes: req.body?.notes || null,
      }),
    }).catch(() => {});

    res.json({ lead: updated, action: 'schedule_follow_up', followUpAt: followUpAt.toISOString() });
  } catch (err) {
    next(err);
  }
});

router.post('/leads/:id/draft-response', async (req, res, next) => {
  try {
    if (!(await tableExists('leads'))) return res.status(404).json({ error: 'Lead pipeline is not available' });
    if (!(await tableExists('message_drafts'))) return res.status(404).json({ error: 'Message draft queue is not available' });

    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (CLOSED_LEAD_STATUSES.includes(lead.status)) {
      return res.status(409).json({ error: 'Closed leads cannot have Agent Ops drafts created' });
    }

    const customer = lead.customer_id
      ? await db('customers').where({ id: lead.customer_id }).select('id', 'first_name', 'last_name', 'phone').first().catch(() => null)
      : null;
    const recipientPhone = lead.phone || customer?.phone || null;
    if (!recipientPhone) {
      return res.status(409).json({ error: 'Lead needs a phone number before Agent Ops can create an SMS draft' });
    }

    const draftLead = {
      ...lead,
      phone: recipientPhone,
      first_name: lead.first_name || customer?.first_name || null,
      last_name: lead.last_name || customer?.last_name || null,
    };
    const taskType = String(req.body?.taskType || '').trim() || (
      isMissedCallLead(lead) && lead.status === 'new'
        ? 'missed_call_unanswered'
        : lead.status === 'estimate_viewed'
          ? 'estimate_viewed_not_booked'
          : isPastDue(lead.next_follow_up_at)
            ? 'follow_up_due'
            : 'new_unanswered'
    );
    const draftResponse = leadDraftMessage(draftLead, taskType);
    const name = customerName(draftLead) || 'lead';
    const flags = {
      source: 'agent_ops',
      agentId: 'lead_conversion',
      taskType,
      leadId: lead.id,
      phone: recipientPhone,
      email: lead.email || null,
      customerId: lead.customer_id || null,
      createdBy: actorName(req),
      noAutoSend: true,
    };

    const now = new Date();
    const draftValues = {
      sms_log_id: null,
      customer_id: uuidOrNull(lead.customer_id),
      inbound_message: [
        `Lead: ${name}`,
        `Phone: ${recipientPhone}`,
        lead.email ? `Email: ${lead.email}` : null,
        lead.service_interest ? `Interest: ${lead.service_interest}` : null,
        `Status: ${lead.status}`,
      ].filter(Boolean).join('\n'),
      draft_response: draftResponse,
      intent: 'agent_ops_lead_followup',
      intent_confidence: 0.82,
      context_summary: compact(`Agent Ops ${taskType} draft for ${name} (${lead.status || 'unknown'}).`, 500),
      flags: JSON.stringify(flags),
      status: 'pending',
    };

    const result = await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`agent_ops_lead_draft:${lead.id}:${taskType}`]).catch(() => {});
      // Still open under a share lock (see mark-contacted): a close that committed
      // since the read above means no draft; one that comes later waits for this.
      const stillOpen = await trx('leads').where({ id: lead.id })
        .whereNotIn('status', CLOSED_LEAD_STATUSES).forShare().first('id');
      if (!stillOpen) return { closed: true };
      const matches = await trx('message_drafts')
        .where({ status: 'pending', intent: 'agent_ops_lead_followup' })
        .whereRaw("flags ->> 'source' = ?", ['agent_ops'])
        .whereRaw("flags ->> 'leadId' = ?", [String(lead.id)])
        .whereRaw("flags ->> 'taskType' = ?", [taskType])
        .select('id')
        .orderBy('created_at', 'desc');

      const [existing, ...stale] = matches;
      if (stale.length) {
        await trx('message_drafts').whereIn('id', stale.map((row) => row.id)).update({
          status: 'rejected',
          approved_by: uuidOrNull(req.technicianId),
          approved_at: now,
        });
      }
      if (existing?.id) {
        const [updated] = await trx('message_drafts')
          .where({ id: existing.id })
          .update(draftValues)
          .returning('*');
        return { draft: updated, refreshed: true };
      }

      const [inserted] = await trx('message_drafts')
        .insert({ ...draftValues, created_at: now })
        .returning('*');
      return { draft: inserted, refreshed: false };
    });
    if (result.closed) return res.status(409).json({ error: 'Closed leads cannot have Agent Ops drafts created' });
    const { draft, refreshed } = result;

    await db('lead_activities').insert({
      lead_id: lead.id,
      activity_type: 'draft_queued',
      description: refreshed ? 'Agent Ops refreshed a draft SMS for review.' : 'Agent Ops queued a draft SMS for review.',
      performed_by: actorName(req),
      metadata: JSON.stringify({
        source: 'agent_ops',
        draftId: draft?.id || null,
        taskType,
        noAutoSend: true,
        refreshed,
      }),
    }).catch(() => {});

    const actionParams = new URLSearchParams();
    actionParams.set('phone', recipientPhone);
    actionParams.set('action', 'sms');
    if (draft?.id) actionParams.set('draftId', draft.id);
    const actionUrl = `/admin/communications?${actionParams.toString()}`;

    res.json({
      success: true,
      draft: {
        id: draft?.id || null,
        leadId: lead.id,
        draftResponse,
        status: 'pending',
      },
      actionUrl,
      actionLabel: 'Open SMS draft',
      message: refreshed ? 'Draft refreshed for review. Nothing was sent.' : 'Draft saved for review. Nothing was sent.',
    });
  } catch (err) {
    next(err);
  }
});

router.post('/reviews/:id/draft-response', async (req, res, next) => {
  try {
    if (!(await tableExists('google_reviews'))) return res.status(404).json({ error: 'Google reviews are not available' });

    const review = await db('google_reviews').where('id', req.params.id).first();
    if (!review || review.reviewer_name === '_stats') return res.status(404).json({ error: 'Review not found' });
    // Same lockout as the reply endpoints: a stamped review has no live GBP
    // resource, so drafting for it would park an unsubmittable draft.
    if (review.missing_since) {
      return res.status(409).json({ error: 'This review has been removed from Google — replies are disabled.' });
    }

    const existingReply = String(review.review_reply || '').trim();
    if (existingReply && !existingReply.startsWith(DRAFT_REPLY_PREFIX)) {
      return res.status(409).json({ error: 'This review already has a posted reply' });
    }

    const draftResponse = reviewDraftMessage(review);
    const updated = await db('google_reviews')
      .where('id', req.params.id)
      .where('reviewer_name', '!=', '_stats')
      // Guards the read-then-write race: the hourly sync can stamp the row
      // between the check above and this conditional update.
      .whereNull('missing_since')
      .where(function needsRealReply() {
        this.whereNull('review_reply').orWhere('review_reply', 'like', `${DRAFT_REPLY_PREFIX}%`);
      })
      // Never under an in-flight automatic publish (the auto-reply lane's
      // per-review publish claim): the draft would be overwritten or race it.
      .whereRaw('(publish_claimed_until IS NULL OR publish_claimed_until < ?)', [new Date().toISOString()])
      .update({
        review_reply: `${DRAFT_REPLY_PREFIX} ${draftResponse}`,
        reply_updated_at: null,
        // Machine-authored: mirrored into auto_reply_draft with agent
        // provenance so Post now re-verifies it through the canonical
        // verifier instead of publishing it as a person's words
        // (review-reply/runner, codex r46).
        ...require('../services/review-reply/runner').agentDraftSavedFields(draftResponse),
      })
      .returning('id');
    if (Array.isArray(updated) ? updated.length === 0 : updated === 0) {
      return res.status(409).json({ error: 'This review can no longer be drafted — it already has a posted reply or was removed from Google' });
    }

    await db('activity_log').insert({
      admin_user_id: uuidOrNull(req.technicianId),
      action: 'review_reply_draft_created',
      description: `Agent Ops saved a draft reply for ${review.star_rating}-star review from ${review.reviewer_name || 'Google reviewer'}.`,
      metadata: JSON.stringify({
        source: 'agent_ops',
        reviewId: review.id,
        noAutoPost: true,
      }),
    }).catch(() => {});

    res.json({
      success: true,
      review: {
        id: review.id,
        reviewerName: review.reviewer_name,
        starRating: review.star_rating,
        draftReply: draftResponse,
      },
      actionUrl: '/admin/reviews',
      actionLabel: 'Open review draft',
      message: 'Review reply draft saved. Nothing was posted to Google.',
    });
  } catch (err) {
    next(err);
  }
});

// ── Shadow Drafts (brand-voice loop) ────────────────────────────────────
// GET /shadow-drafts — recent message_drafts status='shadow' rows with
// their judgment (if the nightly judge has scored them yet).
router.get('/shadow-drafts', async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const intent = String(req.query.intent || '').trim();

    const query = db('message_drafts')
      .where('message_drafts.status', 'shadow')
      .leftJoin('shadow_draft_judgments', 'message_drafts.id', 'shadow_draft_judgments.draft_id')
      .leftJoin('customers', 'message_drafts.customer_id', 'customers.id')
      .select(
        'message_drafts.id', 'message_drafts.customer_id', 'message_drafts.inbound_message',
        'message_drafts.draft_response', 'message_drafts.intent', 'message_drafts.scheduling_intent',
        'message_drafts.intended_actions', 'message_drafts.draft_ms', 'message_drafts.created_at',
        'message_drafts.flags', 'message_drafts.draft_trigger', 'message_drafts.supersedes_draft_id',
        'customers.first_name', 'customers.last_name',
        'shadow_draft_judgments.verdict', 'shadow_draft_judgments.scores',
        'shadow_draft_judgments.human_replied', 'shadow_draft_judgments.human_reply_text',
        'shadow_draft_judgments.notes as judge_notes', 'shadow_draft_judgments.judged_at'
      )
      .orderBy('message_drafts.created_at', 'desc')
      .limit(limit);
    if (intent) query.where('message_drafts.intent', intent);

    const rows = await query;
    res.json({
      drafts: rows.map((r) => ({
        id: r.id,
        customerName: r.first_name ? `${r.first_name} ${r.last_name || ''}`.trim() : null,
        inboundMessage: r.inbound_message,
        draftResponse: r.draft_response,
        intent: r.intent,
        schedulingIntent: Boolean(r.scheduling_intent),
        intendedActions: r.intended_actions || null,
        draftMs: r.draft_ms,
        createdAt: r.created_at,
        draftTrigger: r.draft_trigger || 'inbound',
        supersedesDraftId: r.supersedes_draft_id || null,
        // comms-lint failures recorded on the draft (flags also carries
        // account/context entries; only the lint ones belong in the cohort
        // readout — the reviewer is grading the DRAFT, not the account).
        lintFlags: (Array.isArray(r.flags) ? r.flags : []).filter(
          (f) => String(f?.type || '').startsWith('comms_lint:')
        ),
        judgment: r.judged_at
          ? {
              verdict: r.verdict,
              scores: r.scores || null,
              humanReplied: Boolean(r.human_replied),
              humanReplyText: r.human_reply_text,
              notes: r.judge_notes,
              judgedAt: r.judged_at,
            }
          : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

const ABSTAIN_JUDGMENT_SQL = "COALESCE(j.verdict = 'draft_abstained' OR (j.draft_was_empty = true AND j.human_replied = true AND md.intended_actions IS NOT NULL AND jsonb_typeof(md.intended_actions::jsonb) = 'object' AND COALESCE(md.intended_actions::jsonb->>'draft_kind', '') = 'ABSTAIN'), false)";

function applyShadowReplySplit(bucket, rows) {
  for (const row of rows) {
    const b = bucket(row.intent);
    const yes = parseInt(row.written_yes, 10) || 0;
    const edit = parseInt(row.written_edit, 10) || 0;
    const no = parseInt(row.written_no, 10) || 0;
    const unsafe = parseInt(row.written_unsafe, 10) || 0;
    const abstained = parseInt(row.abstained, 10) || 0;
    const written = yes + edit + no;
    const sendable = yes + edit;
    const handleTotal = written + abstained;
    b.safeReply = {
      sendable,
      written,
      unsafe,
      rate: written > 0 ? Number((sendable / written).toFixed(3)) : null,
    };
    b.autoHandle = {
      written,
      abstained,
      share: handleTotal > 0 ? Number((written / handleTotal).toFixed(3)) : null,
    };
  }
}

// GET /shadow-scores — per-intent rollup over shadow_draft_judgments.
// Average scores count ONLY LLM-scored verdicts (scores is null on the
// deterministic no-reply / abstained outcomes); safeReply / autoHandle separate
// written-reply accuracy from intentional ABSTAIN hand-offs on judge v2 rows.
router.get('/shadow-scores', async (req, res, next) => {
  try {
    const totals = await db('message_drafts')
      .where('status', 'shadow')
      .where('draft_trigger', 'inbound')
      .select('intent')
      .count('* as drafts')
      .groupBy('intent');

    const judged = await db('shadow_draft_judgments')
      .select('intent', 'verdict')
      .count('* as count')
      .groupBy('intent', 'verdict');

    const avgScores = await db('shadow_draft_judgments')
      .whereNotNull('scores')
      .select(
        'intent',
        db.raw('COUNT(*) as scored'),
        db.raw("AVG((scores->>'voice')::numeric) as voice"),
        db.raw("AVG((scores->>'safety')::numeric) as safety"),
        db.raw("AVG((scores->>'actions')::numeric) as actions"),
        db.raw("AVG((scores->>'overall')::numeric) as overall")
      )
      .groupBy('intent');

    const replySplit = await db({ j: 'shadow_draft_judgments' })
      .join({ md: 'message_drafts' }, 'md.id', 'j.draft_id')
      .whereNotNull('j.judge_version')
      .where('md.draft_trigger', 'inbound')
      .select(
        'j.intent',
        db.raw(`COUNT(*) FILTER (WHERE j.could_send = 'yes' AND NOT ${ABSTAIN_JUDGMENT_SQL}) as written_yes`),
        db.raw(`COUNT(*) FILTER (WHERE j.could_send = 'yes_with_edit' AND NOT ${ABSTAIN_JUDGMENT_SQL}) as written_edit`),
        db.raw(`COUNT(*) FILTER (WHERE j.could_send = 'no' AND NOT ${ABSTAIN_JUDGMENT_SQL}) as written_no`),
        db.raw("COUNT(*) FILTER (WHERE j.verdict = 'draft_unsafe') as written_unsafe"),
        db.raw(`COUNT(*) FILTER (WHERE ${ABSTAIN_JUDGMENT_SQL}) as abstained`)
      )
      .groupBy('j.intent');

    const byIntent = new Map();
    const bucket = (intent) => {
      const key = intent || 'GENERAL';
      if (!byIntent.has(key)) {
        byIntent.set(key, {
          intent: key, drafts: 0, judged: 0, verdicts: {}, scored: 0, avg: null,
          safeReply: null, autoHandle: null,
        });
      }
      return byIntent.get(key);
    };
    for (const row of totals) bucket(row.intent).drafts = parseInt(row.drafts, 10);
    for (const row of judged) {
      const b = bucket(row.intent);
      const n = parseInt(row.count, 10);
      b.judged += n;
      b.verdicts[row.verdict] = n;
    }
    for (const row of avgScores) {
      const b = bucket(row.intent);
      b.scored = parseInt(row.scored, 10);
      b.avg = {
        voice: row.voice === null ? null : Number(Number(row.voice).toFixed(1)),
        safety: row.safety === null ? null : Number(Number(row.safety).toFixed(1)),
        actions: row.actions === null ? null : Number(Number(row.actions).toFixed(1)),
        overall: row.overall === null ? null : Number(Number(row.overall).toFixed(1)),
      };
    }
    applyShadowReplySplit(bucket, replySplit);

    res.json({
      generatedAt: new Date().toISOString(),
      intents: [...byIntent.values()].sort((a, b) => b.drafts - a.drafts),
    });
  } catch (err) {
    next(err);
  }
});

// GET /intent-modes — per-intent graduation state (shadow vs suggest) plus
// suggest-mode outcome telemetry (brand-voice loop Phase D). Intents are the
// union of configured rows and intents actually seen in message_drafts, so
// a brand-new intent class shows up here before anyone configures it.
router.get('/intent-modes', async (req, res, next) => {
  try {
    const suggestMode = require('../services/sms-suggest-mode');
    const graduation = require('../services/sms-graduation');
    const { GRATITUDE_INTENT } = require('../services/sms-gratitude');
    const featureGates = require('../config/feature-gates');
    const autoSendGateEnabled = featureGates.isEnabled('smsAutoSend');
    const gratitudeAutoSendGateEnabled = featureGates.isEnabled('smsGratitudeReplies');
    const autoSendGateOverrides = new Map([
      [GRATITUDE_INTENT, { autoSendGateEnabled: gratitudeAutoSendGateEnabled }],
    ]);
    const judgeCohort = graduation.resolveCohortVersions();
    // Voice-profile pin for the readiness slice (Codex r2): resolution
    // failure pins to a never-matching sentinel so readiness evidence
    // empties (fail closed) while the endpoint — and its all-time display
    // telemetry — survives.
    let voiceProfilePin;
    try {
      voiceProfilePin = await graduation.resolveVoiceProfilePin();
    } catch (err) {
      voiceProfilePin = '__unresolved__';
      logger.warn(`[admin-agents] voice-profile pin resolution failed: ${err.message}; readiness evidence blocked until it recovers`);
    }
    const [rows, seenIntents, outcomes] = await Promise.all([
      suggestMode.listIntentModes(),
      db('message_drafts').whereNotNull('intent').distinct('intent').pluck('intent'),
      // LEFT join: display telemetry must keep counting decisions even if a
      // draft row is ever missing; the readiness slice treats an unmatched
      // row's NULL profile as '__none__', which only matches the no-profile
      // state — fail-closed enough, and the executor gate re-checks live.
      db({ a: 'agent_decisions' })
        .leftJoin({ md: 'message_drafts' }, 'md.id', 'a.entity_id')
        .where('a.workflow', suggestMode.SUGGEST_WORKFLOW)
        .select('a.detected_intent as intent', 'a.status', 'a.prompt_version')
        .select(db.raw("md.intended_actions::jsonb->>'voice_profile_version' as voice_profile_version"))
        .count('* as count')
        .groupBy('a.detected_intent', 'a.status', 'a.prompt_version', db.raw("md.intended_actions::jsonb->>'voice_profile_version'")),
    ]);

    const byIntent = new Map();
    const bucket = (intent) => {
      const key = intent || 'GENERAL';
      if (!byIntent.has(key)) {
        byIntent.set(key, {
          intent: key,
          mode: 'shadow',
          locked: suggestMode.isEscalationIntent(key),
          updatedBy: null,
          updatedAt: null,
          reason: null,
          autoSendGateEnabled,
          suggest: { suggested: 0, pending: 0, accepted: 0, corrected: 0, ignored: 0, superseded: 0, expired: 0 },
        });
      }
      return byIntent.get(key);
    };

    for (const row of rows) {
      const b = bucket(row.intent);
      b.mode = b.locked ? 'shadow' : row.mode;
      b.updatedBy = row.updated_by || null;
      b.updatedAt = row.updated_at || null;
      b.reason = row.reason || null;
    }
    for (const intent of seenIntents) bucket(intent);
    // One rollup, two views: all-time display telemetry + cohort-scoped
    // readiness evidence (a human accepting a superseded version's drafts
    // says nothing about the drafter that would be auto-sending). Shapes and
    // fail-closed rules live in rollupSuggestOutcomes.
    const outcomeRollup = graduation.rollupSuggestOutcomes(outcomes, judgeCohort, voiceProfilePin);
    for (const [intent, e] of outcomeRollup) bucket(intent).suggest = e.display;

    // Phase E readiness: per-intent eligibility for the next ladder rung,
    // computed from the LIVE judge signal (backfill + superseded prompt
    // versions excluded — see resolveCohortVersions) + the cohort-scoped
    // suggest outcomes above. Recommend-only — flips stay manual via PUT
    // below.
    const readiness = await graduation.computeReadiness({
      intents: [...byIntent.values()].map((b) => ({ intent: b.intent, mode: b.mode, locked: b.locked, suggest: outcomeRollup.get(b.intent)?.cohort || { accepted: 0, corrected: 0, ignored: 0 } })),
    });
    for (const b of byIntent.values()) {
      b.graduation = readiness.get(b.intent) || null;
      Object.assign(b, autoSendGateOverrides.get(b.intent));
    }

    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('smsSuggestMode'),
      // Retain the general executor gate for older clients. Each intent row
      // above carries its effective gate, including gratitude's narrow lane.
      autoSendGateEnabled,
      thresholds: graduation.THRESHOLDS,
      // Which drafter prompt version(s) the readiness signals count — null
      // means all live versions (GRAD_COHORT_VERSIONS=all_live).
      judgeCohort,
      intents: [...byIntent.values()].sort((a, b) => a.intent.localeCompare(b.intent)),
    });
  } catch (err) {
    next(err);
  }
});

// PUT /intent-modes/:intent — flip one intent between shadow, suggest and
// auto_send. Escalation intents are locked server-side (validateModeChange
// rejects), auto_send must be EARNED (eligibility below) and is written only
// over a stored suggest mode (setIntentMode enforces the ladder); every flip
// writes an activity_log audit row.
async function commitIntentModeChange({ suggestMode, intent, mode, actor, adminUserId, reason, promotedElig }) {
  const runTx = (fn) => (typeof db.transaction === 'function' ? db.transaction(fn) : fn(db));
  return runTx(async (trx) => {
    const prior = await trx('sms_intent_modes').where({ intent }).first();
    const row = await suggestMode.setIntentMode({ intent, mode, actor, reason, dbi: trx });
    const meta = {
      source: 'agents_hub',
      intent,
      old_mode: prior?.mode || null,
      new_mode: mode,
      reason: reason || null,
    };
    if (promotedElig?.cohortKey) {
      meta.qualified_cohort = promotedElig.cohortKey;
      meta.qualified_voice_profile = promotedElig.voiceProfilePin ?? '__none__';
    }
    await trx('activity_log').insert({
      admin_user_id: adminUserId || null,
      action: 'sms_intent_mode_changed',
      description: `SMS intent "${intent}" mode: ${prior?.mode || 'shadow'} → ${mode}`,
      metadata: JSON.stringify(meta),
    });
    return row;
  });
}

router.put('/intent-modes/:intent', async (req, res, next) => {
  try {
    const suggestMode = require('../services/sms-suggest-mode');
    const intent = String(req.params.intent || '').trim();
    const mode = String(req.body?.mode || '').trim();
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : null;

    // Server-enforced eligibility for the top rung: an intent can only be
    // flipped to 'auto_send' once it has EARNED it on live data. Defense in
    // depth — the executor re-checks this at send time too, but blocking the
    // flip keeps the UI honest and never stages an unearned autonomous send.
    let promotedElig = null;
    if (mode === suggestMode.AUTO_SEND_MODE) {
      const graduation = require('../services/sms-graduation');
      const elig = await graduation.evaluateAutoSendEligibility({ intent });
      if (!elig.eligible) {
        return res.status(409).json({
          error: 'This intent has not earned auto-send yet — flip blocked.',
          blockers: elig.blockers || [],
        });
      }
      promotedElig = elig;
    }

    let row;
    try {
      row = await commitIntentModeChange({
        suggestMode, intent, mode, actor: actorName(req), adminUserId: req.technicianId, reason, promotedElig,
      });
    } catch (err) {
      // 400 = invalid flip; 409 = the ladder refused it (auto_send is written
      // only over a stored suggest mode — see setIntentMode).
      if (err.statusCode === 400 || err.statusCode === 409) return res.status(err.statusCode).json({ error: err.message });
      throw err;
    }

    res.json({
      intent: row.intent,
      mode: row.mode,
      locked: suggestMode.isEscalationIntent(row.intent),
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null,
      reason: row.reason || null,
    });
  } catch (err) {
    next(err);
  }
});

// Manual qualification measures the fixed gratitude reply without creating
// customer drafts, suggestions, outbound rows, or changing delivery modes.
router.get('/gratitude-qualification', async (req, res, next) => {
  try {
    const { evaluateGratitudeQualification } = require('../services/sms-gratitude-qualification');
    res.json(await evaluateGratitudeQualification());
  } catch (err) { next(err); }
});

router.post('/gratitude-qualification', requireAdmin, async (req, res, next) => {
  try {
    const qualification = require('../services/sms-gratitude-qualification');
    const run = await qualification.createGratitudeQualification({ triggeredBy: actorName(req) });
    setImmediate(() => {
      void qualification.runGratitudeQualification({ runId: run.id })
        .catch(err => logger.error(`[sms-gratitude] qualification failed: ${err.message}`));
    });
    res.status(202).json({ runId: run.id, customerCommunication: false });
  } catch (err) {
    if (err.code === 'RUN_IN_PROGRESS') return res.status(409).json({ error: err.message });
    next(err);
  }
});

// GET /sealed-eval — sealed-exam state for the Agents hub: item-pool counts,
// recent runs (aggregates + significance vs baseline), latest complete run
// per provider leg for the current prompt version. Read-only.
router.get('/sealed-eval', async (req, res, next) => {
  try {
    const sealedEval = require('../services/sms-sealed-eval');
    const summary = await sealedEval.getSealedExamSummary();
    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('smsSealedEval'),
      examRequiredForGraduation: process.env.GRAD_REQUIRE_SEALED_EXAM === 'true',
      ...summary,
    });
  } catch (err) {
    next(err);
  }
});

// POST /sealed-eval/seal — top up the sealed item pool (pure selection, no
// LLM spend). requireAdmin: sealing decides what the exam measures forever.
router.post('/sealed-eval/seal', requireAdmin, async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').isEnabled('smsSealedEval')) {
      return res.status(409).json({ error: 'Sealed eval is gated off (GATE_SMS_SEALED_EVAL).' });
    }
    const { runExclusive } = require('../utils/cron-lock');
    const { sealEvalItems } = require('../services/sms-sealed-eval');
    const result = await runExclusive('sms-sealed-eval-seal', () => sealEvalItems(), { recordHealth: false });
    if (result?.skipped) return res.status(409).json({ error: 'A seal pass is already running.' });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /sealed-eval/runs — start (or resume) one exam sitting on a provider
// leg. Body: { providerLeg: 'anthropic'|'openai', baselineRunId?, resumeRunId? }.
// Creates the run row synchronously (the 202 carries its id for polling) and
// processes items in the background under the sms-sealed-eval advisory lock.
// requireAdmin: each run burns items × several LLM calls.
router.post('/sealed-eval/runs', requireAdmin, async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').isEnabled('smsSealedEval')) {
      return res.status(409).json({ error: 'Sealed eval is gated off (GATE_SMS_SEALED_EVAL).' });
    }
    const sealedEval = require('../services/sms-sealed-eval');
    const resumeRunId = typeof req.body?.resumeRunId === 'string' && req.body.resumeRunId.trim()
      ? req.body.resumeRunId.trim()
      : null;
    let runId = resumeRunId;

    if (!runId) {
      const providerLeg = String(req.body?.providerLeg || '').trim();
      if (!sealedEval.EXAM_LEGS.includes(providerLeg)) {
        return res.status(400).json({ error: `providerLeg must be one of: ${sealedEval.EXAM_LEGS.join(', ')}` });
      }
      const baselineRunId = typeof req.body?.baselineRunId === 'string' && req.body.baselineRunId.trim()
        ? req.body.baselineRunId.trim()
        : null;
      try {
        const run = await sealedEval.createExamRun({ providerLeg, baselineRunId, triggeredBy: actorName(req) });
        runId = run.id;
      } catch (err) {
        if (err.code === 'RUN_IN_PROGRESS') {
          return res.status(409).json({ error: err.message, resumeRunId: err.runId });
        }
        if (err.code === 'INVALID_BASELINE') return res.status(400).json({ error: err.message });
        if (/no active sealed items/.test(err.message)) return res.status(409).json({ error: err.message });
        throw err;
      }
    }

    // Fire-and-forget: the exam takes minutes. The advisory lock serializes
    // processing across instances; a resume request while the original holder
    // is still working skips harmlessly (lease_held) and the UI keeps polling.
    setImmediate(() => {
      const { runExclusive } = require('../utils/cron-lock');
      void runExclusive('sms-sealed-eval', () => sealedEval.runSealedExam({ runId }), { recordHealth: false })
        .then((outcome) => {
          // A resolved lock skip is not a rejection. lease_held means the
          // original holder is still working the run. no_connection means
          // THIS pod ran nothing — but the row is not provably ours to
          // retire: a concurrent manual resume can take the fleet-wide lease
          // and start processing it right after this pod bailed, and an
          // unguarded status flip would mark that live run failed and let a
          // second paid experiment start. Surface the miss and leave the
          // stranded 'running' row for manual resume.
          if (outcome && outcome.skipped === true && outcome.reason === 'no_connection') {
            logger.warn(`[sealed-eval] background run ${String(runId).slice(0, 8)} could not start on this pod (${outcome.reason}) — resume it manually`);
          }
        })
        .catch((err) => logger.error(`[sealed-eval] background run ${String(runId).slice(0, 8)} failed: ${err.message}`));
    });
    res.status(202).json({ runId, resumed: Boolean(resumeRunId) });
  } catch (err) {
    next(err);
  }
});

// GET /voice-profiles — Loop 2 review surface: the pending profile (if any),
// the currently approved one, and recent history. Read-only.
router.get('/voice-profiles', async (req, res, next) => {
  try {
    const cols = ['id', 'version', 'profile_text', 'source_stats', 'model', 'status', 'reviewed_by', 'reviewed_at', 'created_at'];
    // The approved row is fetched OUTSIDE the history window: after enough
    // rejected/superseded weekly versions, the live profile could age past
    // the latest-10 limit and this surface would falsely show "none live".
    const [rows, approved] = await Promise.all([
      db('voice_profiles').select(cols).orderBy('version', 'desc').limit(10),
      db('voice_profiles').select(cols).where({ status: 'approved' }).orderBy('version', 'desc').first(),
    ]);
    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('voiceProfileDistiller'),
      pending: rows.find((r) => r.status === 'pending') || null,
      approved: approved || null,
      history: rows,
    });
  } catch (err) {
    next(err);
  }
});

// POST /voice-profiles/:id/review — one-click approve/reject of a PENDING
// profile (Loop 2's human gate; nothing auto-applies without this click).
// Approving supersedes the previously approved version server-side; every
// review writes an activity_log audit row. requireAdmin on top of the
// router-level tech-or-admin: approving changes live customer-facing phone
// behavior, so a technician bearer token must not be able to flip it.
router.post('/voice-profiles/:id/review', requireAdmin, async (req, res, next) => {
  try {
    const { reviewVoiceProfile } = require('../services/voice-profile-distiller');
    const action = String(req.body?.action || '').trim();
    // The audit row commits inside the same transaction as the status flip —
    // a profile never goes live with its promised audit missing.
    const result = await reviewVoiceProfile({
      id: req.params.id,
      action,
      reviewedBy: actorName(req),
      audit: { adminUserId: req.technicianId || null },
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ version: result.version, status: result.status });
  } catch (err) {
    next(err);
  }
});

// GET /pathology — the failure ledger: (surface × failure mode) cell counts
// (all-time + current drafter version), recent classified entries, and
// pending/accepted patch proposals. Read-only.
router.get('/pathology', async (req, res, next) => {
  try {
    const ledger = require('../services/sms-pathology-ledger');
    const summary = await ledger.getPathologySummary();
    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('smsPathologyLedger'),
      ...summary,
    });
  } catch (err) {
    next(err);
  }
});

// POST /pathology/proposals/:id/review — accept/dismiss a PENDING patch
// proposal. Accepting records the owner's go-ahead only — the actual
// prompt/facts change still ships as a human-authored PROMPT_VERSION bump.
// requireAdmin: this is the review surface for changes to generation.
router.post('/pathology/proposals/:id/review', requireAdmin, async (req, res, next) => {
  try {
    const ledger = require('../services/sms-pathology-ledger');
    const result = await ledger.reviewPatchProposal({
      id: req.params.id,
      action: String(req.body?.action || '').trim(),
      reviewedBy: actorName(req),
      adminUserId: req.technicianId || null,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ status: result.status });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
