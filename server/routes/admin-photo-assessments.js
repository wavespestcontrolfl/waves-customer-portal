/**
 * Admin API for photo assessments (lawn assessment, pest identification,
 * tree & shrub assessment).
 *
 * One surface over the three assessment tables — lawn_diagnostics
 * (mode='prospect'), pest_identifications, and tree_shrub_identifications —
 * backing /admin/lawn-assessments. Tree & shrub has no public funnel and no
 * tokenized customer report page yet: its rows are admin-created only,
 * generate-link / send-report refuse it (TYPES.tree_shrub.reportPath = null),
 * it is not in /funnel, and its table has no report/claim/funnel columns
 * (report_token, report_expires_at, claim_token, claimed_at,
 * report_first_viewed_at, pricing_snapshot, last_sent_at — dropped by
 * 20260924010100). The shared list/detail shaping reads those columns
 * generically, so on a tree_shrub row they are simply absent (null/false).
 *
 *   GET  /                      unified list (type/status filters, newest first)
 *   GET  /funnel                per-type funnel counts (analyzed → claimed → viewed → booked)
 *   GET  /:type/:id             detail: photos (signed URLs), tech view, customer preview
 *   GET  /customer/:type/:id    a customer app Photo ID row's v2 + admin-only internal
 *   POST /:type                 admin-created assessment (phone prospect / existing customer)
 *   POST /:type/:id/link        link/unlink a lead or customer
 *   POST /:type/:id/generate-link  mint/refresh the report link, no email —
 *                               for phone-only prospects shared manually
 *   POST /:type/:id/send-report MANUAL report email and, while
 *                               GATE_ASSESSMENT_ESTIMATE_PAGE is on, text — the
 *                               only sender of assessment.report_link (email
 *                               template) and assessment_report_link (text
 *                               template), fired exclusively by the admin's
 *                               click (owner sends all comms).
 *
 * Assessments are standalone-but-linkable: unlock auto-links the lead the
 * public claim created; this API adds the manual link path and admin-created
 * rows (source='admin') that never touched the public funnel. The per-type
 * config (TYPES / configFor) and the create path live in
 * services/photo-assessment-create.js, shared with the inbound photo-text
 * triage (source='auto_triage').
 */

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');
const { sendAssessmentReportEmail } = require('../services/assessment-report-email');
const { sendAssessmentReportText } = require('../services/assessment-report-text');
const { nanpNationalDigits, isValidNanpNumber } = require('../utils/phone');
const { portalUrl } = require('../utils/portal-url');
const {
  TYPES,
  TYPE_KEYS,
  UUID_RE,
  cleanString,
  configFor,
  createAdminAssessment,
} = require('../services/photo-assessment-create');

let PhotoService;
try { PhotoService = require('../services/photos'); } catch { PhotoService = null; }

router.use(adminAuthenticate, requireAdmin);

const REPORT_TTL_DAYS = 30;
// Types with a public lead-magnet funnel (teaser → claim → report). Only
// these have the claim/view/report columns funnelCounts counts; tree_shrub
// has neither the funnel nor the columns. (TYPES, TYPE_KEYS and configFor —
// the per-type config — live in services/photo-assessment-create.js with
// the create path that inserts through it.)
const FUNNEL_TYPE_KEYS = ['lawn', 'pest'];

function typeConfig(req, res) {
  const config = configFor(req.params.type);
  if (!config) {
    res.status(404).json({ error: 'Unknown assessment type' });
    return null;
  }
  return config;
}

function parseJson(value, fallback = {}) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function listRowShape(type, row) {
  const contact = parseJson(row.contact_snapshot, {});
  const shared = {
    id: row.id,
    type,
    status: row.status,
    source: row.source,
    created_at: row.created_at,
    claimed_at: row.claimed_at || null,
    report_first_viewed_at: row.report_first_viewed_at || null,
    last_sent_at: row.last_sent_at || null,
    report_expires_at: row.report_expires_at || null,
    lead_id: row.lead_id || null,
    customer_id: row.customer_id || null,
    has_report_token: !!row.report_token,
    photo_count: Number(row.photo_count || 0),
    contact: {
      first_name: contact.first_name || null,
      last_name: contact.last_name || null,
      email: contact.email || null,
      phone: contact.phone || null,
    },
  };
  const typeFields = configFor(type).listFields(row);
  return { ...shared, ...typeFields };
}

async function fetchListRows(type, { status, limit, offset }) {
  const config = TYPES[type];
  let qb = db(config.table)
    .select(
      `${config.table}.*`,
      db.raw(`(SELECT COUNT(*) FROM ${config.photoTable} p WHERE p.${config.photoFk} = ${config.table}.id) AS photo_count`),
    )
    .orderBy('created_at', 'desc')
    // Over-fetch offset+limit so the merged two-table sort can slice
    // correctly — the merged top (offset+limit) is always contained in the
    // union of each table's top (offset+limit).
    .limit(offset + limit);
  if (config.scope) qb = config.scope(qb);
  if (status && status !== 'all') qb = qb.where(`${config.table}.status`, status);
  const rows = await qb;
  return rows.map((row) => listRowShape(type, row));
}

// GET /api/admin/photo-assessments?type=lawn|pest|tree_shrub|all&status=analyzed|sent|archived|all
router.get('/', async (req, res, next) => {
  try {
    const type = configFor(req.query.type) ? req.query.type : 'all';
    const status = cleanString(req.query.status, 20) || 'all';
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const typesToFetch = type === 'all' ? TYPE_KEYS : [type];
    const lists = await Promise.all(typesToFetch.map((t) => fetchListRows(t, { status, limit, offset })));
    const merged = lists.flat().sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    res.json({
      assessments: merged.slice(offset, offset + limit),
      gates: {
        lawn: require('../config/feature-gates').isEnabled('lawnAssessmentMagnet'),
        pest: require('../config/feature-gates').isEnabled('pestIdentifier'),
      },
    });
  } catch (err) {
    next(err);
  }
});

async function funnelCounts(type, sinceDate) {
  const config = TYPES[type];
  // Funnel rates are LEAD-MAGNET metrics: only public-funnel rows count —
  // admin-created phone-prospect assessments never saw the teaser → unlock
  // funnel and would skew unlock/booking rates. They're reported separately.
  let qb = db(config.table).where({ source: 'public_funnel' });
  if (config.scope) qb = config.scope(qb);
  if (sinceDate) qb = qb.where('created_at', '>=', sinceDate);
  const [counts] = await qb
    .select(
      db.raw('COUNT(*)::int AS analyzed'),
      db.raw('COUNT(claimed_at)::int AS claimed'),
      db.raw('COUNT(report_first_viewed_at)::int AS viewed'),
      db.raw('COUNT(lead_id)::int AS leads'),
    );

  let adminCreated = 0;
  try {
    let adminQb = db(config.table).where({ source: 'admin' });
    if (config.scope) adminQb = config.scope(adminQb);
    if (sinceDate) adminQb = adminQb.where('created_at', '>=', sinceDate);
    const [row] = await adminQb.count('* as n');
    adminCreated = Number(row?.n || 0);
  } catch (err) {
    logger.warn(`[admin-photo-assessments] admin-created count failed (${type}): ${err.message}`);
  }

  // Booked/completed comes from the SAME funnel machinery every channel uses:
  // the lead's ad_service_attribution row, advanced by lead-funnel-bridge.
  let booked = 0;
  try {
    let bookedQb = db(`${config.table} as a`)
      .join('ad_service_attribution as asa', 'asa.lead_id', 'a.lead_id')
      .where('a.source', 'public_funnel')
      .whereIn('asa.funnel_stage', ['booked', 'completed']);
    if (type === 'lawn') bookedQb = bookedQb.where('a.mode', 'prospect');
    if (sinceDate) bookedQb = bookedQb.where('a.created_at', '>=', sinceDate);
    const [row] = await bookedQb.count('* as n');
    booked = Number(row?.n || 0);
  } catch (err) {
    logger.warn(`[admin-photo-assessments] booked count failed (${type}): ${err.message}`);
  }

  return { ...counts, booked, admin_created: adminCreated };
}

// GET /api/admin/photo-assessments/funnel?days=30 (days=0 → all time)
// One key per funnel type (lawn, pest) — tree_shrub has no public funnel.
router.get('/funnel', async (req, res, next) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days ?? 30), 0), 365);
    const sinceDate = days > 0 ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null;
    const types = FUNNEL_TYPE_KEYS;
    const counts = await Promise.all(types.map((type) => funnelCounts(type, sinceDate)));
    res.json({ days, ...Object.fromEntries(types.map((type, i) => [type, counts[i]])) });
  } catch (err) {
    next(err);
  }
});

async function loadRow(config, id) {
  if (!UUID_RE.test(String(id || ''))) return null;
  let qb = db(config.table).where({ id });
  if (config.scope) qb = config.scope(qb);
  return qb.first();
}

async function loadPhotos(config, rowId) {
  const rows = await db(config.photoTable)
    .where({ [config.photoFk]: rowId })
    .orderBy('photo_index', 'asc');
  return Promise.all(rows.map(async (photo) => {
    let url = null;
    if (photo.s3_key && PhotoService) {
      try {
        url = await PhotoService.getViewUrl(photo.s3_key, 900);
      } catch (err) {
        logger.warn(`[admin-photo-assessments] signed URL failed for ${photo.s3_key}: ${err.message}`);
      }
    }
    return { id: photo.id, photo_index: photo.photo_index, mime_type: photo.mime_type, url };
  }));
}

// GET /api/admin/photo-assessments/:type/:id
// GET /api/admin/photo-assessments/customer/:type/:id — a customer app Photo
// ID submission's stored v2 answer with its admin-only `internal` record
// (which models answered, why a stand-in ran). Pest and lawn keep `internal`
// in ai_analysis; tree & shrub / palm in v2_internal (Codex #5596 r1: staff
// need to see why a live customer answer was produced). Read-only.
const CUSTOMER_PHOTO_ID_SOURCES = Object.freeze({
  pest: { table: 'pest_identifications', v2: (row) => parseJson(row.report_contract, {}).v2, internal: (row) => parseJson(row.ai_analysis, {}).internal },
  lawn: { table: 'lawn_diagnostics', v2: (row) => parseJson(row.report_contract, {}).v2, internal: (row) => parseJson(row.ai_analysis, {}).internal },
  tree_shrub: { table: 'tree_shrub_assessments', v2: (row) => parseJson(row.result_v2, null), internal: (row) => parseJson(row.v2_internal, null) },
});

router.get('/customer/:type/:id', async (req, res, next) => {
  try {
    const source = CUSTOMER_PHOTO_ID_SOURCES[req.params.type];
    if (!source || !UUID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Assessment not found' });
    const row = await db(source.table).where({ id: req.params.id, mode: 'customer' }).first();
    if (!row) return res.status(404).json({ error: 'Assessment not found' });
    return res.json({
      id: row.id,
      type: req.params.type,
      created_at: row.created_at,
      customer_id: row.customer_id || null,
      property_id: row.property_id || null,
      note: row.note || null,
      location: row.location || null,
      v2: source.v2(row) || null,
      internal: source.internal(row) || null,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/:type/:id', async (req, res, next) => {
  try {
    const config = typeConfig(req, res);
    if (!config) return undefined;
    const row = await loadRow(config, req.params.id);
    if (!row) return res.status(404).json({ error: 'Assessment not found' });

    const analysisMeta = parseJson(row.ai_analysis, {});
    const contract = parseJson(row.report_contract, {});
    const type = req.params.type;

    const [photos, lead, customer] = await Promise.all([
      loadPhotos(config, row.id),
      row.lead_id
        ? db('leads').where({ id: row.lead_id }).select('id', 'first_name', 'last_name', 'status', 'phone', 'email').first()
        : null,
      row.customer_id
        ? db('customers').where({ id: row.customer_id }).select('id', 'first_name', 'last_name', 'pipeline_stage', 'phone', 'email').first()
        : null,
    ]);

    res.json({
      assessment: {
        ...listRowShape(type, { ...row, photo_count: photos.length }),
        address: parseJson(row.address_snapshot, null),
        prospect_note: analysisMeta.prospect_note || null,
        provenance: analysisMeta.provenance || null,
        ai_summary: row.ai_summary || null,
        // Copy-link is only offered for links a customer can actually open.
        // Mirror the public readers' exact contract (status='sent' + non-null
        // FUTURE expiry) — archived rows and missing-expiry tokens 404 there,
        // so handing staff those URLs would ship dead links. A type with no
        // report page (tree_shrub) never has one.
        report_available: config.reportPath !== null,
        // The SAME gate generate-link / send-report enforce, so the sheet
        // offers Get link / Send report only when the server would accept.
        can_release: releaseRefusal(config, row, 'release a report') === null,
        // Send report offers Text only while the server would accept it.
        can_text_report: featureGates.assessmentEstimatePageLive(),
        report_url: config.reportPath && row.status === 'sent' && row.report_token && row.report_expires_at
          && new Date(row.report_expires_at).getTime() > Date.now()
          ? portalUrl(config.reportPath(row.report_token))
          : null,
        pricing_snapshot: parseJson(row.pricing_snapshot, null),
      },
      photos,
      lead: lead || null,
      customer: customer || null,
      // Internal treatment-oriented view (confirmation steps, tech notes,
      // raw observations) — admin/tech eyes only.
      tech_view: config.techView(row, contract),
      // Exactly what the customer sees at the tokenized report URL (null
      // for a type with no customer report page).
      customer_preview: config.customerPreview(row),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/photo-assessments/:type/:id/link  { lead_id?, customer_id? }
// Explicit null unlinks; omitted keys are untouched.
router.post('/:type/:id/link', async (req, res, next) => {
  try {
    const config = typeConfig(req, res);
    if (!config) return undefined;
    const row = await loadRow(config, req.params.id);
    if (!row) return res.status(404).json({ error: 'Assessment not found' });

    const body = req.body || {};
    const updates = {};
    if ('lead_id' in body) {
      if (body.lead_id === null) {
        updates.lead_id = null;
      } else {
        // Same releasability rule as minting: the public claim handlers 409
        // any row that already carries a lead_id, so linking a lead onto a
        // still-unclaimed public_funnel row would permanently lock the
        // prospect's own unlock out. Unlinking (null) stays allowed — it is
        // the manual recovery path.
        if (row.source === 'public_funnel' && !row.claimed_at) {
          return res.status(409).json({ error: 'This assessment has not been claimed yet — linking a lead now would block the prospect\'s own unlock. Wait for the claim (or archive the row).' });
        }
        if (!UUID_RE.test(String(body.lead_id))) return res.status(400).json({ error: 'invalid lead_id' });
        const lead = await db('leads').where({ id: body.lead_id }).first();
        if (!lead) return res.status(404).json({ error: 'Lead not found' });
        updates.lead_id = lead.id;
      }
    }
    if ('customer_id' in body) {
      if (body.customer_id === null) {
        updates.customer_id = null;
      } else {
        if (!UUID_RE.test(String(body.customer_id))) return res.status(400).json({ error: 'invalid customer_id' });
        const customer = await db('customers').where({ id: body.customer_id }).first();
        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        updates.customer_id = customer.id;
      }
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to link — pass lead_id and/or customer_id' });

    await db(config.table).where({ id: row.id }).update({ ...updates, updated_at: db.fn.now() });
    logger.info(`[admin-photo-assessments] ${req.params.type} ${row.id} linked ${JSON.stringify(updates)}`);
    return res.json({ success: true, ...updates });
  } catch (err) {
    return next(err);
  }
});

// The public /claim transaction is the ONLY writer of lead capture,
// attribution, and the pricing snapshot — and it 409s once status='sent'.
// Minting a token for a still-unclaimed public_funnel row would skip all of
// that AND permanently lock the prospect's own unlock out, so admin minting
// (Get link / Send report) requires the row to be claimed first. Admin-created
// rows never claim and are always releasable.
function isReleasable(row) {
  return row.source !== 'public_funnel' || !!row.claimed_at;
}
const UNCLAIMED_ERROR = 'This prospect has not unlocked the report yet — sending now would skip lead capture and permanently block their claim. Link or create the lead via their unlock instead.';

// The one release gate generate-link and send-report share: a type with no
// customer report page, a non-releasable status, or an unclaimed public
// funnel row all refuse (409) before anything is minted or sent. Returns
// the refusal message, or null when the row may be released.
function releaseRefusal(config, row, action) {
  if (!config.reportPath) {
    return `There is no customer report for ${config.label.toLowerCase()} yet — review it here and follow up directly.`;
  }
  if (!['analyzed', 'sent'].includes(row.status)) return `Cannot ${action} for a ${row.status} assessment`;
  if (!isReleasable(row)) return UNCLAIMED_ERROR;
  return null;
}

// Atomic mint: COALESCE keeps the FIRST token under concurrent mints /
// double-submits (both requests read back the same persisted token, so
// neither caller carries a link the other invalidated). Every mint refreshes
// the 30-day expiry; the token itself stays stable.
// status='sent' is the RELEASED state the tokenized readers require — it
// must flip here so copy-link works even without (or before) an email; the
// stage/metric driver (last_sent_at) is stamped only after a real delivery.
async function mintReportToken(config, rowId) {
  const candidateToken = crypto.randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + REPORT_TTL_DAYS * 24 * 60 * 60 * 1000);
  const [updated] = await db(config.table).where({ id: rowId }).update({
    report_token: db.raw('COALESCE(report_token, ?)', [candidateToken]),
    report_expires_at: expiresAt,
    status: 'sent',
    updated_at: db.fn.now(),
  }).returning(['report_token']);
  return { reportToken: updated?.report_token || candidateToken, expiresAt };
}

// POST /api/admin/photo-assessments/:type/:id/generate-link
//
// Mints (or refreshes the expiry of) the tokenized report link WITHOUT
// sending anything — the path for phone-only prospects (admin-created rows
// and phone-only public claims) where staff share the link manually. Sends
// no communication, so the owner-sends-all-comms rule is untouched.
router.post('/:type/:id/generate-link', async (req, res, next) => {
  try {
    const config = typeConfig(req, res);
    if (!config) return undefined;
    const row = await loadRow(config, req.params.id);
    if (!row) return res.status(404).json({ error: 'Assessment not found' });
    const refusal = releaseRefusal(config, row, 'generate a report link');
    if (refusal) return res.status(409).json({ error: refusal });
    const { reportToken, expiresAt } = await mintReportToken(config, row.id);
    return res.json({ success: true, reportUrl: portalUrl(config.reportPath(reportToken)), expiresAt });
  } catch (err) {
    return next(err);
  }
});

// The channels Send report can use: the contact field each delivers to, how a
// value is accepted (and normalized), and its sender.
const REPORT_CHANNELS = {
  email: {
    field: 'email',
    accept: (value) => (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? value : null),
    missing: 'No valid recipient email — add one to the request or link a contact first',
    send: sendAssessmentReportEmail,
    failed: 'Email send failed — copy the link instead.',
  },
  sms: {
    field: 'phone',
    accept: (value) => (isValidNanpNumber(value) ? `+1${nanpNationalDigits(value)}` : null),
    missing: 'No valid phone number to text — add one to the request or link a contact first',
    send: sendAssessmentReportText,
    failed: 'Text send failed — copy the link instead.',
    // The dialog posts the number it shows, so a posted number is usually the
    // contact's own: see resolveRecipient.
    linksOwnValue: true,
  },
};

// True while a snapshot value is still the one on the linked customer's
// record (compared as the channel normalizes it).
async function customerStillHolds(channel, customerId, value) {
  const customer = await db('customers').where({ id: customerId }).select(channel.field).first();
  const current = channel.accept(customer?.[channel.field]);
  return Boolean(current) && current === channel.accept(value);
}

// The assessment's own value for one channel's contact field ('email' or
// 'phone'): snapshot → linked lead → linked customer. Each rung falls through
// when it has NO value (public claims can create phone-only leads), not just
// when the link is absent. recipientType/recipientId name the entity the
// value actually belongs to — suppression, consent and bounce recovery act on
// that linkage, so a lead-fallback send must not be recorded against the
// linked customer. A snapshot value was captured by the claim that
// created/linked the lead, so it attributes to the lead when one exists.
//
// A snapshot NUMBER is the linked customer's only while it is still the
// number on that customer's record. One typed for someone else when the
// assessment was created, or left behind when the customer changed numbers,
// is sent without linkage: the customer's sms_enabled must not answer for a
// number that is not theirs. The sender's own phone match then finds whoever
// holds it, and that person's opt-out decides.
async function ownRecipient(row, contact, channel) {
  const { field } = channel;
  const firstName = contact.first_name || null;
  const links = [['lead', 'leads', row.lead_id], ['customer', 'customers', row.customer_id]].filter((link) => link[2]);
  if (contact[field]) {
    const [recipientType = null, , recipientId = null] = links[0] || [];
    const unverified = recipientType === 'customer' && channel.linksOwnValue
      && !(await customerStillHolds(channel, recipientId, contact[field]));
    return { value: contact[field], firstName, recipientType: unverified ? null : recipientType, recipientId: unverified ? null : recipientId };
  }
  for (const [recipientType, table, recipientId] of links) {
    const linked = await db(table).where({ id: recipientId }).select(field, 'first_name').first();
    if (linked?.[field]) {
      return { value: linked[field], firstName: firstName || linked.first_name || null, recipientType, recipientId };
    }
  }
  return { value: null, firstName, recipientType: null, recipientId: null };
}

// Who one channel of a send goes to: a value posted with the request, else
// the assessment's own. A posted value belongs to no linked entity and is
// sent without linkage — except a posted NUMBER that is the assessment's own
// number: that linkage decides whose conversation the text lands in and
// whose sms_enabled answers for it, and staff confirming the number on
// screen must not lose it. (A posted email is logged without linkage, as it
// always has been.) enteredAtSend marks a value staff typed into the dialog:
// it was given to them at the send, not captured with the assessment.
async function resolveRecipient(row, contact, channel, posted) {
  if (!posted) return ownRecipient(row, contact, channel);
  if (channel.linksOwnValue) {
    const own = await ownRecipient(row, contact, channel);
    const to = channel.accept(posted);
    if (to && to === channel.accept(own.value)) return own;
  }
  return { value: posted, firstName: contact.first_name || null, recipientType: null, recipientId: null, enteredAtSend: true };
}

// Every requested channel's recipient is resolved BEFORE anything is minted
// or sent: one unusable recipient refuses the whole request (400), so a
// refusal never leaves a half-sent report behind.
async function resolveReportRecipients(row, body, legs) {
  const contact = parseJson(row.contact_snapshot, {});
  const recipients = {};
  for (const leg of legs) {
    const channel = REPORT_CHANNELS[leg];
    // A posted value that is not text is refused, never read as "none given":
    // the stored contact must not stand in for a malformed request.
    const posted = body[channel.field];
    if (posted != null && typeof posted !== 'string') return { error: channel.missing };
    const recipient = await resolveRecipient(row, contact, channel, cleanString(posted, 254) || null);
    const to = channel.accept(recipient.value);
    if (!to) return { error: channel.missing };
    recipients[leg] = { ...recipient, to };
  }
  return { recipients };
}

// One channel of a report send. The senders contain their own failures
// (ok:false), but a truly unexpected throw must not swallow the minted link.
// Logged by code: a provider error can echo the recipient's address or number.
async function deliverReport(leg, message) {
  const channel = REPORT_CHANNELS[leg];
  let outcome;
  try {
    outcome = await channel.send(message);
  } catch (err) {
    outcome = { ok: false, code: err.code || err.name || 'error' };
    logger.error(`[admin-photo-assessments] unexpected ${leg} send error for ${message.assessmentId}: ${outcome.code}`);
  }
  const error = outcome.ok ? null : outcome.error || channel.failed;
  logger.info(`[admin-photo-assessments] ${message.type} ${message.assessmentId} report ${leg} → ${outcome.ok ? 'sent' : `FAILED (${outcome.code || error})`}`);
  return { sent: outcome.ok === true, blocked: outcome.blocked || false, uncertain: outcome.uncertain || false, error };
}

// POST /api/admin/photo-assessments/:type/:id/send-report  { method?, email?, phone? }
//
// The ONLY dispatcher of the assessment report email and text, and it only
// ever runs on this authenticated admin click — never from unlock, link,
// cron, or any automated path (owner-sends-all-comms rule). method is
// 'email' (the default), 'sms' or 'both'; a text needs
// GATE_ASSESSMENT_ESTIMATE_PAGE.
router.post('/:type/:id/send-report', async (req, res, next) => {
  try {
    const config = typeConfig(req, res);
    if (!config) return undefined;
    const row = await loadRow(config, req.params.id);
    if (!row) return res.status(404).json({ error: 'Assessment not found' });
    const refusal = releaseRefusal(config, row, 'send a report');
    if (refusal) return res.status(409).json({ error: refusal });

    const body = req.body || {};
    // Email is the default only when no method is posted; any other non-string is refused.
    const method = body.method === undefined ? 'email' : body.method;
    const legs = ['email', 'sms'].filter((leg) => method === leg || method === 'both');
    if (!legs.length) return res.status(400).json({ error: 'Send method must be email, sms, or both' });
    if (legs.includes('sms') && !featureGates.assessmentEstimatePageLive()) {
      return res.status(403).json({ error: 'Texting the report is not turned on yet — email it or copy the link.', code: 'GATE_DARK' });
    }
    const { recipients, error } = await resolveReportRecipients(row, body, legs);
    if (error) return res.status(400).json({ error });

    const { reportToken, expiresAt } = await mintReportToken(config, row.id);
    const reportUrl = portalUrl(config.reportPath(reportToken));
    const channels = {};
    for (const leg of legs) {
      channels[leg] = await deliverReport(leg, {
        type: req.params.type, assessmentId: row.id, reportUrl, expiresAt, capturedAt: row.created_at, ...recipients[leg],
      });
    }

    // Stamp the delivery timestamp only when a message actually went out —
    // stage labels and funnel metrics derive from last_sent_at, and a failed
    // send must not read as "Report sent".
    const outcomes = Object.values(channels);
    const sent = outcomes.some((outcome) => outcome.sent);
    if (sent) {
      await db(config.table).where({ id: row.id }).update({ last_sent_at: db.fn.now(), updated_at: db.fn.now() })
        .catch((stampErr) => logger.warn(`[admin-photo-assessments] last_sent_at stamp failed: ${stampErr.message}`));
    }

    // A channel that failed is a 200 with sent:false for it — the token is
    // minted either way, so the admin can copy reportUrl and share it
    // manually. uncertain marks a text the provider may have taken: it is
    // not stamped as sent, and the sheet says to check before resending.
    // sent/blocked/error summarize the send: sent when any channel went out,
    // blocked/error from the first channel that did not.
    const failed = outcomes.find((outcome) => !outcome.sent) || { blocked: false, error: null };
    return res.json({ success: true, sent, blocked: failed.blocked, error: failed.error, channels, reportUrl, expiresAt });
  } catch (err) {
    return next(err);
  }
});

// POST /api/admin/photo-assessments/:type
// Admin-created assessment (prospect on the phone, or an existing customer)
// — no public funnel involved: no lead is created, no attribution row, no
// email. Paid vision behind admin auth, so no gate/Turnstile applies. The
// create path itself lives in services/photo-assessment-create.js (shared
// with the inbound photo-text triage).
router.post('/:type', async (req, res, next) => {
  try {
    const created = await createAdminAssessment({ ...(req.body || {}), type: req.params.type, source: 'admin' });
    if (created.error) return res.status(created.status || 400).json({ error: created.error });
    return res.status(201).json({ success: true, id: created.id, type: created.type });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports._test = {
  listRowShape,
  releaseRefusal,
};
