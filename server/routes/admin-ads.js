const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { buildChannelAttribution, splitFacebookByPaid } = require('../services/channel-attribution');
const { sendCharts } = require('../services/chart-window');
const { rankCapitalAllocation } = require('../services/capital-allocation');
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
const { whereAdLead } = require('../services/ads/ad-results');
const { reportedService } = require('../utils/service-line-infer');
const { primaryServiceInterest } = require('../utils/lead-service-interest');

// Lazy-load heavy Google Ads modules (~87MB) — only loaded on first request
let _BudgetManager, _CampaignAdvisor, _googleAds;
function getBudgetManager() { return _BudgetManager || (_BudgetManager = require('../services/ads/budget-manager')); }
function getCampaignAdvisor() { return _CampaignAdvisor || (_CampaignAdvisor = require('../services/ads/campaign-advisor')); }
function getGoogleAds() { return _googleAds || (_googleAds = require('../services/ads/google-ads')); }
let _metaAds;
function getMetaAds() { return _metaAds || (_metaAds = require('../services/ads/meta-ads')); }
let _GoogleCallBridge;
function getGoogleCallBridge() {
  return _GoogleCallBridge || (_GoogleCallBridge = require('../services/ads/google-call-bridge'));
}

// All ads endpoints require a signed-in staff member; the individual
// spend-mutating endpoints below additionally require `requireAdmin` (see each
// route). Reads stay tech-or-admin.
router.use(adminAuthenticate, requireAdmin);

// --- Write-body sanitizers -------------------------------------------------
// POST/PUT /campaigns and PUT /targets previously mass-assigned req.body
// straight into knex, so any column was settable. The canonical spend/identity
// fields (budget_mode, daily_budget_*, platform, platform_campaign_id, status)
// have dedicated endpoints that carry their own validation, audit log, and live
// Google sync — the generic create/update must never write them, so we reject
// them outright rather than silently drop, and validate the rest strictly.

// Strict numeric parse: rejects trailing garbage ('50junk') and blank strings
// that Number() would coerce to 0. Returns NaN on anything non-numeric.
function toFiniteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

// Known ad platforms (google_lsa + facebook are ingested read-only; only
// google_ads is remotely budget-controllable — that guard lives in setBudget/
// setMode). Matches ad_campaigns.platform's documented set.
const CAMPAIGN_PLATFORMS = ['google_ads', 'google_lsa', 'facebook'];
const CAMPAIGN_STATUSES = ['active', 'paused', 'removed'];
// Platforms whose campaign status the daily sync owns, with the generic PUT's
// refusal. Google changes go through /pause + /enable, which sync Google Ads;
// Meta is synced read-only (meta-ads.js), so its status changes in Meta Ads Manager.
const SYNCED_STATUS_REFUSALS = new Map([
  ['google_ads', "Use /pause or /enable to change a Google campaign's status — they sync Google Ads."],
  ['facebook', "A Meta campaign's status comes from Meta Ads Manager. Change it there; the daily Meta sync brings it in."],
]);
// The Local Services row the daily sync owns (one row for the account; it
// carries the sync's account mark, see ads/google-lsa.js ownsCampaign) takes
// its status from Google. A campaign entered by hand has no mark and stays
// editable here. The sync marks a row only when it inserts it and never takes
// over an existing one, so a row's owner cannot change between the read and
// the write below. google-lsa.js
// loads the Google Ads SDK only when a sync runs, so the require is cheap.
const LSA_SYNCED_STATUS_REFUSAL = "A synced Local Services campaign's status comes from Google. Change it there; the daily Local Services sync brings it in.";
// The sync writes its row's type once, at insert, and the Ads page puts a row on
// the "Local Service Ads" card by that type. A changed type would take the
// row's cost off the card for good.
const LSA_SYNCED_TYPE_REFUSAL = "The synced Local Services row's type is set by the daily Local Services sync. It keeps the row on the Google LSA card.";
function ownedByLsaSync(campaign) {
  return campaign.platform === 'google_lsa' && require('../services/ads/google-lsa').ownsCampaign(campaign);
}
function syncedStatusRefusal(campaign) {
  if (campaign.platform === 'google_lsa') {
    return ownedByLsaSync(campaign) ? LSA_SYNCED_STATUS_REFUSAL : undefined;
  }
  return SYNCED_STATUS_REFUSALS.get(campaign.platform);
}
// Campaign metadata keys that generic campaign writes refuse and keep as stored,
// each with where it is written instead. budget_hold / budget_hold_cleared: the
// owner's hold and its release record. lsa_customer_id: the Local Services
// sync's mark on a row it owns (ads/google-lsa.js ACCOUNT_KEY); a generic write
// that set or erased it would change whether the row counts as synced.
const HOLD_SWITCH = 'use the hold switch (POST/DELETE /campaigns/:id/hold)';
const RESERVED_METADATA_KEYS = new Map([
  ['budget_hold', HOLD_SWITCH],
  ['budget_hold_cleared', HOLD_SWITCH],
  ['route_fill_stop', 'Route Fill writes it atomically with budget changes'],
  ['lsa_customer_id', 'the daily Local Services sync writes it'],
  ['performance_max_present', 'the daily Local Services sync writes it'],
]);
// Managed by /budget, /mode, /pause, /enable, /sync — never the generic writes.
const CAMPAIGN_MANAGED_FIELDS = ['budget_mode', 'daily_budget_base', 'daily_budget_current'];
// Identity — settable at creation, never repointed on update.
const CAMPAIGN_CREATE_ONLY_FIELDS = ['platform', 'platform_campaign_id'];
// Free-form metadata columns editable via either create or update.
const CAMPAIGN_META_FIELDS = [
  'campaign_name', 'campaign_type', 'target_area', 'service_category',
  'target_services', 'intent_type', 'is_branded', 'service_line',
  'monthly_budget', 'metadata',
];

// Returns { ok:true, value } or { ok:false, error }.
function sanitizeCampaignWrite(body, isUpdate) {
  const forbidden = isUpdate
    ? [...CAMPAIGN_MANAGED_FIELDS, ...CAMPAIGN_CREATE_ONLY_FIELDS]
    : CAMPAIGN_MANAGED_FIELDS;
  for (const f of forbidden) {
    if (body[f] !== undefined) {
      return { ok: false, error: `${f} can't be set here — use the dedicated budget/mode/pause/enable/sync endpoints.` };
    }
  }

  // status is settable on create (honored rather than defaulted to active) and
  // on update (the only route to pause/remove a campaign entered by hand —
  // /pause + /enable reject non-google_ads; the route additionally steers a
  // Google campaign's status change to those synced endpoints and refuses one
  // on a synced Meta or Local Services campaign).
  const allow = isUpdate
    ? ['status', ...CAMPAIGN_META_FIELDS]
    : [...CAMPAIGN_CREATE_ONLY_FIELDS, 'status', ...CAMPAIGN_META_FIELDS];
  const out = {};
  for (const key of allow) {
    if (body[key] === undefined) continue;
    out[key] = body[key];
  }

  if (!isUpdate) {
    if (out.platform !== undefined && !CAMPAIGN_PLATFORMS.includes(out.platform)) {
      return { ok: false, error: `platform must be one of: ${CAMPAIGN_PLATFORMS.join(', ')}` };
    }
    // External campaign IDs are numeric; a non-digit value would reach the
    // interpolated GAQL `WHERE campaign.id = ...` in google-ads.js.
    if (out.platform_campaign_id !== undefined && out.platform_campaign_id !== null
        && !/^\d+$/.test(String(out.platform_campaign_id))) {
      return { ok: false, error: 'platform_campaign_id must be digits only' };
    }
  }

  if (out.status !== undefined && !CAMPAIGN_STATUSES.includes(out.status)) {
    return { ok: false, error: `status must be one of: ${CAMPAIGN_STATUSES.join(', ')}` };
  }
  // metadata.budget_hold is the owner's budget switch, and budget_hold_cleared is
  // its release record. Only the hold routes write them: they push the held
  // budget, check the end date and stamp the release. lsa_customer_id is the
  // Local Services sync's mark.
  if (out.metadata != null) {
    const meta = metadataObject(out.metadata);
    const key = [...RESERVED_METADATA_KEYS.keys()].find((k) => Object.prototype.hasOwnProperty.call(meta, k));
    if (key) return { ok: false, error: `${key} can't be set here — ${RESERVED_METADATA_KEYS.get(key)}.` };
  }

  if (out.monthly_budget !== undefined && out.monthly_budget !== null) {
    const n = toFiniteNumber(out.monthly_budget);
    if (!(n >= 0)) return { ok: false, error: 'monthly_budget must be a number ≥ 0' };
    out.monthly_budget = n;
  }

  return { ok: true, value: out };
}

// ad_targets thresholds drive the autonomous capacity→budget cron, so they must
// stay ordered green < yellow < orange within 0–100 and the money/count fields
// must be sane; a mass-assigned capacity_green_max of 200 would read every
// campaign as green and hold budgets at full base regardless of real capacity.
const TARGET_WRITABLE = [
  'min_roas', 'max_cpa', 'min_conversion_rate', 'target_aov',
  'capacity_green_max', 'capacity_yellow_max', 'capacity_orange_max',
  'max_services_per_tech', 'metadata',
];
const TARGET_NONNEG = ['min_roas', 'max_cpa', 'min_conversion_rate', 'target_aov'];
const TARGET_PCT = ['capacity_green_max', 'capacity_yellow_max', 'capacity_orange_max'];

function sanitizeTargetsWrite(body, existing) {
  const out = {};
  for (const key of TARGET_WRITABLE) {
    if (body[key] === undefined) continue;
    out[key] = body[key];
  }
  for (const f of [...TARGET_NONNEG, ...TARGET_PCT]) {
    if (out[f] === undefined || out[f] === null) continue;
    const n = toFiniteNumber(out[f]);
    if (!(n >= 0)) return { ok: false, error: `${f} must be a number ≥ 0` };
    out[f] = n;
  }
  for (const f of TARGET_PCT) {
    if (out[f] !== undefined && out[f] > 100) return { ok: false, error: `${f} must be ≤ 100` };
  }
  if (out.max_services_per_tech !== undefined && out.max_services_per_tech !== null) {
    const n = toFiniteNumber(out.max_services_per_tech);
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: 'max_services_per_tech must be an integer ≥ 1' };
    out.max_services_per_tech = n;
  }
  // Enforce strict green < yellow < orange ordering on the values that will
  // ACTUALLY be in effect for the cron after this write. A field being written
  // as null (clearing it) persists null, and the cron then reads its hard-coded
  // default (`targets?.field || DEFAULT`) — so resolve null/blank to that same
  // default here, not to the old stored value, or a cleared threshold could
  // violate an ordering the request appeared to pass.
  const effThreshold = (field, def) => {
    const has = Object.prototype.hasOwnProperty.call(out, field);
    const raw = has ? out[field] : existing?.[field];
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : def; // null / blank / missing → cron default
  };
  const g = effThreshold('capacity_green_max', 70);
  const y = effThreshold('capacity_yellow_max', 85);
  const o = effThreshold('capacity_orange_max', 95);
  if (!(g < y && y < o)) {
    return { ok: false, error: 'capacity thresholds must satisfy green < yellow < orange' };
  }
  return { ok: true, value: out };
}

// =========================================================================
// CAMPAIGNS CRUD
// =========================================================================

// GET /api/admin/ads/campaigns
router.get('/campaigns', async (req, res, next) => {
  try {
    const campaigns = await db('ad_campaigns')
      .where('status', '!=', 'removed')
      .orderBy('campaign_name');

    // Attach 7d & 30d perf summaries over COMPLETE ET days: the Google sync runs
    // once at 6 AM, so today's row holds midnight-6 AM at most. last7d = the 7
    // days before today (Google's "Last 7 days"); `>= today-7` alone was 8 dates.
    const now = new Date();
    const today = etDateString(now);
    const d7 = etDateString(addETDays(now, -7));
    const d30 = etDateString(addETDays(now, -30));
    const perf7 = await db('ad_performance_daily').where('date', '>=', d7).where('date', '<', today);
    const perf30 = await db('ad_performance_daily').where('date', '>=', d30).where('date', '<', today);

    const enriched = campaigns.map(c => {
      const p7 = perf7.filter(p => p.campaign_id === c.id);
      const p30 = perf30.filter(p => p.campaign_id === c.id);
      const last7d = aggregate(p7);
      const last30d = aggregate(p30);
      const pmaxPresent = c.platform === 'google_lsa' && metadataObject(c.metadata).performance_max_present === true;
      if (pmaxPresent) {
        last7d.cpa = null;
        last30d.cpa = null;
      }
      return {
        ...c,
        last7d,
        last30d,
        ...(pmaxPresent ? {
          performanceMaxPresent: true,
          cpaUnavailable: true,
          cpaUnavailableReason: 'Performance Max ran alongside Local Services — standalone CPA is unavailable',
        } : {}),
      };
    });

    // The Local Service Ads card's lead row; null when it cannot be read.
    const lsaSummary = await require('../services/ads/lsa-summary').lsaSummary(enriched, {
      since: d30,
      until: today,
      // Same lead exclusions as the dashboard's channel ROI (soft-deleted, internal, test).
      excludeRows: (qb) => applyAttributionExclusions(qb, LSA_SUMMARY_EXCLUDE),
    });

    res.json({ campaigns: enriched, lsaSummary });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/campaigns
router.post('/campaigns', requireAdmin, async (req, res, next) => {
  try {
    const clean = sanitizeCampaignWrite(req.body, false);
    if (!clean.ok) return res.status(400).json({ error: clean.error });
    const [campaign] = await db('ad_campaigns').insert(clean.value).returning('*');
    res.json({ campaign });
  } catch (err) { next(err); }
});

// PUT /api/admin/ads/campaigns/:id
router.put('/campaigns/:id', requireAdmin, async (req, res, next) => {
  try {
    const clean = sanitizeCampaignWrite(req.body, true);
    if (!clean.ok) return res.status(400).json({ error: clean.error });
    // A synced platform owns its campaign's status (syncedStatusRefusal); a
    // direct local flip here would drift from the platform until the next sync.
    // A campaign entered by hand has no synced status route, so PUT is the way
    // to retire it.
    if (clean.value.status !== undefined || clean.value.campaign_type !== undefined) {
      const existing = await db('ad_campaigns').where({ id: req.params.id }).first();
      if (!existing) return res.status(404).json({ error: 'Campaign not found' });
      const refusal = clean.value.status !== undefined && syncedStatusRefusal(existing);
      if (refusal) {
        if (clean.value.status !== existing.status) return res.status(400).json({ error: refusal });
        // The platform owns this status, so an unchanged one is not written
        // back: a sync that changes it between this read and the update below
        // must not be undone by the echo.
        delete clean.value.status;
      }
      // Same for the type of the row the Local Services sync owns.
      if (clean.value.campaign_type !== undefined && ownedByLsaSync(existing)) {
        if (clean.value.campaign_type !== existing.campaign_type) return res.status(400).json({ error: LSA_SYNCED_TYPE_REFUSAL });
        delete clean.value.campaign_type;
      }
    }
    let campaign;
    if (clean.value.metadata === undefined) {
      [campaign] = await db('ad_campaigns')
        .where({ id: req.params.id })
        .update({ ...clean.value, updated_at: new Date() })
        .returning('*');
    } else {
      // A metadata replacement keeps the reserved keys (the owner's hold, its
      // release record, the Local Services sync's mark): read them under the
      // row lock so a hold saved meanwhile is not erased.
      campaign = await db.transaction(async (trx) => {
        const locked = await trx('ad_campaigns').where({ id: req.params.id }).forUpdate().first();
        if (!locked) return null;
        const patch = { ...clean.value, updated_at: new Date() };
        const lockedMeta = metadataObject(locked.metadata);
        const kept = Object.fromEntries([...RESERVED_METADATA_KEYS.keys()].filter((k) => lockedMeta[k] !== undefined).map((k) => [k, lockedMeta[k]]));
        if (Object.keys(kept).length) patch.metadata = JSON.stringify({ ...metadataObject(patch.metadata), ...kept });
        const [row] = await trx('ad_campaigns').where({ id: req.params.id }).update(patch).returning('*');
        return row;
      });
    }
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ campaign });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/campaigns/:id/mode
router.post('/campaigns/:id/mode', requireAdmin, async (req, res, next) => {
  try {
    const { mode, reason } = req.body;
    // Mode rewrites budget_mode + daily_budget_current and pushes the new
    // budget to Google Ads when the campaign is linked; refuse Meta
    // (read-only) so the dashboard can't drift from Ads Manager.
    const campaign = await db('ad_campaigns').where({ id: req.params.id }).first();
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (campaign.platform !== 'google_ads') {
      return res.status(400).json({ error: `Budget mode isn't supported for ${campaign.platform} campaigns — manage them in their native Ads Manager.` });
    }
    const result = await getBudgetManager().setMode(req.params.id, mode, reason || 'manual');
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/ads/campaigns/:id/budget
router.post('/campaigns/:id/budget', requireAdmin, async (req, res, next) => {
  try {
    // Validate the amount here for a clean 400 (setBudget also validates as the
    // source-level backstop for its other caller, /advisor/apply). A daily
    // budget must be strictly positive — use mode 'stop' to throttle, not $0.
    const budget = toFiniteNumber(req.body.budget);
    if (!(budget > 0)) {
      return res.status(400).json({ error: 'budget must be a number > 0' });
    }
    if (budget > getBudgetManager().MAX_DAILY_BUDGET) {
      return res.status(400).json({ error: `budget must be ≤ ${getBudgetManager().MAX_DAILY_BUDGET}` });
    }
    // Only Google campaigns have remote control here — refuse Meta (read-only,
    // managed in Ads Manager) BEFORE mutating local budget, so the local row
    // can't drift from the real campaign.
    const campaign = await db('ad_campaigns').where({ id: req.params.id }).first();
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (campaign.platform !== 'google_ads') {
      return res.status(400).json({ error: `Budget control isn't supported for ${campaign.platform} campaigns — manage them in their native Ads Manager.` });
    }
    // setBudget now performs the mode-aware Google push itself (editing the base
    // while a campaign is throttled must not blast the raw new base live), so the
    // route no longer pushes separately with the raw value.
    // requireLivePush: Google takes it or nothing is saved, as with pause and enable below.
    const result = await applyLive(() => getBudgetManager().setBudget(req.params.id, budget, req.body.reason || 'manual', { requireLivePush: true }), res);
    if (result === APPLY_FAILED) return undefined;
    return res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/ads/campaigns/:id/pause
router.post('/campaigns/:id/pause', requireAdmin, async (req, res, next) => {
  try {
    const campaign = await db('ad_campaigns').where({ id: req.params.id }).first();
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (campaign.platform !== 'google_ads') {
      return res.status(400).json({ error: `Pause isn't supported for ${campaign.platform} campaigns — manage them in their native Ads Manager.` });
    }

    // Pause on Google Ads if linked. A linked campaign changes locally ONLY when
    // Google confirms (a null result is a failed call); otherwise nothing changes.
    let googleAdsResult = null;
    if (campaign.platform_campaign_id && getGoogleAds().isConfigured()) {
      googleAdsResult = await getGoogleAds().pauseCampaign(campaign.platform_campaign_id);
      if (!googleAdsResult) {
        return res.status(502).json({ error: 'Google Ads did not confirm the pause. Nothing changed.' });
      }
    }

    // Update local DB
    const [updated] = await db('ad_campaigns')
      .where({ id: req.params.id })
      .update({ status: 'paused', updated_at: new Date() })
      .returning('*');

    res.json({ campaign: updated, googleAdsUpdated: !!googleAdsResult });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/campaigns/:id/enable
router.post('/campaigns/:id/enable', requireAdmin, async (req, res, next) => {
  try {
    const campaign = await db('ad_campaigns').where({ id: req.params.id }).first();
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (campaign.platform !== 'google_ads') {
      return res.status(400).json({ error: `Enable isn't supported for ${campaign.platform} campaigns — manage them in their native Ads Manager.` });
    }

    // Enable on Google Ads if linked. Same rule as pause: no confirmation, no change.
    let googleAdsResult = null;
    if (campaign.platform_campaign_id && getGoogleAds().isConfigured()) {
      googleAdsResult = await getGoogleAds().enableCampaign(campaign.platform_campaign_id);
      if (!googleAdsResult) {
        return res.status(502).json({ error: 'Google Ads did not confirm the restart. Nothing changed.' });
      }
    }

    // Update local DB
    const [updated] = await db('ad_campaigns')
      .where({ id: req.params.id })
      .update({ status: 'active', updated_at: new Date() })
      .returning('*');

    res.json({ campaign: updated, googleAdsUpdated: !!googleAdsResult });
  } catch (err) { next(err); }
});

// =========================================================================
// GAP RULE (GATE_ADS_GAP_RULE: shadow | true) — 7-day open-stop budget rule,
// plus the owner's hold switch. Every route answers 404 gap_rule_off while the
// gate is off, so the dark gate adds no reachable surface.
// =========================================================================
const GAP_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOLD_MAX_DAYS = 60;

function gapRuleMode() {
  const gates = require('../config/feature-gates');
  return typeof gates.adsGapRuleMode === 'function' ? gates.adsGapRuleMode() : 'off';
}

// Returns the mode ('shadow' | 'live'), or answers 404 and returns null.
function requireGapRule(res) {
  const mode = gapRuleMode();
  if (mode === 'off') {
    res.status(404).json({ error: 'gap_rule_off' });
    return null;
  }
  return mode;
}

function metadataObject(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
  }
  return {};
}

function gapDecisionText(decision, win, settings) {
  if (decision === 'base') return `${win.total_open} open stops is at least ${settings.run_at_open}, so the ad runs at its base budget.`;
  if (decision === 'stop') return `${win.total_open} open stops is below ${settings.stop_below_open}, so the ad drops to its 1% floor.`;
  return `${win.total_open} open stops is between ${settings.stop_below_open} and ${settings.run_at_open}, so each campaign keeps its current state.`;
}

// GET /api/admin/ads/gap-rule
router.get('/gap-rule', async (req, res, next) => {
  try {
    const BudgetManager = getBudgetManager();
    const now = new Date();
    const today = etDateString(now);
    const mode = gapRuleMode();
    if (mode === 'off') {
      // Cron honors active stored holds even when GATE_ADS_GAP_RULE is off, so
      // expose active holds (read-only + release) while keeping 404 gap_rule_off
      // when no hold is active.
      const rows = await db('ad_campaigns').where('status', 'active').where('platform', 'google_ads');
      const heldCampaigns = rows
        .map((c) => {
          const hold = BudgetManager.activeBudgetHold(c.metadata, today);
          if (!hold) return null;
          return {
            id: c.id,
            campaign_name: c.campaign_name,
            budget_mode: c.budget_mode,
            daily_budget_current: c.daily_budget_current,
            daily_budget_base: c.daily_budget_base,
            hold: { mode: hold.mode, until: hold.until, set_at: hold.set_at || null, set_by: hold.set_by || null },
          };
        })
        .filter(Boolean);
      if (heldCampaigns.length === 0) return res.status(404).json({ error: 'gap_rule_off' });
      return res.json({ mode: 'off', settings: null, window: null, decision: null, campaigns: heldCampaigns, last_run: null });
    }
    const targets = await db('ad_targets').first();
    const ev = await BudgetManager.evaluateGapRule(now, targets);
    const campaigns = await db('ad_campaigns').where('status', 'active').where('platform', 'google_ads');
    const legacyBranded = typeof BudgetManager.findLegacyAutoThrottledBranded === 'function'
      ? await BudgetManager.findLegacyAutoThrottledBranded(campaigns)
      : [];
    const legacyBrandedIds = new Set(legacyBranded.map((entry) => String(entry.campaign.id)));
    const lastRow = await db('system_settings').where({ key: BudgetManager.GAP_LAST_KEY }).first();
    let lastRun = null;
    try {
      const last = JSON.parse(lastRow?.value || 'null');
      if (last && typeof last === 'object') {
        lastRun = { at: last.at, mode: last.mode, total_open: last.total_open, decision: last.decision };
      }
    } catch { lastRun = null; }
    res.json({
      mode,
      settings: ev.settings,
      window: {
        start: ev.window_start,
        end: ev.window_end,
        days: ev.days.map((d) => ({ ...d, weekday: GAP_WEEKDAYS[BudgetManager.etDateWeekday(d.date)] })),
        total_open: ev.total_open,
        total_limit: ev.total_limit,
        total_stops: ev.total_stops,
      },
      decision: { mode: ev.decision, reason: gapDecisionText(ev.decision, ev, ev.settings) },
      campaigns: campaigns
        .filter((c) => (
          BudgetManager.isCapacityEligibleCampaign(c)
          || Boolean(BudgetManager.activeBudgetHold(c.metadata, today))
          || legacyBrandedIds.has(String(c.id))
        ))
        .map((c) => {
          const hold = BudgetManager.activeBudgetHold(c.metadata, today);
          const releaseOnly = !BudgetManager.isCapacityEligibleCampaign(c);
          const legacyAutoThrottled = legacyBrandedIds.has(String(c.id));
          return {
            id: c.id,
            campaign_name: c.campaign_name,
            budget_mode: c.budget_mode,
            daily_budget_current: c.daily_budget_current,
            daily_budget_base: c.daily_budget_base,
            hold: hold ? { mode: hold.mode, until: hold.until, set_at: hold.set_at || null, set_by: hold.set_by || null } : null,
            ...(releaseOnly ? { release_only: true } : {}),
            ...(legacyAutoThrottled ? { legacy_auto_throttled: true } : {}),
          };
        }),
      last_run: lastRun,
    });
  } catch (err) { next(err); }
});

// PUT /api/admin/ads/gap-rule/settings — any subset of the 6 settings
router.put('/gap-rule/settings', requireAdmin, async (req, res, next) => {
  try {
    if (!requireGapRule(res)) return undefined;
    const BudgetManager = getBudgetManager();
    let settings;
    let invalid = null;
    await db.transaction(async (trx) => {
      const row = await trx('ad_targets').forUpdate().first();
      const checked = BudgetManager.validateGapSettingsPatch(req.body, BudgetManager.normalizeGapSettings(row?.metadata));
      if (!checked.ok) { invalid = checked.error; return; }
      settings = checked.merged;
      // Merge into metadata; every other metadata key stays.
      const metadata = JSON.stringify({ ...metadataObject(row?.metadata), gap_rule: settings });
      if (row) await trx('ad_targets').where({ id: row.id }).update({ metadata, updated_at: new Date() });
      else await trx('ad_targets').insert({ metadata });
    });
    if (invalid) return res.status(400).json({ error: invalid });
    res.json({ settings });
  } catch (err) { next(err); }
});

// Merge-safe write of one campaign's metadata under its row lock.
async function updateCampaignMetadata(campaignId, change) {
  return db.transaction(async (trx) => {
    const row = await trx('ad_campaigns').where({ id: campaignId }).forUpdate().first();
    if (!row) return null;
    const metadata = change(metadataObject(row.metadata));
    const [updated] = await trx('ad_campaigns')
      .where({ id: campaignId })
      .update({ metadata: JSON.stringify(metadata), updated_at: new Date() })
      .returning('*');
    return updated;
  });
}

// POST /api/admin/ads/campaigns/:id/hold — { mode: 'base'|'stop', until: 'YYYY-MM-DD' }
router.post('/campaigns/:id/hold', requireAdmin, async (req, res, next) => {
  try {
    if (!requireGapRule(res)) return undefined;
    const { mode, until } = req.body || {};
    if (mode !== 'base' && mode !== 'stop') {
      return res.status(400).json({ error: "mode must be 'base' or 'stop'." });
    }
    const now = new Date();
    const today = etDateString(now);
    const last = etDateString(addETDays(now, HOLD_MAX_DAYS));
    const isRealDate = typeof until === 'string'
      && /^\d{4}-\d{2}-\d{2}$/.test(until)
      && new Date(`${until}T12:00:00Z`).toISOString().slice(0, 10) === until;
    if (!isRealDate || until < today || until > last) {
      return res.status(400).json({ error: `until must be a real date from ${today} to ${last} (YYYY-MM-DD, Eastern time).` });
    }
    const campaign = UUID_RE.test(req.params.id) ? await db('ad_campaigns').where({ id: req.params.id }).first() : null;
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (campaign.platform !== 'google_ads') {
      return res.status(400).json({ error: `Holds aren't supported for ${campaign.platform} campaigns — manage them in their native Ads Manager.` });
    }
    if (campaign.status !== 'active') {
      return res.status(422).json({ applied: false, error: `"${campaign.campaign_name}" is ${campaign.status || 'not active'} — re-enable it before holding its budget.` });
    }
    if (!getBudgetManager().isCapacityEligibleCampaign(campaign)) {
      return res.status(400).json({ error: `Timed holds only apply to non-branded Google Search campaigns managed by the automatic budget rule ("${campaign.campaign_name}" is not eligible).` });
    }

    const hold = {
      mode,
      until,
      set_at: now.toISOString(),
      set_by: req.technicianId || null,
      reason: `Held ${mode} until ${until} from the portal`,
    };
    // One locked operation: setMode checks the campaign, pushes the mode to
    // Google first (always, even when already in the held mode), then saves the
    // mode AND the hold in the same commit. A failed push or save leaves no
    // hold, and the 2-hour job cannot run between the steps.
    const applied = await applyLive(
      () => getBudgetManager().setMode(campaign.id, mode, `Hold: ${mode} until ${until} (set in the portal)`, { requireLivePush: true, requireActive: true, trigger: 'manual', hold }),
      res,
    );
    if (applied === APPLY_FAILED) return undefined;
    const updated = await db('ad_campaigns').where({ id: campaign.id }).first();
    if (!updated) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ campaign: updated, hold });
  } catch (err) { next(err); }
});

// DELETE /api/admin/ads/campaigns/:id/hold — the next 2-hour run decides.
// If the gap rule gate is off, still allow clearing an ACTIVE stored hold so an
// operator is never trapped by a hold the cron still honors; otherwise 404 gap_rule_off.
router.delete('/campaigns/:id/hold', requireAdmin, async (req, res, next) => {
  try {
    const BudgetManager = getBudgetManager();
    const mode = gapRuleMode();
    const existing = UUID_RE.test(req.params.id)
      ? await db('ad_campaigns').where({ id: req.params.id }).first()
      : null;
    if (mode === 'off') {
      const activeHold = existing && BudgetManager.activeBudgetHold(existing.metadata, etDateString(new Date()));
      if (!activeHold) return res.status(404).json({ error: 'gap_rule_off' });
    }
    if (!existing) return res.status(404).json({ error: 'Campaign not found' });
    // When a hold existed, the same metadata write leaves a release record
    // (budget_hold_cleared) so "who lifted it and when" survives. No ad_budget_log
    // row on capacity-eligible campaigns: a no-change row would trip assertNoChangeSince
    // and the advisor's recent-change checks. For a non-eligible campaign (e.g. branded
    // Search with a legacy throttled hold), the 2-hour cron will never restore it, so
    // atomically restore 'base' mode and clear the hold under the row lock.
    const clearedAt = new Date().toISOString();
    const clearedBy = req.technicianId || null;
    const existingMeta = metadataObject(existing.metadata);
    const hasStoredHold = Boolean(existingMeta.budget_hold);
    if (hasStoredHold && existingMeta.budget_hold?.mode === 'stop'
      && !BudgetManager.isCapacityEligibleCampaign(existing)
      && existing.platform === 'google_ads' && existing.status === 'active'
      && existing.budget_mode === 'stop') {
      const applied = await applyLive(
        () => BudgetManager.setMode(
          existing.id,
          'base',
          'Hold cleared on non-automated campaign — restored to base budget',
          {
            requireLivePush: true,
            requireActive: true,
            trigger: 'manual',
            clearHold: {
              at: clearedAt,
              by: clearedBy,
              requireIneligibleRestore: true,
              expectedMode: existingMeta.budget_hold?.mode || null,
              expectedUntil: existingMeta.budget_hold?.until || null,
            },
          },
        ),
        res,
      );
      if (applied === APPLY_FAILED) return undefined;
      const restored = await db('ad_campaigns').where({ id: existing.id }).first();
      if (!restored) return res.status(404).json({ error: 'Campaign not found' });
      return res.json({ campaign: restored, hold: null });
    }
    const updated = await updateCampaignMetadata(existing.id, (meta) => {
      const { budget_hold: removed, ...rest } = meta;
      if (!removed) return rest;
      // Replaces any older budget_hold_cleared.
      return { ...rest, budget_hold_cleared: { at: clearedAt, by: clearedBy, mode: removed.mode || null, until: removed.until || null } };
    });
    if (!updated) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ campaign: updated, hold: null });
  } catch (err) { next(err); }
});

// Manual syncs. Every step runs with throwOnError, so a failed API call or a
// rolled-back snapshot (e.g. search-term rows for a campaign missing locally)
// is reported, not counted as an empty success. The other steps still run, as
// in the daily crons. Any failed step answers 502 and names the step; a lock
// another sync holds answers 409.
// throwOnSkip: a held Meta step lock throws SYNC_RUNNING instead of returning [].
const META_SYNC_STEPS = [
  { key: 'campaigns', label: 'Campaigns', run: (m) => m.syncCampaigns({ throwOnError: true, throwOnSkip: true }) },
  { key: 'performanceRows', label: 'Performance', run: (m) => m.syncDailyPerformance(7, { throwOnError: true, throwOnSkip: true }) },
];

// rethrow(err) true = stop and let the route answer it (a busy lock).
async function runSyncSteps(steps, target, { rethrow = () => false } = {}) {
  const synced = {};
  const failed = [];
  for (const step of steps) {
    try {
      const rows = await step.run(target);
      synced[step.key] = Array.isArray(rows) ? rows.length : 0;
    } catch (err) {
      if (rethrow(err)) throw err;
      synced[step.key] = 0;
      failed.push({ key: step.key, label: step.label, message: err?.message || 'unknown error' });
    }
  }
  return { synced, failed };
}

function sendSyncResult(res, { synced, failed }) {
  if (!failed.length) return res.json({ success: true, synced });
  return res.status(502).json({
    success: false,
    synced,
    failed: failed.map((f) => f.key),
    error: failed.map((f) => `${f.label} not synced: ${f.message}`).join(' '),
  });
}

const syncBusyError = (platform) => `${platform} sync is already running (the daily job or another manual sync), or the server is busy. Try again in a minute.`;

// POST /api/admin/ads/sync — run the Google Ads daily sync now.
// The same job as the 6 AM cron (ads/google-ads-daily-sync.js: campaigns,
// performance, search terms, the owner's negative word list) under the cron's
// lock and job_health row ('google-ads-sync'): the two never overlap, and a
// cron tick that finds this run holding the lock is covered by it. try-lock: a
// held lock answers 409 with nothing synced.
router.post('/sync', requireAdmin, async (req, res, next) => {
  try {
    if (!getGoogleAds().isConfigured()) {
      return res.status(400).json({ error: 'Google Ads API not configured. Set GOOGLE_ADS_* environment variables.' });
    }
    const { runExclusive } = require('../utils/cron-lock');
    const { runGoogleAdsDailySync } = require('../services/ads/google-ads-daily-sync');
    let result;
    try {
      result = await runExclusive('google-ads-sync', () => runGoogleAdsDailySync());
    } catch (err) {
      if (err?.syncResult) return sendSyncResult(res, err.syncResult);
      throw err;
    }
    if (result?.skipped) return res.status(409).json({ success: false, error: syncBusyError('Google Ads') });
    return sendSyncResult(res, result);
  } catch (err) { next(err); }
});

// POST /api/admin/ads/sync/meta — pull Meta (Facebook/Instagram) campaigns +
// daily insights into ad_campaigns/ad_performance_daily (platform='facebook').
// Each Meta step takes its own cron lock inside meta-ads.js (meta-ads-campaigns,
// meta-ads-performance); a held lock answers 409 instead of an empty success.
router.post('/sync/meta', requireAdmin, async (req, res, next) => {
  try {
    const meta = getMetaAds();
    if (!meta.isConfigured()) {
      return res.status(400).json({ error: 'Meta Ads API not configured. Set META_ADS_ACCESS_TOKEN + META_ADS_ACCOUNT_ID.' });
    }
    const isBusy = (err) => Boolean(meta.SYNC_RUNNING) && err?.code === meta.SYNC_RUNNING;
    let result;
    try {
      result = await runSyncSteps(META_SYNC_STEPS, meta, { rethrow: isBusy });
    } catch (err) {
      if (isBusy(err)) return res.status(409).json({ success: false, error: syncBusyError('Meta Ads') });
      throw err;
    }
    return sendSyncResult(res, result);
  } catch (err) { next(err); }
});

// GET /api/admin/ads/sync-status — last-sync health per ad platform, read from
// job_health (written by runExclusive around the daily syncs). The PPC
// dashboard shows it so a dead sync no longer reads as "no data".
const SYNC_JOBS = [
  { platform: 'google_ads', job: 'google-ads-sync', configured: () => require('../services/ads/google-ads-config').isConfigured() },
  { platform: 'facebook', job: 'meta-ads-campaigns', configured: () => getMetaAds().isConfigured() },
  { platform: 'facebook', job: 'meta-ads-performance', configured: () => getMetaAds().isConfigured() },
  // google-lsa.js loads the Google Ads SDK only when a sync runs, not here.
  { platform: 'google_lsa', job: 'google-lsa-sync', configured: () => require('../services/ads/google-lsa').isConfigured() },
];
router.get('/sync-status', async (req, res, next) => {
  try {
    const rows = await db('job_health').whereIn('job_name', SYNC_JOBS.map((j) => j.job));
    const byJob = new Map(rows.map((r) => [r.job_name, r]));
    const syncs = SYNC_JOBS.map(({ platform, job, configured }) => {
      const r = byJob.get(job);
      return {
        platform,
        job,
        configured: !!configured(),
        last_success_at: r?.last_success_at ? new Date(r.last_success_at).toISOString() : null,
        last_status: r?.last_status || null,
        // job_health already masks digit runs; keep it short for the UI.
        last_error: r?.last_error ? String(r.last_error).slice(0, 200) : null,
        consecutive_failures: Number(r?.consecutive_failures) || 0,
      };
    });
    res.json({ syncs });
  } catch (err) { next(err); }
});

// GET /api/admin/ads/health — the read-only Ad health card on Ads → Dashboard (owner 2026-11-04, PPC gap page
// option A): live serving status, disapprovals, conversion uploads and a 30-day who-changed-what timeline. It only
// reads.
let _adsHealth;
function getAdsHealth() { return _adsHealth || (_adsHealth = require('../services/ads/ads-health')); }
router.get('/health', async (req, res, next) => {
  try {
    return res.json(await getAdsHealth().buildAdsHealth());
  } catch (err) { return next(err); }
});

// GET /api/admin/ads/route-fill — read-only autonomous Route Fill status, monthly spend watch,
// safety guards, and separated watch-only vs real Google budget change history (owner 2026-12-20).
let _routeFillStatus;
function getRouteFillStatus() { return _routeFillStatus || (_routeFillStatus = require('../services/ads/route-fill-status')); }
router.get('/route-fill', async (req, res, next) => {
  try {
    // The Local Services agent comes with it, so the screen asks no fourth time. When it cannot be read, the rest still shows.
    const [status, lsaAgent] = await Promise.all([
      getRouteFillStatus().buildRouteFillStatus(),
      require('../services/ads/lsa-gap-fill').loadAgentPanel().catch((err) => { logger.error(`[ads] Local Services agent panel: ${err.message}`); return { failed: true }; }),
    ]);
    return res.json({ ...status, lsaAgent });
  } catch (err) { return next(err); }
});

// GET /api/admin/ads/lsa-simulation — read-only: the practice Local Services ad on the newest real callers, then the real
// ad next to it (owner 2026-12-21). null after Jan 31, 2027.
let _lsaSimulation;
function getLsaSimulation() { return _lsaSimulation || (_lsaSimulation = require('../services/ads/lsa-simulation')); }
router.get('/lsa-simulation', async (req, res, next) => {
  try {
    return res.json(await getLsaSimulation().buildLsaSimulation());
  } catch (err) { return next(err); }
});

// GET /api/admin/ads/charts?period=90d: the charts at the top of the PPC Dashboard tab
router.get('/charts', sendCharts('90d', (period) => require('../services/ads/ppc-charts').ppcCharts(period)));

// GET /api/admin/ads/keyword-ideas?keywords=pest+control+bradenton,termite+inspection&geo=bradenton,sarasota&limit=50
// Read-only Google Ads Keyword Planner lookup scoped to SWFL (English) by default.
let _keywordPlanner;
function getKeywordPlanner() {
  return _keywordPlanner || (_keywordPlanner = require('../services/ads/google-keyword-planner'));
}
function parseCsvQueryParam(raw) {
  if (raw == null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .flatMap((item) => String(item).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}
router.get('/keyword-ideas', async (req, res, next) => {
  try {
    const keywords = parseCsvQueryParam(req.query.keywords);
    const geoTargets = parseCsvQueryParam(req.query.geo);
    const url = req.query.url ? String(req.query.url).trim() : null;
    if (!keywords.length && !url) {
      return res.status(400).json({ error: 'Provide keywords (comma-separated) or url' });
    }
    const rawLimit = req.query.limit ?? req.query.pageSize;
    const pageSize = rawLimit !== undefined ? Math.min(Math.max(parseInt(rawLimit, 10) || 50, 1), 200) : 50;
    const result = await getKeywordPlanner().generateKeywordIdeas({
      keywords,
      url,
      geoTargets: geoTargets.length ? geoTargets : null,
      pageSize,
      pageToken: req.query.pageToken ? String(req.query.pageToken) : null,
    });
    return res.json(result);
  } catch (err) {
    if (err?.statusCode === 400 || err?.statusCode === 502) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    return next(err);
  }
});

// =========================================================================
// GOOGLE ADS CALL REPORTING BRIDGE
// =========================================================================

// GET /api/admin/ads/call-bridge?period=30d
router.get('/call-bridge', async (req, res, next) => {
  try {
    const periodDays = parseInt(String(req.query.period || '30d').replace('d', ''), 10) || 30;
    const limit = parseInt(req.query.limit, 10) || 200;
    const result = await getGoogleCallBridge().previewBridge({ days: periodDays, limit });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/ads/call-bridge/apply
// Serialized with the 6:20 cron (bridge claim + unclaimed→organic fallback)
// under the SAME lease: a manual apply repoints leads.lead_source_id before it
// writes the paid funnel row, and the fallback sweeping concurrently off a
// stale selection could insert an organic row the paid write can't flip.
// try-lock semantics: if the cron holds the lease, the manual apply returns
// 409 rather than waiting — re-run it a minute later.
router.post('/call-bridge/apply', requireAdmin, async (req, res, next) => {
  try {
    const { runExclusive } = require('../utils/cron-lock');
    const periodDays = parseInt(String(req.body.period || '30d').replace('d', ''), 10) || 30;
    const limit = parseInt(req.body.limit, 10) || 200;
    // recordHealth: false (codex P2, PR #3303 r17) — the lease is shared
    // with the 6:20 cron for SERIALIZATION only. This manual run executes
    // just applyBridge, so letting it write job_health would clear the
    // combined job's last_error/consecutive_failures after a partial
    // success while the organic fallback and transfer sweep stay stalled.
    const result = await runExclusive('google-call-bridge-organic', () => (
      getGoogleCallBridge().applyBridge({ days: periodDays, limit })
    ), { recordHealth: false });
    if (result?.skipped && result?.reason) {
      return res.status(409).json({ error: 'Call matching is already running. Try again in a minute.' });
    }
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// SERVICE-LINE ANALYTICS
// =========================================================================

// Leads the ads paid for since a day (ad-results' own rule), without deleted leads and test records. Leads from Google
// search, a friend or the website cost no ad money and say nothing about what the ads bring in.
const paidLeadsSince = (since) => db('ad_service_attribution as asa').where('asa.lead_date', '>=', since)
  .modify(whereAdLead).modify(applyAttributionExclusions, LSA_SUMMARY_EXCLUDE)
  .orderBy('asa.lead_date', 'desc').select('asa.*', 'l.service_interest as asked_for');

// What to make of a kind of job. A kind without the number it is judged by gets no words.
const BUCKET_VERDICTS = {
  recurring: { by: 'ltvToCAC', good: (ratio) => ratio > 10, yes: 'Strong: the 12-month value justifies a higher cost per booked job', no: 'Monitor: the 12-month value could be higher for what a booked job costs' },
  one_time_entry: { by: 'roas', good: (roas) => roas >= 3, yes: 'Good: fast close, decent margin. Push WaveGuard conversion.', no: 'Marginal: review the cost per booked job and how many leads book' },
  high_ticket_specialty: { by: 'roas', good: (roas) => roas >= 4, yes: 'High value: fewer leads but massive ticket. Worth the higher cost per booked job.', no: 'Low volume: expand keyword coverage' },
  lawn_seasonal: { by: 'roas', good: (roas) => roas >= 2, yes: 'Seasonal opportunity: time-limited upside', no: 'Marginal: better as upsell to existing customers than standalone ad target.' },
};
function verdictOf(bucket, ratios) {
  const rule = BUCKET_VERDICTS[bucket];
  const ratio = rule && ratios[rule.by];
  if (ratio == null) return '';
  return rule.good(ratio) ? rule.yes : rule.no;
}

// GET /api/admin/ads/service-lines?period=30d
router.get('/service-lines', async (req, res, next) => {
  try {
    const periodDays = parseInt(req.query.period?.replace('d', '') || 30);
    // Leads are live, so the window ends today: "7d" = today and the 6 days
    // before it (`>= today-7` was 8 dates).
    const since = etDateString(addETDays(new Date(), -(periodDays - 1)));

    const attributions = await paidLeadsSince(since);

    // By bucket
    const buckets = {};
    const byService = {};

    for (const a of attributions) {
      const { service: svc, bucket } = reportedService(a, a.lead_id ? primaryServiceInterest(a.asked_for) : undefined);

      // Bucket aggregation
      if (!buckets[bucket]) {
        buckets[bucket] = { bucket, services: new Set(), leads: 0, booked: 0, completed: 0, adSpend: 0, bookedRevenue: 0, completedRevenue: 0, grossProfit: 0, ltvTotal: 0, recurringCount: 0 };
      }
      const b = buckets[bucket];
      b.services.add(formatServiceName(svc));
      b.leads++;
      if (['booked', 'completed'].includes(a.funnel_stage)) { b.booked++; b.bookedRevenue += parseFloat(a.booked_amount || 0); }
      if (a.funnel_stage === 'completed') { b.completed++; b.completedRevenue += parseFloat(a.completed_revenue || 0); b.grossProfit += parseFloat(a.gross_profit || 0); }
      b.adSpend += parseFloat(a.ad_cost || 0);
      if (a.is_recurring && a.projected_ltv_12mo) { b.ltvTotal += parseFloat(a.projected_ltv_12mo); b.recurringCount++; }

      // Per-service aggregation
      if (!byService[svc]) {
        byService[svc] = { service: formatServiceName(svc), leads: 0, booked: 0, completed: 0, adSpend: 0, completedRevenue: 0, ltvTotal: 0, recurringCount: 0, grossProfit: 0 };
      }
      const s = byService[svc];
      s.leads++;
      if (['booked', 'completed'].includes(a.funnel_stage)) s.booked++;
      if (a.funnel_stage === 'completed') { s.completed++; s.completedRevenue += parseFloat(a.completed_revenue || 0); s.grossProfit += parseFloat(a.gross_profit || 0); }
      s.adSpend += parseFloat(a.ad_cost || 0);
      if (a.is_recurring && a.projected_ltv_12mo) { s.ltvTotal += parseFloat(a.projected_ltv_12mo); s.recurringCount++; }
    }

    // Format bucket output
    const byBucket = Object.values(buckets).map(b => {
      const leadToBookRate = b.leads > 0 ? round(b.booked / b.leads * 100, 1) : 0;
      const bookToCompleteRate = b.booked > 0 ? round(b.completed / b.booked * 100, 1) : 0;
      const costPerLead = b.adSpend > 0 ? round(b.adSpend / b.leads, 2) : null;
      const costPerBookedJob = b.adSpend > 0 && b.booked > 0 ? round(b.adSpend / b.booked, 2) : null;
      const roas = b.adSpend > 0 ? round(b.completedRevenue / b.adSpend, 1) : null;
      const avgTicket = b.completed > 0 ? round(b.completedRevenue / b.completed, 0) : 0;
      const grossMargin = b.completedRevenue > 0 ? round(b.grossProfit / b.completedRevenue * 100, 1) : 0;
      const projectedLTV12mo = b.ltvTotal;
      const ltvToCAC = b.recurringCount > 0 && costPerBookedJob > 0 ? round((b.ltvTotal / b.recurringCount) / costPerBookedJob, 1) : null;

      const verdict = verdictOf(b.bucket, { roas, ltvToCAC });

      return {
        bucket: b.bucket, services: Array.from(b.services), leads: b.leads, booked: b.booked, completed: b.completed,
        leadToBookRate, bookToCompleteRate, adSpend: round(b.adSpend, 2), costPerLead, costPerBookedJob,
        bookedRevenue: round(b.bookedRevenue, 2), completedRevenue: round(b.completedRevenue, 2),
        roas, avgTicket, grossMargin, projectedLTV12mo: round(projectedLTV12mo, 0), ltvToCAC, verdict,
      };
    }).sort((a, b) => b.completedRevenue - a.completedRevenue);

    // Format per-service output
    const bySpecificService = Object.values(byService).map(s => {
      const closeRate = s.leads > 0 ? round(s.booked / s.leads * 100, 1) : 0;
      const avgTicket = s.completed > 0 ? round(s.completedRevenue / s.completed, 0) : 0;
      const cpa = s.adSpend > 0 && s.booked > 0 ? round(s.adSpend / s.booked, 2) : null;
      const roas = s.adSpend > 0 ? round(s.completedRevenue / s.adSpend, 1) : null;
      const margin = s.completedRevenue > 0 ? round(s.grossProfit / s.completedRevenue * 100, 0) : null;
      const ltv12mo = s.recurringCount > 0 ? round(s.ltvTotal / s.recurringCount, 0) : null;
      const ltvROAS = ltv12mo && s.adSpend > 0 ? round(s.ltvTotal / s.adSpend, 1) : null;

      return {
        service: s.service, leads: s.leads, booked: s.booked, closeRate, avgTicket,
        adSpend: round(s.adSpend, 2), cpa, roas, margin, ltv12mo, ltvROAS,
      };
    }).sort((a, b) => b.leads - a.leads);

    res.json({ byBucket, bySpecificService, period: `${periodDays}d`, totalLeads: attributions.length });
  } catch (err) { next(err); }
});

// GET /api/admin/ads/funnel?period=30d
router.get('/funnel', async (req, res, next) => {
  try {
    const periodDays = parseInt((req.query.period || '90d').replace('d', ''));
    const since = etDateString(addETDays(new Date(), -(periodDays - 1)));

    // What the ad platforms charged: a lead's own ad_cost is a share of its month, and a month without a lead has none.
    const [records, spend] = await Promise.all([
      paidLeadsSince(since),
      db('ad_performance_daily').where('date', '>=', since).sum('cost as total').first(),
    ]);

    const stages = { lead: 0, contacted: 0, estimate_sent: 0, estimate_viewed: 0, booked: 0, completed: 0, lost: 0 };
    const totalSpend = parseFloat(spend?.total || 0);
    let totalRevenue = 0, totalProfit = 0;

    for (const r of records) {
      stages[r.funnel_stage] = (stages[r.funnel_stage] || 0) + 1;
      totalRevenue += parseFloat(r.completed_revenue || 0);
      totalProfit += parseFloat(r.gross_profit || 0);
    }

    res.json({
      funnel: stages,
      totalLeads: records.length,
      totalSpend: round(totalSpend, 2),
      totalRevenue: round(totalRevenue, 2),
      totalProfit: round(totalProfit, 2),
      roas: totalSpend > 0 ? round(totalRevenue / totalSpend, 1) : null,
    });
  } catch (err) { next(err); }
});

// =========================================================================
// AI ADVISOR
// =========================================================================

// GET /api/admin/ads/advisor — latest report
router.get('/advisor', async (req, res, next) => {
  try {
    const report = await db('ad_advisor_reports').orderBy('date', 'desc').first();
    if (!report) return res.json({ report: null });
    res.json({ report: { ...report, report_data: typeof report.report_data === 'string' ? JSON.parse(report.report_data) : report.report_data } });
  } catch (err) { next(err); }
});

// GET /api/admin/ads/advisor/history
router.get('/advisor/history', async (req, res, next) => {
  try {
    const reports = await db('ad_advisor_reports')
      .orderBy('date', 'desc')
      .limit(30)
      .select('id', 'date', 'grade', 'recommendation_count', 'waste_alert_count', 'applied_count', 'created_at');
    res.json({ reports });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/advisor/generate — manually trigger
router.post('/advisor/generate', requireAdmin, async (req, res, next) => {
  try {
    const advice = await getCampaignAdvisor().generateDailyAdvice();
    // The AI was unavailable and today's report was left in place: report the
    // failure rather than a replacement the client would render.
    if (advice?.kept_existing_report) {
      return res.status(503).json({ error: "AI advisor unavailable — today's existing report was kept." });
    }
    res.json({ report: advice });
  } catch (err) { next(err); }
});

// =========================================================================
// NEGATIVE KEYWORDS (owner plan A, 2026-11-02; GATE_ADS_NEGATIVES)
// =========================================================================
// The owner's word list goes to Google Ads as phrase negatives on every linked campaign; each ads-advisor word waits for
// an Add or Decline (here, or on its bell row); every block can be undone. All of it is one server step
// (services/ads/negative-keyword-actions.js), the same one the bell buttons run. Sends nothing to a customer, moves no
// money. Gate off: every route answers 404. Refusals: 409 { error, message }; Google did not answer or refused: 502;
// bad input: 422 { error: 'invalid' | 'protected', message }.
let _negatives;
function getNegatives() { return _negatives || (_negatives = require('../services/ads/negative-keyword-actions')); }

router.use('/negatives', (req, res, next) => {
  if (require('../config/feature-gates').adsNegativesLive() !== true) return res.status(404).json({ error: 'not_found' });
  return next();
});

const NEGATIVE_BAD_GATEWAY = new Set(['google_error', 'google_unavailable']);
// A word typed on the list that is empty, too long or a brand / service / city word is bad input (422). The same code on
// a decide is a refusal (409): that word was already declined.
function negativeRefusal(res, result, { typed = false } = {}) {
  if (result.code === 'off') return res.status(404).json({ error: 'not_found' });
  const badInput = result.code === 'invalid' || (typed && result.code === 'protected');
  const status = NEGATIVE_BAD_GATEWAY.has(result.code) ? 502 : badInput ? 422 : 409;
  return res.status(status).json({ error: result.code, message: result.message });
}

// GET /api/admin/ads/negatives — the owner's words, the advisor words waiting on a yes, and the decided log
router.get('/negatives', async (req, res, next) => {
  try {
    res.json(await getNegatives().listNegatives());
  } catch (err) { next(err); }
});

// POST /api/admin/ads/negatives/words { text } — put a word on the list and send it to Google
router.post('/negatives/words', async (req, res, next) => {
  try {
    if (typeof req.body?.text !== 'string') return res.status(422).json({ error: 'invalid', message: getNegatives().MESSAGES.invalid });
    const result = await getNegatives().addOwnerWord(req.body.text, { by: req.technicianId });
    if (!result.ok) return negativeRefusal(res, result, { typed: true });
    res.json({ word: result.word });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/negatives/words/:id/remove — take a word off the list and out of Google
router.post('/negatives/words/:id/remove', async (req, res, next) => {
  try {
    const result = await getNegatives().removeOwnerWord(req.params.id, { by: req.technicianId });
    if (!result.ok) return negativeRefusal(res, result);
    res.json({ word: result.word, failed: result.failed });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/negatives/:id/decide { decision: 'add' | 'decline' } — an advisor word
router.post('/negatives/:id/decide', async (req, res, next) => {
  try {
    const decision = req.body?.decision;
    if (decision !== 'add' && decision !== 'decline') {
      return res.status(422).json({ error: 'invalid', message: 'The decision must be add or decline.' });
    }
    const result = await getNegatives().decideSuggestion(req.params.id, decision, { by: req.technicianId });
    if (!result.ok) return negativeRefusal(res, result);
    res.json({ state: result.state, message: result.message });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/negatives/:id/undo — take a block back out of Google
router.post('/negatives/:id/undo', async (req, res, next) => {
  try {
    const result = await getNegatives().undoNegative(req.params.id, { by: req.technicianId });
    if (!result.ok) return negativeRefusal(res, result);
    res.json({ state: result.state, message: result.message });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/advisor/apply — apply a recommendation
// Only budget/mode recommendations map to an automated change; everything else
// (add_negative, bid/keyword/SEO/GBP actions) is advisory and returns
// applied:false so the UI never claims an action it didn't take. Applies only
// when the campaign resolves and a concrete value is present; increments the
// day's applied_count only on a genuine apply.
// Runs a budget-manager call made with requireLivePush and maps its typed
// failures onto the honest applied:false contract ('live_push_unavailable' →
// 422, 'live_push_failed' → 502). Push-first means NOTHING was persisted on
// either failure — the reconcile cron has no recorded intent to retry later.
const APPLY_FAILED = Symbol('apply-failed');
async function applyLive(fn, res) {
  try {
    return await fn();
  } catch (err) {
    if (err.code === 'live_push_unavailable') {
      res.status(422).json({ applied: false, error: err.message });
      return APPLY_FAILED;
    }
    if (err.code === 'live_push_failed' || err.code === 'live_push_rolled_back' || err.code === 'live_push_ambiguous') {
      res.status(502).json({ applied: false, error: err.message });
      return APPLY_FAILED;
    }
    if (err.code === 'mode_conflict' || err.code === 'recent_change') {
      res.status(409).json({ applied: false, error: err.message });
      return APPLY_FAILED;
    }
    if (err.code === 'hold_not_eligible') {
      res.status(400).json({ applied: false, error: err.message });
      return APPLY_FAILED;
    }
    if (['campaign_inactive', 'mode_noop', 'budget_noop', 'budget_out_of_bounds', 'budget_unbounded', 'budget_direction_invalid', 'budget_cap_exceeded'].includes(err.code)) {
      res.status(422).json({ applied: false, error: err.message });
      return APPLY_FAILED;
    }
    throw err;
  }
}

router.post('/advisor/apply', requireAdmin, async (req, res, next) => {
  try {
    const { action, campaignId, campaignName, value, reason } = req.body;
    // ad_budget_log.reason is varchar(255) and the client sends the model's
    // rec prose — an oversized reason would fail the audit insert AFTER the
    // live push and force a pointless compensating rollback, permanently
    // blocking that rec from applying.
    const auditReason = String(reason || '').trim().slice(0, 255);

    const isBudgetAction = action === 'increase_budget' || action === 'decrease_budget';
    if (!isBudgetAction && action !== 'change_mode') {
      // add_negative / adjust_bid / SEO / GBP / etc. — no automated action yet.
      return res.json({ applied: false, manual: true, note: 'This recommendation needs a manual change (no automated action for it yet).' });
    }

    // The Apply confirm shows campaignName — an id-only request would let a
    // spend change go through without the admin ever seeing which campaign
    // it targets (the advisor normalizer strips such recs; this is the
    // server-side backstop).
    if (!String(campaignName || '').trim()) {
      return res.status(422).json({ applied: false, error: 'This recommendation carries no campaign name — apply it manually from the campaign editor.' });
    }
    // Prefer the stable id the advisor now carries; a bare name is a fallback
    // for older stored reports. campaign_name is NOT unique (Google vs Meta
    // rows, duplicated experiments), so a name matching more than one row is
    // rejected rather than mutating whichever row Postgres returns first.
    // The id is model output: a malformed one (not UUID-shaped) would 22P02
    // the uuid column into a 500, so it's ignored in favor of the name.
    const usableId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(campaignId || ''))
      ? campaignId : null;
    let campaign = null;
    if (usableId) {
      campaign = await db('ad_campaigns').where({ id: usableId }).first();
    } else if (campaignName) {
      const matches = await db('ad_campaigns')
        .whereRaw('lower(campaign_name) = ?', [String(campaignName).toLowerCase()])
        .select('*');
      if (matches.length > 1) {
        return res.status(422).json({ applied: false, error: `More than one campaign is named "${campaignName}" — apply this manually to the right one.` });
      }
      campaign = matches[0] || null;
    }
    if (!campaign) {
      return res.status(422).json({ applied: false, error: `Couldn't find a campaign named "${campaignName || ''}" to apply this to — adjust it manually.` });
    }
    // The advisor sees every platform's rows, but only Google campaigns are
    // remotely controllable (the budget manager throws on the rest — that
    // must surface as an honest "can't", not a 500).
    if (campaign.platform !== 'google_ads') {
      return res.status(422).json({ applied: false, manual: true, error: `"${campaign.campaign_name}" is a ${campaign.platform} campaign managed outside this dashboard — apply this in its own Ads Manager.` });
    }
    // The advisor sees every non-removed status; a paused campaign must not
    // take a budget/mode change that would silently revive it later with an
    // advisor-selected value.
    if (campaign.status !== 'active') {
      return res.status(422).json({ applied: false, error: `"${campaign.campaign_name}" is ${campaign.status || 'not active'} — re-enable it before applying advisor changes.` });
    }
    // The id is model output too: a rec can carry campaign A's id under
    // campaign B's name. The card shows the NAME, so a mismatch means the
    // click would mutate a different campaign than the admin approved.
    if (usableId && campaignName
      && String(campaign.campaign_name).toLowerCase() !== String(campaignName).toLowerCase()) {
      return res.status(422).json({ applied: false, error: `This recommendation's campaign id resolves to "${campaign.campaign_name}", not "${campaignName}" — the advisor mislabeled it. Apply the change manually.` });
    }

    // Same 7-day no-repeat/no-reversal rule the advisor applies when it
    // writes the report, rechecked by the budget manager under the campaign
    // row lock: a change logged after the report (capacity cron, manual edit,
    // an earlier Apply) makes its one-click recommendation stale.
    const requireNoChangeSince = new Date(Date.now() - 7 * 86400000);

    let result;
    if (isBudgetAction) {
      const amount = toFiniteNumber(value);
      if (!(amount > 0)) {
        return res.status(422).json({ applied: false, error: 'This recommendation has no concrete target budget — set the budget manually.' });
      }
      // A throttled campaign ('spent'/'stop') deliberately runs a mode-derived
      // budget (frozen current / 1% of base), so setBudget would record the
      // new BASE but push the throttled amount — not the target this rec
      // claims. Applying it would report "$X/day set" while Google keeps the
      // cap. Mode changes go through change_mode recs; budget edits on a
      // throttled campaign are a manual, eyes-open action.
      if (campaign.budget_mode && campaign.budget_mode !== 'base') {
        return res.status(422).json({ applied: false, error: `"${campaign.campaign_name}" is throttled in "${campaign.budget_mode}" mode, so a new daily budget wouldn't take effect. Apply a change_mode recommendation (or set the mode to base) first, or edit the budget manually.` });
      }
      // Safety bound on AI-supplied budgets: apply_value is unvalidated model
      // output, and the card's prose can say "$30" while the value is 3000.
      // One click moves a budget at most 3× in either direction from the
      // campaign's known base (falling back to the current daily budget);
      // with NO recorded budget there is nothing trustworthy to bound an AI
      // number against, so the change is manual-only. Anything larger goes
      // through the manual budget editor, where the number is typed by hand.
      const baseBudget = toFiniteNumber(campaign.daily_budget_base);
      const boundRef = baseBudget > 0 ? baseBudget : toFiniteNumber(campaign.daily_budget_current);
      if (!(boundRef > 0)) {
        return res.status(422).json({ applied: false, error: 'This campaign has no recorded daily budget to sanity-check an AI-suggested amount against — set the budget manually in the campaign editor.' });
      }
      if (amount > boundRef * 3 || amount < boundRef / 3) {
        return res.status(422).json({ applied: false, error: `Refusing to one-click a budget change from $${boundRef}/day to $${amount}/day (more than a 3× move) — if that's really intended, set it in the campaign's budget editor.` });
      }
      // Known no-op (stale report / re-apply after success): base AND current
      // already match the target — counting it as applied would be the same
      // false green. A same-base apply with DRIFTED current stays allowed:
      // that push reconciles the live budget back to the recorded base.
      const currentNum = toFiniteNumber(campaign.daily_budget_current);
      if (amount === baseBudget && amount === currentNum) {
        return res.status(422).json({ applied: false, error: `"${campaign.campaign_name}" is already at $${amount}/day — nothing to apply.` });
      }
      // Direction sanity check (W16): verify against BOTH base and current live budget so
      // decrease_budget can never raise a manually lowered live budget and increase_budget can never lower it.
      const liveRef = Number.isFinite(currentNum) && currentNum > 0 ? currentNum : boundRef;
      const isReconcileUp = Number.isFinite(baseBudget) && amount === baseBudget && liveRef < amount;
      if (action === 'increase_budget' && ((amount <= boundRef && !isReconcileUp) || amount <= liveRef)) {
        return res.status(422).json({ applied: false, error: `Refusing increase_budget to $${amount}/day because it does not increase the current $${liveRef}/day live budget (base $${boundRef}/day).` });
      }
      if (action === 'decrease_budget' && (amount >= boundRef || amount >= liveRef)) {
        return res.status(422).json({ applied: false, error: `Refusing decrease_budget to $${amount}/day because it does not decrease the current $${liveRef}/day live budget (base $${boundRef}/day).` });
      }
      const requireDirection = action === 'increase_budget' ? 'increase' : 'decrease';
      result = await applyLive(() => getBudgetManager().setBudget(campaign.id, amount, auditReason || `Advisor: ${action}`, { requireLivePush: true, requireBaseMode: true, requireActive: true, requireBoundFactor: 3, requireDirection, requireNoChangeSince, trigger: 'advisor' }), res);
      if (result === APPLY_FAILED) return undefined;
    } else {
      if (!['base', 'spent', 'stop'].includes(value)) {
        return res.status(422).json({ applied: false, error: 'This recommendation has no concrete mode (base/spent/stop) — set the mode manually.' });
      }
      // A rec targeting the mode the campaign is already in is a no-op — the
      // fallback advisor emits STOP for every low-ROAS campaign without
      // checking, and reporting "applied" for zero state change is the same
      // false green this endpoint exists to prevent.
      if (value === campaign.budget_mode) {
        return res.status(422).json({ applied: false, error: `"${campaign.campaign_name}" is already in ${value} mode — nothing to apply.` });
      }
      result = await applyLive(() => getBudgetManager().setMode(campaign.id, value, auditReason || `Advisor: set ${value}`, { requireLivePush: true, requireActive: true, requireNoChangeSince, trigger: 'advisor' }), res);
      if (result === APPLY_FAILED) return undefined;
    }

    // Count only genuinely-applied actions against today's report. Reporting
    // only: the live mutation is already done, so a transient failure here
    // must not flip the response to "not applied" (the admin would retry and
    // push the same change live twice).
    try {
      await db('ad_advisor_reports')
        .where({ date: etDateString() })
        .increment('applied_count', 1);
    } catch (err) {
      logger.warn(`[ads] advisor apply succeeded but applied_count increment failed: ${err.message}`);
    }

    res.json({ applied: true, result });
  } catch (err) { next(err); }
});

// =========================================================================
// CAPACITY HEATMAP
// =========================================================================

// GET /api/admin/ads/capacity-heatmap
router.get('/capacity-heatmap', async (req, res, next) => {
  try {
    const result = await getBudgetManager().getWeeklyHeatmap();
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// AD ATTRIBUTION FOR REVENUE PAGE
// =========================================================================

// Row exclusions for the Local Service Ads lead row on the campaigns list,
// mirroring the dashboard lead-funnel handler's parity rules (soft-deleted leads
// drop out; internal/test names excluded via the linked lead OR customer — both
// joins LEFT and the name expressions COALESCE to '', so unlinked rows are never
// silently dropped). fetchChannelAttribution does not apply them (aligning it is
// a separate owner decision).
function applyAttributionExclusions(qb, exclude) {
  if (!exclude) return qb;
  qb.leftJoin('leads as l', 'l.id', 'asa.lead_id')
    .leftJoin('customers as c', 'c.id', 'asa.customer_id');
  if (exclude.deletedLeads) qb.whereRaw('(asa.lead_id IS NULL OR l.deleted_at IS NULL)');
  const names = exclude.internalNames || [];
  if (names.length) {
    const marks = names.map(() => '?').join(',');
    qb.whereRaw(
      `LOWER(COALESCE(l.first_name, '') || ' ' || COALESCE(l.last_name, '')) NOT IN (${marks})`,
      names,
    ).whereRaw(
      `LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')) NOT IN (${marks})`,
      names,
    );
  }
  return qb;
}

// The exclusions the Local Service Ads lead row on the campaigns list uses.
const LSA_SUMMARY_EXCLUDE = { deletedLeads: true, internalNames: INTERNAL_TEST_CUSTOMERS };

// Shared channel attribution: completed-lead revenue/GP/customers + TRUE platform
// spend (ad_performance_daily by platform, so a paid channel-month with spend but
// zero tracked leads still surfaces, with no cent-rounding drift). Platform values
// equal the paid lead_source keys (google_ads / google_lsa / facebook).
async function fetchChannelAttribution(since, months = 1) {
  const completedRaw = await db('ad_service_attribution as asa')
    .where('asa.lead_date', '>=', since)
    .where('asa.funnel_stage', 'completed')
    .select(
      'asa.lead_source', 'asa.completed_revenue', 'asa.gross_profit', 'asa.projected_ltv_12mo',
      'asa.is_recurring', 'asa.customer_id', 'asa.fbclid', 'asa.fbc', 'asa.is_paid',
      // lead_date/created_at feed the builder's first-touch pick so a
      // customer's completed-visit count lands on the same row the
      // attribution sync wrote their realized revenue to.
      'asa.lead_date', 'asa.created_at',
    );
  // Split organic Facebook off the paid Meta bucket so organic-social completions
  // don't inflate the paid ratio (organic facebook still shows as its own channel).
  const completed = splitFacebookByPaid(completedRaw);

  // Jobs = completed COSTED VISITS credited to the channel — the same job_costs
  // ⨝ completed scheduled_services set ad-attribution-sync's customerRealized
  // sums the realized revenue from, bounded by each customer's first-touch
  // lead_date so pre-lead history stays uncredited here too. NOT a count of
  // attribution rows: the sync writes a customer's whole realized total onto
  // ONE primary row, so row-counting would call a 5-visit repeat customer one
  // "job" and inflate cost/job. Guarded like customerRealized — a pre-costing
  // environment just reports zero jobs.
  const jobsByCustomer = {};
  try {
    const jobRows = await db('job_costs as jc')
      .join('scheduled_services as ss', 'ss.id', 'jc.scheduled_service_id')
      .join(
        db('ad_service_attribution')
          .select('customer_id')
          .min({ lead_date: 'lead_date' })
          .where('funnel_stage', 'completed')
          .where('lead_date', '>=', since)
          .whereNotNull('customer_id')
          .groupBy('customer_id')
          .as('first'),
        'first.customer_id',
        'jc.customer_id',
      )
      .where('ss.status', 'completed')
      .whereRaw('jc.service_date >= first.lead_date')
      .groupBy('jc.customer_id')
      .select('jc.customer_id', db.raw('COUNT(*) as visits'));
    for (const r of jobRows) jobsByCustomer[r.customer_id] = Number(r.visits) || 0;
  } catch { /* job_costs / service_date not present — jobs stay 0, like the sync no-op */ }

  const spendRows = await db('ad_performance_daily as apd')
    .join('ad_campaigns as ac', 'ac.id', 'apd.campaign_id')
    .where('apd.date', '>=', since)
    .groupBy('ac.platform')
    .select('ac.platform', db.raw('SUM(apd.cost) as spend'));
  const platformSpendBySource = {};
  for (const r of spendRows) platformSpendBySource[r.platform] = parseFloat(r.spend) || 0;

  // Fixed per-channel costs (SEO retainer, ad-management fees) over the window =
  // monthly_amount × months. The non-ad-platform side of all-in CAC. Guarded so a
  // missing table (pre-migration) is a no-op.
  const fixedCostBySource = {};
  try {
    const fixedRows = await db('channel_fixed_costs').select('channel', 'monthly_amount');
    for (const r of fixedRows) {
      const amt = round((parseFloat(r.monthly_amount) || 0) * months, 2);
      if (amt > 0) fixedCostBySource[r.channel] = amt;
    }
  } catch { /* channel_fixed_costs not present yet */ }

  // Referral cost is PER-CONVERSION (referrer reward + referee discount), not a flat
  // monthly fee. Read the CURRENT reward from referral_program_settings via the
  // referral engine's getSettings (same defaults) so the card auto-tracks a reward
  // change instead of pinning to a stale figure — then cost the channel at that ×
  // its converted (completed) referral customers in the window, so the card divides
  // by the same count → a true CAC (default $25 + $25 = $50). Guarded / no-op.
  try {
    let perConversion = 50; // fallback ONLY if the settings row can't be read
    try {
      const s = await require('../services/referral-engine').getSettings();
      // Trust the configured reward even when it's a deliberate $0 (incentives off) —
      // that's free acquisition, not "no settings". Only the catch (unreadable
      // settings) keeps the $25+$25 default.
      perConversion = ((Number(s?.referrer_reward_cents) || 0) + (Number(s?.referee_discount_cents) || 0)) / 100;
    } catch { /* settings unreadable — keep the default */ }
    const completedReferrals = () => db('ad_service_attribution as asa')
      .where({ 'asa.lead_source': 'referral', 'asa.funnel_stage': 'completed' })
      .where('asa.lead_date', '>=', since);
    // The recorded amounts for a referral with a Step 2 settlement (a $25 or a capped $0 member credit, plus the
    // friend's credit), whatever the gate says now; the flat settings for every other referral.
    const ids = (await completedReferrals().distinct('asa.customer_id')).map((r) => r.customer_id).filter(Boolean);
    const refCost = round(await require('../services/referral-engine').referralAcquisitionCost(db, ids, perConversion), 2);
    if (refCost > 0) fixedCostBySource.referral = (fixedCostBySource.referral || 0) + refCost;
  } catch { /* ad_service_attribution shape / no referrals — no-op */ }

  const { sources, ...totals } = buildChannelAttribution(completed, platformSpendBySource, fixedCostBySource, jobsByCustomer);
  return { sources: sources.map((s) => ({ source: formatSourceName(s.sourceKey), ...s })), ...totals };
}

// Leads per source since `since`: every attribution row, any stage, keyed like the
// completed rows above (Facebook split, normalized source), so a source's close
// rate divides its own customers by its own leads.
async function fetchLeadsBySource(since) {
  const PAID_SQL = '(asa.is_paid IS TRUE OR asa.fbclid IS NOT NULL OR asa.fbc IS NOT NULL)';
  const rows = await db('ad_service_attribution as asa')
    .where('asa.lead_date', '>=', since)
    .groupByRaw(`asa.lead_source, ${PAID_SQL}`)
    .select('asa.lead_source', db.raw(`${PAID_SQL} as is_paid`), db.raw('COUNT(*)::int as n'));
  const leads = {};
  for (const r of splitFacebookByPaid(rows)) {
    const key = normalizeLeadSource(r.lead_source);
    leads[key] = (leads[key] || 0) + (Number(r.n) || 0);
  }
  return leads;
}

function periodWindow(period) {
  const periodDays = period === 'quarter' ? 90 : period === 'ytd' ? 365 : 30;
  // months = the actual span of THIS window (avg month = 30.44 days), so fixed
  // costs (monthly_amount × months) are prorated to exactly the window the ad
  // spend covers — never a full year on a shorter window. ('ytd' here is a
  // trailing-365 window, matching the rest of this endpoint's period handling.)
  return {
    since: etDateString(addETDays(new Date(), -periodDays)),
    months: periodDays / 30.44,
  };
}

// GET /api/admin/ads/revenue-attribution?period=month
router.get('/revenue-attribution', async (req, res, next) => {
  try {
    const { since, months } = periodWindow(req.query.period);
    res.json(await fetchChannelAttribution(since, months));
  } catch (err) { next(err); }
});

// GET /api/admin/ads/fixed-costs — per-channel monthly fixed acquisition costs.
router.get('/fixed-costs', async (req, res, next) => {
  try {
    const rows = await db('channel_fixed_costs').orderBy('channel')
      .select('channel', 'monthly_amount', 'note', 'updated_at')
      .catch(() => []);
    res.json({
      fixedCosts: rows.map((r) => ({
        channel: r.channel,
        source: formatSourceName(r.channel),
        monthlyAmount: parseFloat(r.monthly_amount) || 0,
        note: r.note || null,
        updatedAt: r.updated_at,
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/admin/ads/fixed-costs — upsert a channel's monthly fixed cost.
// { channel, monthlyAmount, note } — channel is the lead_source key (organic / google_ads / …).
router.post('/fixed-costs', requireAdmin, async (req, res, next) => {
  try {
    const channel = String(req.body.channel || '').trim();
    if (!channel) return res.status(400).json({ error: 'channel is required' });
    // Require a finite amount ≥ 0. Don't coerce a missing/NaN value to 0 — that
    // would silently wipe a configured retainer/fee (0 IS valid for clearing one).
    const raw = req.body.monthlyAmount;
    const monthly_amount = typeof raw === 'number' ? raw : parseFloat(raw);
    if (!Number.isFinite(monthly_amount) || monthly_amount < 0) {
      return res.status(400).json({ error: 'monthlyAmount must be a number ≥ 0' });
    }
    const note = req.body.note != null ? String(req.body.note).slice(0, 500) : null;
    await db('channel_fixed_costs')
      .insert({ channel, monthly_amount, note, created_at: new Date(), updated_at: new Date() })
      .onConflict('channel')
      .merge({ monthly_amount, note, updated_at: new Date() });
    res.json({ success: true, channel, monthlyAmount: monthly_amount });
  } catch (err) { next(err); }
});

// GET /api/admin/ads/capital-allocation?period=quarter
// Lead sources ranked by first-year profit after the cost to win (dashboard plan step 3).
// Paid/organic Facebook is split in fetchChannelAttribution (splitFacebookByPaid)
// so organic-social completions don't inflate the paid Meta ratio. Residual: a paid
// Meta click whose fbclid/_fbc was stripped but that carried utm_medium=cpc is the
// one case still missed (utm_medium isn't persisted) — minor + no live impact while
// Meta is dark (META_ADS_* unprovisioned).
router.get('/capital-allocation', async (req, res, next) => {
  try {
    res.json(await capitalAllocationFor(req.query.period));
  } catch (err) { next(err); }
});

// The one cost to win a plan customer (owner 2026-12-22): all paid
// marketing in the window over the plan customers it won. The scorecard reads it for
// period=quarter (90 days); the Leads page and the Intelligence Bar call this too.
// Its channels are the Growth tab's ranked lead sources (plan step 3).
async function capitalAllocationFor(period) {
  const { since, months } = periodWindow(period);
  const [attribution, leadsBySource] = await Promise.all([fetchChannelAttribution(since, months), fetchLeadsBySource(since)]);
  return rankCapitalAllocation(attribution, { leadsBySource });
}

// =========================================================================
// BUDGET LOG
// =========================================================================

// GET /api/admin/ads/budget-log
router.get('/budget-log', async (req, res, next) => {
  try {
    const log = await db('ad_budget_log').orderBy('created_at', 'desc').limit(50);
    res.json({ log });
  } catch (err) { next(err); }
});

// =========================================================================
// TARGETS
// =========================================================================

// GET /api/admin/ads/targets
router.get('/targets', async (req, res, next) => {
  try {
    const targets = await db('ad_targets').first();
    res.json({ targets });
  } catch (err) { next(err); }
});

// PUT /api/admin/ads/targets
router.put('/targets', requireAdmin, async (req, res, next) => {
  try {
    const targets = await db('ad_targets').first();
    const clean = sanitizeTargetsWrite(req.body, targets);
    if (!clean.ok) return res.status(400).json({ error: clean.error });
    if (targets) {
      await db('ad_targets').where({ id: targets.id }).update({ ...clean.value, updated_at: new Date() });
    } else {
      await db('ad_targets').insert(clean.value);
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// CONVERSION ADJUSTMENTS (GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS)
// =========================================================================

// GET /api/admin/ads/conversion-adjustments/preview
router.get('/conversion-adjustments/preview', async (req, res, next) => {
  try {
    const rawLimit = req.query.limit != null ? parseInt(req.query.limit, 10) : undefined;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
    const { previewConversionAdjustments } = require('../services/ads/conversion-adjustments-sync');
    res.json(await previewConversionAdjustments({ limit }));
  } catch (err) { next(err); }
});

// POST /api/admin/ads/conversion-adjustments/run
router.post('/conversion-adjustments/run', requireAdmin, async (req, res, next) => {
  try {
    const { isLive } = require('../services/ads/google-conversion-adjustments');
    const { runDailyConversionAdjustmentsSync } = require('../services/ads/conversion-adjustments-sync');
    const body = req.body || {};
    const dryRun = body.dryRun !== undefined
      ? (typeof body.dryRun === 'string'
        ? body.dryRun.toLowerCase() !== 'false' && body.dryRun !== '0'
        : Boolean(body.dryRun))
      : !isLive();
    const rawLimit = body.limit != null ? parseInt(body.limit, 10) : undefined;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
    res.json(await runDailyConversionAdjustmentsSync({ dryRun, limit }));
  } catch (err) { next(err); }
});

// =========================================================================
// HELPERS
// =========================================================================

function round(n, decimals) {
  const f = Math.pow(10, decimals);
  return Math.round((n || 0) * f) / f;
}

function formatServiceName(key) {
  if (!key || key === 'unknown') return 'No service named';
  return key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

// Canonical map now lives in services/source-names.js (shared with the
// dashboard lead-funnel card) — same one-copy rule as classifyServiceLine.
const { formatSourceName, normalizeLeadSource } = require('../services/source-names');

function aggregate(rows) {
  const spend = rows.reduce((s, r) => s + parseFloat(r.cost || 0), 0);
  const value = rows.reduce((s, r) => s + parseFloat(r.conversion_value || 0), 0);
  const conv = rows.reduce((s, r) => s + parseFloat(r.conversions || 0), 0);
  const clicks = rows.reduce((s, r) => s + (parseInt(r.clicks) || 0), 0);
  const imps = rows.reduce((s, r) => s + (parseInt(r.impressions) || 0), 0);
  return {
    spend: round(spend, 2), conversionValue: round(value, 2),
    roas: spend > 0 ? round(value / spend, 1) : 0,
    conversions: round(conv, 1), clicks, impressions: imps,
    cpa: conv > 0 ? round(spend / conv, 2) : 0,
    ctr: imps > 0 ? round(clicks / imps * 100, 2) : 0,
  };
}

module.exports = router;
module.exports.capitalAllocationFor = capitalAllocationFor;
module.exports.applyAttributionExclusions = applyAttributionExclusions;
module.exports.LSA_SUMMARY_EXCLUDE = LSA_SUMMARY_EXCLUDE;
