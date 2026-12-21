const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const { formatSmsTemplateVars } = require('../utils/sms-time-format');
const { TEMPLATES: CLEAN_DEFAULT_SMS_TEMPLATES } = require('../models/migrations/20260514000002_tighten_sms_template_copy');
const SmsTemplateVariants = require('../services/sms-template-variants');
const { auditNotificationTemplateIssue } = require('../services/audit-log');

router.use(adminAuthenticate, requireTechOrAdmin);

const PROTECTED_SMS_TEMPLATE_KEYS = new Set(CLEAN_DEFAULT_SMS_TEMPLATES.map((template) => template.template_key));

function canDeleteSmsTemplate(template) {
  return !!template
    && template.category === 'custom'
    && !PROTECTED_SMS_TEMPLATE_KEYS.has(template.template_key);
}

function decorateTemplate(template) {
  return template ? { ...template, can_delete: canDeleteSmsTemplate(template) } : template;
}

function parseTemplateVariables(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String);
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

// Owner report 2026-09-28: a day-before reminder read "Waves Waves Assessment:
// tomorrow, …" and a confirmation read "Your Waves Assessment with Waves is
// booked" — the body already says "Waves" once, and the substituted
// service-name value ALSO carries the brand because some catalog services
// are literally named "Waves Assessment" / "Waves Pest Control Appointment
// Service". Strip a LEADING "Waves " from those values (start of string, or
// right after a join like "& " / ", " / ", and " / " and ") ONLY when the
// body's own literal text (placeholders removed) already says "Waves" as a
// whole word — never touch a body that doesn't say it, and never touch a
// value that is exactly "Waves" (nothing would be left to show). Matched
// case-sensitively so "WaveGuard" and the lowercase wavespestcontrol.com
// domain never count as the brand already being said.
const SERVICE_NAME_VAR_KEYS = Object.freeze([
  'service_type', 'service', 'service_label', 'service_name',
  'project_type', 'prep_label', 'renewal_label',
]);
const BODY_LITERAL_WAVES_RE = /\bWaves\b/;
const LEADING_BRAND_JOIN_RE = /(^|& |, and | and |, )Waves\s+/g;

function bodyAlreadySaysWaves(body) {
  const literal = String(body || '').replace(/\{[a-zA-Z][a-zA-Z0-9_]*\}/g, '');
  return BODY_LITERAL_WAVES_RE.test(literal);
}

// Applied to the already-formatted vars map (formatSmsTemplateVars output),
// right before the substitution loop, so both getTemplate and the admin
// preview route dedupe the same way from the same call site shape.
function dedupeBrandInServiceVars(body, formattedVars) {
  if (!bodyAlreadySaysWaves(body)) return formattedVars;
  const out = { ...formattedVars };
  for (const key of SERVICE_NAME_VAR_KEYS) {
    const val = out[key];
    if (typeof val === 'string' && val !== 'Waves' && val.includes('Waves')) {
      out[key] = val.replace(LEADING_BRAND_JOIN_RE, '$1');
    }
  }
  return out;
}

function extractTemplatePlaceholders(body) {
  const placeholders = new Set();
  const re = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g;
  let match;
  while ((match = re.exec(String(body || '')))) {
    placeholders.add(match[1]);
  }
  return [...placeholders];
}

// The keep-list's canonical STOP-line literal (docs/sms-stop-line-policy.md)
// — the SAME pattern server/tests/stop-line-off-remaining-transactional-
// migration.test.js's own pinning assertion uses
// (`expect(templateRows[2].body).toMatch(/Reply STOP to opt out\./)`), so
// this detector and that pinning test can never disagree about what "has
// the line" means. Matched directly against the body (pre-push Codex P1):
// the earlier version used the sweep migrations' dropStop STRIP function
// and checked `dropStop(body) !== body`, but dropStop ALSO normalizes
// whitespace unrelated to the STOP line (3+ newlines collapse to 2,
// trailing spaces before a newline are trimmed, trailing whitespace is
// trimmed) — a body with a stray extra blank line and NO STOP line at all
// still came out different, a false positive that let the disclosure be
// silently dropped.
const STOP_LINE_RE = /Reply STOP to opt out\./;
function hasStopLine(body) {
  return STOP_LINE_RE.test(String(body || ''));
}
// Template keys whose keep-list membership (docs/sms-stop-line-policy.md)
// makes "Reply STOP to opt out." a REQUIRED literal, not just a default —
// an admin edit that drops it is a keep-list violation on a first-contact
// text, rejected at write time the same way a dropped required
// {placeholder} is (pre-push Codex P1). lead_consultation_link is the
// consultation-link lane's own first-contact-lead text.
const REQUIRED_STOP_LINE_KEYS = new Set(['lead_consultation_link', 'assessment_report_link']);

// Placeholders a specific template's FLOW depends on — the render path
// refuses a body without them (getTemplate opts.requiredVars), so accepting
// such an edit at write time would take the feature offline while its
// options endpoint still advertises it (codex #3363 r8). Single source:
// rain-out.js reads this same map for its render calls.
const REQUIRED_TEMPLATE_PLACEHOLDERS = Object.freeze({
  // Custom Quick Move: the dispatcher's message, the new time, and the
  // link/reply clause are the three promises the flow makes.
  rain_out_moved_custom_v1: Object.freeze(['custom_message', 'new_option', 'link_clause']),
  rain_out_moved_custom_v2: Object.freeze(['custom_lead', 'new_option', 'link_clause']),
  // Concise Quick Move standard move: new time and link/reply clause.
  rain_out_moved_v4: Object.freeze(['new_option', 'link_clause']),
  // Quick Move "let the customer pick a day":
  // the reschedule link and the pick-by deadline ARE the hand-off. A body
  // without either would take the visit off the route and tell the customer
  // nothing they can act on; rain-out.js renders with this same list.
  rain_out_customer_pick_v1: Object.freeze(['pick_url', 'pick_by']),
  rain_out_customer_pick_v2: Object.freeze(['pick_url', 'pick_by']),
  // The 72-hour reminder for a visit Auto-Dispatch booked after the customer
  // did not pick a day: the booked date and arrival window ARE the text.
  // appointment-reminders.js renders with this same list and falls back to
  // the base reminder_72h row when this one fails.
  reminder_72h_no_reply_v1: Object.freeze(['date', 'window']),
  // GATE_DAY_ONLY_PROMISE day rows (owner 2026-11-05 "D2 a"): the booked day and date ARE the promise, and the window is
  // deliberately NOT required (a day row that quoted an hour would break it). appointment-reminders.js renders with
  // these same lists and falls back to the window rows when a day row fails.
  appointment_confirmation_day_v2: Object.freeze(['date', 'day']),
  appointment_confirmation_day_v1: Object.freeze(['date', 'day']),
  reminder_72h_day_v1: Object.freeze(['date', 'day']),
  reminder_72h_no_reply_day_v1: Object.freeze(['date', 'day']),
  // GATE_LAWN_PREVISIT_LINE lawn rows (owner 2026-11-14): the lawn sentence IS the reason for the row. appointment-reminders.js sends
  // today's reminder_24h rows when a lawn row fails or does not carry the sentence.
  reminder_24h_lawn_v2: Object.freeze(['lawn_prep_line']),
  reminder_24h_lawn: Object.freeze(['lawn_prep_line']),
  // Part B2 (move notices): the new day and date ARE the promise of the reschedule text; the rain-out day row names the new
  // day (new_option); each series row names the first date. None requires a window.
  appointment_rescheduled_day_v1: Object.freeze(['date', 'day']),
  rain_out_moved_day_v1: Object.freeze(['new_option']),
  rain_out_moved_day_v2: Object.freeze(['new_option']),
  appointment_series_rescheduled_day_v1: Object.freeze(['start_date']),
  appointment_recurring_placement_confirmed_day_v1: Object.freeze(['start_date']),
  // Outbound voicemail text-back: the callback number and the STOP footer
  // for unlinked prospects are promises the lane makes (codex #4195 r1 P2).
  outbound_voicemail_missed_you: Object.freeze(['first_name', 'callback_clause', 'optout_clause']),
  outbound_voicemail_quote_request: Object.freeze(['first_name', 'callback_clause', 'optout_clause']),
  outbound_voicemail_returning_call: Object.freeze(['first_name', 'callback_clause', 'optout_clause']),
  outbound_voicemail_saw_text: Object.freeze(['first_name', 'callback_clause', 'optout_clause']),
  // Promised reschedule link: the link IS the promise. An edit that drops it
  // renders nothing the worker can send, so every promise on the queue parks
  // for manual review instead (codex #4293 r1 P2).
  reschedule_link_promise: Object.freeze(['link']),
  // Lead consultation-booking link: the URL IS the ask — a body edited to
  // drop {consultation_url} would otherwise render as a normal (greeted,
  // STOP-footed) standalone text with no way to actually book (pre-push
  // Codex P2). buildLeadConsultationSmsLine passes this same requiredVars
  // list to getTemplate at render time.
  lead_consultation_link: Object.freeze(['consultation_url']),
  // Missed-call text-back: "call back anytime at <the line they dialed>" is
  // the one fact the text carries; missed-call-text-back.js passes this same
  // list to getTemplate at render time.
  missed_call_text_back: Object.freeze(['callback_clause']),
  // Lawn watering text: the frozen watering lines ARE the message. A body
  // edited to drop {watering_lines} would otherwise render as a bare lead-in
  // with no instruction; lawn-watering-sms.js passes this same requiredVars
  // list to getTemplate at render time.
  lawn_watering_instruction: Object.freeze(['watering_lines']),
  // The short watering text: same contract.
  lawn_watering_instruction_short: Object.freeze(['watering_lines']),
  // The natural tech-voice watering text: same contract.
  lawn_watering_instruction_voice: Object.freeze(['watering_lines']),
  // Auto Pay setup text: the link IS the text. A body or variant without
  // {secure_link} would send the customer a message with nothing to open;
  // autopay-setup-link.js passes this same list to getTemplate at send time
  // and checks every active body in its read-only delivery preflight.
  autopay_setup_link: Object.freeze(['secure_link']),
  // Cancellation confirmations with an open balance: the amount and the pay
  // link ARE the reason this twin exists. cancellation-confirmations.js
  // passes this same list at render time and falls back to the base copy.
  service_cancellation_confirmation_balance: Object.freeze(['balance', 'pay_url']),
  service_cancellation_end_of_term_confirmation_balance: Object.freeze(['balance', 'pay_url']),
  // Assessment report text: the link IS the text. assessment-report-text.js
  // passes this same list to getTemplate at send time.
  assessment_report_link: Object.freeze(['report_url']),
});

function validateTemplateBody(body, variables, templateKey = null) {
  const required = REQUIRED_TEMPLATE_PLACEHOLDERS[templateKey] || [];
  if (required.length) {
    const present = new Set(extractTemplatePlaceholders(body));
    const missing = required.filter((name) => !present.has(name));
    if (missing.length) {
      return {
        error: `This template must keep {${required.join('}, {')}} — the flow that sends this text refuses to send without them`,
        missing_placeholders: missing,
      };
    }
  }
  // Keep-list literal (docs/sms-stop-line-policy.md) — applies to the base
  // template AND every variant, since both go through this same validator
  // (POST/PUT /:templateKey/variants call it too).
  if (REQUIRED_STOP_LINE_KEYS.has(templateKey) && !hasStopLine(body)) {
    return {
      error: `${templateKey} is a first-contact lead text and must keep "Reply STOP to opt out." — the keep-list requires it (docs/sms-stop-line-policy.md)`,
    };
  }
  // Double-brace tokens are the email/newsletter syntax — in an SMS body the
  // renderer substitutes the INNER {token} and the leftover braces then read
  // as an unresolved placeholder, silently suppressing every send of this
  // template. Reject at write time instead of failing at send time.
  if (/\{\{|\}\}/.test(String(body || ''))) {
    return {
      error: 'SMS templates use single-brace {variable} tokens — {{double braces}} would silently block every send of this template',
    };
  }
  // autopay_pre_charge branding is per-customer ({autopay_label} resolves to
  // "WaveGuard auto-pay" for members, "Waves auto-pay" otherwise). The old
  // runtime guard that blocked the hardcoded literal is retired, so the
  // literal is rejected at WRITE time instead — a hardcoded brand here would
  // misbrand every tierless monthly-membership recipient.
  // ANY hardcoded WaveGuard mention (auto-pay, autopay, Auto Pay, bare
  // brand...) misbrands tierless monthly-membership recipients — the token
  // is the only sanctioned way to brand this template.
  if (templateKey === 'autopay_pre_charge' && /waveguard/i.test(String(body || ''))) {
    return {
      error: 'autopay_pre_charge must not hardcode WaveGuard — use {autopay_label}, which resolves per customer (WaveGuard members vs everyone else)',
    };
  }
  const allowed = new Set(parseTemplateVariables(variables));
  const unknown = extractTemplatePlaceholders(body).filter((key) => !allowed.has(key));
  if (!unknown.length) return null;
  return {
    error: 'Template body contains unknown placeholders',
    unknown_placeholders: unknown,
    allowed_placeholders: [...allowed],
  };
}

const { stripSmsUrlScheme } = require('../services/messaging/sms-link-policy');

function auditSmsTemplateIssue(templateKey, eventType, reason, details = {}) {
  auditNotificationTemplateIssue({
    channel: 'sms',
    template_key: templateKey,
    event_type: eventType,
    workflow: details.workflow || null,
    entity_type: details.entity_type || null,
    entity_id: details.entity_id || null,
    reason,
    unresolved_placeholders: details.unresolved_placeholders || null,
  }).catch(() => {});
}

// GET / — list all templates. A read only: the table, its columns and every default template come from the
// migrations (20260514000002 inserts each default; the default keys are protected from delete), so the list
// never creates a table, adds a column or inserts a row.
router.get('/', async (req, res, next) => {
  try {
    const { category } = req.query;
    let query = db('sms_templates').orderBy('category').orderBy('sort_order');
    if (category) query = query.where({ category });
    const templates = await query;
    res.json({ templates: templates.map(decorateTemplate) });
  } catch (err) { next(err); }
});

// GET /issues — recent SMS template render issues from audit_log (admin-only: cross-customer audit rows).
router.get('/issues', requireAdmin, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
    if (!(await db.schema.hasTable('audit_log'))) return res.json({ issues: [] });
    const rows = await db('audit_log')
      .where({ action: 'notification_template.sms.render_issue' })
      .orderBy('created_at', 'desc')
      .limit(limit)
      .select('id', 'metadata', 'created_at');
    res.json({ issues: rows });
  } catch (err) { next(err); }
});

// GET /:id — single template
router.get('/:id', async (req, res, next) => {
  try {
    const template = await db('sms_templates').where({ id: req.params.id }).first();
    if (!template) return res.status(404).json({ error: 'Template not found' });
    res.json(decorateTemplate(template));
  } catch (err) { next(err); }
});

// PUT /:id — update template body
// Admin-only (ADMIN-BUG-R39): writes rewrite the wording/links every
// customer's automated SMS uses (confirmations, reminders, receipts,
// review requests) or silently switch one off — owner-only, matching the
// 2026-08-25 role lockdown that made the Message Templates tab
// adminOnly and the sibling admin-email-templates router.
router.put('/:id', requireAdmin, async (req, res, next) => {
  try {
    const { body, name, is_active, trigger_event_key } = req.body;
    const updates = { updated_at: new Date() };
    let existing = null;
    if (body !== undefined) {
      existing = await db('sms_templates').where({ id: req.params.id }).first();
      if (!existing) return res.status(404).json({ error: 'Template not found' });
      const validation = validateTemplateBody(body, existing.variables, existing.template_key);
      if (validation) return res.status(400).json(validation);
      updates.body = body;
    }
    if (name !== undefined) updates.name = name;
    if (is_active !== undefined) updates.is_active = is_active;
    if (trigger_event_key !== undefined) {
      updates.trigger_event_key = trigger_event_key ? String(trigger_event_key).trim() || null : null;
    }
    const updated = await db('sms_templates').where({ id: req.params.id }).update(updates);
    if (!updated) return res.status(404).json({ error: 'Template not found' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST / — create new template
router.post('/', requireAdmin, async (req, res, next) => {
  try {
    const { template_key, name, category, body, description, variables, is_internal } = req.body;
    if (!template_key || !name || !body) return res.status(400).json({ error: 'template_key, name, and body required' });
    const validation = validateTemplateBody(body, variables || [], template_key);
    if (validation) return res.status(400).json(validation);
    const [template] = await db('sms_templates').insert({
      template_key, name, category: category || 'custom', body,
      description, variables: variables ? JSON.stringify(variables) : null,
      is_internal: is_internal || false,
    }).returning('*');
    res.status(201).json(decorateTemplate(template));
  } catch (err) { next(err); }
});

// DELETE /:id — delete template
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    const template = await db('sms_templates').where({ id: req.params.id }).first();
    if (!template) return res.status(404).json({ error: 'Template not found' });
    if (!canDeleteSmsTemplate(template)) {
      return res.status(409).json({ error: 'template is protected from hard delete' });
    }
    await db('sms_templates').where({ id: req.params.id }).del();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /preview — preview a template with sample data
router.post('/preview', async (req, res) => {
  try {
    const { templateId, sampleData } = req.body;
    const template = await db('sms_templates').where({ id: templateId }).first();
    if (!template) return res.status(404).json({ error: 'Template not found' });
    let preview = template.body;
    const previewVars = dedupeBrandInServiceVars(template.body, formatSmsTemplateVars(sampleData || {}));
    for (const [key, val] of Object.entries(previewVars)) {
      preview = preview.replace(new RegExp(`\\{${key}\\}`, 'g'), val);
    }
    res.json({ preview, originalLength: template.body.length, previewLength: preview.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /:templateKey/variants — lightweight SMS creative variants for lifecycle flows.
router.get('/:templateKey/variants', async (req, res, next) => {
  try {
    const variants = await db('sms_template_variants')
      .where({ template_key: req.params.templateKey })
      .orderBy('created_at', 'asc');
    res.json({ variants });
  } catch (err) { next(err); }
});

// POST /:templateKey/variants
router.post('/:templateKey/variants', requireAdmin, async (req, res, next) => {
  try {
    const { variantKey, variant_key, name, body, weight, status, isControl, is_control, metadata } = req.body || {};
    const cleanVariantKey = String(variantKey || variant_key || '').trim();
    if (!cleanVariantKey || !body) return res.status(400).json({ error: 'variantKey and body required' });
    const template = await db('sms_templates').where({ template_key: req.params.templateKey }).first();
    if (!template) return res.status(404).json({ error: 'Template not found' });
    const validation = validateTemplateBody(body, template.variables, template.template_key);
    if (validation) return res.status(400).json(validation);
    const [variant] = await db('sms_template_variants')
      .insert({
        template_key: req.params.templateKey,
        variant_key: cleanVariantKey,
        name: name || cleanVariantKey,
        body,
        weight: Number.isFinite(Number(weight)) ? Number(weight) : 1,
        status: status || 'active',
        is_control: !!(isControl ?? is_control),
        metadata: metadata || {},
      })
      .onConflict(['template_key', 'variant_key'])
      .merge({
        name: name || cleanVariantKey,
        body,
        weight: Number.isFinite(Number(weight)) ? Number(weight) : 1,
        status: status || 'active',
        is_control: !!(isControl ?? is_control),
        metadata: metadata || {},
        updated_at: new Date(),
      })
      .returning('*');
    res.status(201).json({ variant });
  } catch (err) { next(err); }
});

// PUT /:templateKey/variants/:variantKey
router.put('/:templateKey/variants/:variantKey', requireAdmin, async (req, res, next) => {
  try {
    const updates = { updated_at: new Date() };
    if (req.body.body !== undefined) {
      const template = await db('sms_templates').where({ template_key: req.params.templateKey }).first();
      if (!template) return res.status(404).json({ error: 'Template not found' });
      const validation = validateTemplateBody(req.body.body, template.variables, template.template_key);
      if (validation) return res.status(400).json(validation);
    }
    for (const [inputKey, dbKey] of [
      ['name', 'name'],
      ['body', 'body'],
      ['weight', 'weight'],
      ['status', 'status'],
      ['metadata', 'metadata'],
    ]) {
      if (req.body[inputKey] !== undefined) updates[dbKey] = req.body[inputKey];
    }
    if (req.body.isControl !== undefined) updates.is_control = !!req.body.isControl;
    if (req.body.is_control !== undefined) updates.is_control = !!req.body.is_control;
    const [variant] = await db('sms_template_variants')
      .where({ template_key: req.params.templateKey, variant_key: req.params.variantKey })
      .update(updates)
      .returning('*');
    if (!variant) return res.status(404).json({ error: 'variant not found' });
    res.json({ variant });
  } catch (err) { next(err); }
});

// DELETE /:templateKey/variants/:variantKey
router.delete('/:templateKey/variants/:variantKey', requireAdmin, async (req, res, next) => {
  try {
    await db('sms_template_variants')
      .where({ template_key: req.params.templateKey, variant_key: req.params.variantKey })
      .del();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// Map messageType values to template_key values
const MSG_TYPE_TO_TEMPLATE = {
  confirmation: 'appointment_confirmation',
  booking_confirmation: 'appointment_confirmation',
  appointment_reminder: 'reminder_24h',
  appointment_series_cancelled: 'appointment_series_cancelled',
  en_route: 'tech_en_route',
  service_complete: 'service_complete',
  service_complete_prepaid: 'service_complete_prepaid',
  service_complete_annual_prepay: 'service_complete_annual_prepay',
  service_complete_annual_prepay_after_first_visit: 'service_complete_annual_prepay_after_first_visit',
  service_complete_with_invoice: 'service_complete_with_invoice',
  missed_call_followup: 'missed_call',
  invoice: 'invoice_sent',
  // The payer's pay-link text (GATE_PAYER_INVOICE_SMS) is the same invoice text to a different recipient: disabling the invoice
  // template in the admin SMS Templates screen stops it too. No separate row, no separate toggle.
  payer_invoice: 'invoice_sent',
  receipt: 'invoice_receipt',
  invoice_receipt: 'invoice_receipt',
  payment_expiry: 'payment_method_expiry',
  review_request: 'review_request',
  review_followup: 'review_request_followup',
  referral_nudge: 'referral_nudge',
  referral_invite: 'referral_nudge',
  renewal: 'renewal_reminder',
  autopay_pre_charge: 'autopay_pre_charge',
  payment_method_expiry: 'payment_method_expiry',
  lead_response: 'lead_auto_reply_biz',
  auto_reply: 'lead_auto_reply_biz',
  estimate_sent: 'estimate_sent',
  estimate_accepted_onetime: 'estimate_accepted_onetime',
  estimate_followup: 'estimate_followup_unviewed',
  reactivation: 'seasonal_reactivation',
  // Kill-switch mappings — the sending WORKFLOWS behind these rows are
  // retired, but the message types are still emitted by live paths
  // (campaign upsell drafts, the customer-intel retention-approve route) and
  // isTemplateActive treats a MISSING key as active. The rows stay, disabled,
  // as the operator pause switch (see 20260706000010_sms_template_cleanup).
  // ('retention_outreach' belonged to the removed retention agent — the
  // mapping stays as defense-in-depth for anything still emitting it.)
  retention: 'health_retention_offer',
  retention_outreach: 'health_retention_offer',
  upsell: 'waveguard_upsell',
};

// ── Template helper for services — check if a template is enabled before sending ──
// `database`: a caller holding an open transaction reads on it (never a second
// pool connection). `requireRow`: a missing row is NOT sendable, as getTemplate
// reads it (the provider's kill-switch check keeps missing = active).
router.isTemplateActive = async function(messageType, { database = db, requireRow = false } = {}) {
  try {
    if (!(await database.schema.hasTable('sms_templates'))) return !requireRow;
    const templateKey = MSG_TYPE_TO_TEMPLATE[messageType] || messageType;
    const t = await database('sms_templates').where({ template_key: templateKey }).first();
    if (!t) return !requireRow; // template not in DB = active by default
    return t.is_active !== false;
  } catch { return !requireRow; }
};

const notifyInactiveTemplate = (opts) => {
  if (typeof opts?.onInactive === 'function') opts.onInactive();
};

// Get template body by key (returns null if disabled)
router.getTemplate = async function(templateKey, vars = {}, context = {}, opts = {}) {
  const audit = opts.audit === false ? () => {} : auditSmsTemplateIssue;
  try {
    if (!(await db.schema.hasTable('sms_templates'))) {
      audit(templateKey, 'missing_table', 'sms_templates table missing', context);
      return null;
    }
    // opts.templateBody: render THIS snapshot of the row's body instead of
    // re-reading the row — a flow that measured a body before acting
    // (rain-out's pre-move segment cap) must send from the copy it
    // measured, not a copy an admin edit could have grown in between. The
    // caller read the row (and its active flag) when it took the
    // snapshot; a snapshot is the base row, so variants are skipped.
    const snapshot = opts.templateBody != null;
    const t = snapshot
      ? { body: String(opts.templateBody), is_active: true }
      : await db('sms_templates').where({ template_key: templateKey }).first();
    if (!t) {
      audit(templateKey, 'missing_template', 'template row missing', context);
      return null;
    }
    if (t.is_active === false) {
      // An inactive template is a deliberate admin toggle, not a defect —
      // skip the send silently instead of flooding the template-issues feed
      // (owner directive 2026-07-06). missing/unresolved/render errors below
      // still audit because those ARE defects.
      notifyInactiveTemplate(opts);
      return null;
    }
    // opts.noVariants: callers whose flow contracts on ONE exact body (the
    // rain-out custom rung pre-renders for a segment cap and mirrors a
    // client counter) pin the base row — a weighted random variant can't be
    // predicted by a pre-check or a preview.
    const variant = (opts.noVariants || snapshot)
      ? null
      : await SmsTemplateVariants.selectVariant(templateKey).catch(() => null);
    let body = variant?.body || t.body;
    // opts.requiredVars: placeholders the SELECTED body must still carry —
    // the unresolved-check below only rejects UNKNOWN placeholders, so an
    // admin edit that deletes a load-bearing one (the dispatcher's
    // {custom_message}) otherwise renders truthy with the promised content
    // silently gone (codex #3363). Checked pre-substitution, on the body
    // that will actually render.
    for (const name of opts.requiredVars || []) {
      if (!body.includes(`{${name}}`)) {
        audit(templateKey, 'missing_required_placeholder', `template body lost required placeholder {${name}}`, context);
        return null;
      }
    }
    const renderVars = dedupeBrandInServiceVars(body, formatSmsTemplateVars(vars));
    // A customer with no first name on file (call-created on a last name alone)
    // reads "Hello there!" — never "Hello !".
    if (Object.prototype.hasOwnProperty.call(renderVars, 'first_name') && !String(renderVars.first_name ?? '').trim()) {
      renderVars.first_name = 'there';
    }
    for (const [key, val] of Object.entries(renderVars)) {
      // Function-form replacement: a STRING replacement treats `$$`/`$&`
      // (and `$n` when the pattern captures) as substitution tokens, so a
      // variable carrying a dollar amount (the card-hold fee disclosure —
      // Codex #2677 round-2) could be mangled. The function form inserts
      // the value verbatim, always.
      const replacement = val == null ? '' : String(val);
      body = body.replace(new RegExp(`\\{${key}\\}`, 'g'), () => replacement);
    }
    const unresolved = extractTemplatePlaceholders(body);
    if (unresolved.length) {
      audit(templateKey, 'unresolved_placeholders', 'template rendered with unresolved placeholders', {
        ...context,
        unresolved_placeholders: unresolved,
      });
      return null;
    }
    // Whitespace tidy-up. Optional clause variables (reschedule_line,
    // track_clause, reentry_line, card_hold_policy_line...) carry their own
    // trailing "\n\n" so they read correctly when copy follows them. When
    // such a clause is last — or resolves to '' between two blank lines —
    // that leaves the message ending in blank lines or containing a gap.
    // Twilio counts every one of those toward the segment budget, so this is
    // billable whitespace as well as sloppy output.
    return stripSmsUrlScheme(body).replace(/\n{3,}/g, '\n\n').trim();
  } catch (err) {
    audit(templateKey, 'render_error', err.message || 'template render failed', context);
    if (opts.throwOnError) throw err;
    return null;
  }
};

// Single source for flow-required placeholders — the write validator above
// and rain-out's render calls (getTemplate opts.requiredVars) read the SAME
// map, so save-time and render-time can never disagree about what a
// template must keep.
router.REQUIRED_TEMPLATE_PLACEHOLDERS = REQUIRED_TEMPLATE_PLACEHOLDERS;
// Same reason: lead-consultation-link.js's buildLeadConsultationSmsLine
// re-checks the RENDERED body with this exact function (pre-push Codex
// P1) so save-time and render-time can never disagree about whether the
// keep-list disclosure survived.
router.hasStopLine = hasStopLine;

module.exports = router;
