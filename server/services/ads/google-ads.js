const { GoogleAdsApi, enums } = require('google-ads-api');
const { v4: uuidv4 } = require('uuid');
const db = require('../../models/db');
const logger = require('../../services/logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');

// ---------------------------------------------------------------------------
// Google Ads API integration — syncs campaigns, performance, search terms
// and supports remote budget / status changes.
// ---------------------------------------------------------------------------

let _client = null;
let _customer = null;

/**
 * Returns true when all required env vars are present.
 */
// Env-only check lives in a dependency-free module so callers that only need
// "is Google configured?" (admin sync-status) don't load the SDK.
const { isConfigured } = require('./google-ads-config');

/**
 * Lazy-initialise the API client + customer handle.
 */
function getCustomer() {
  if (!isConfigured()) return null;

  if (!_client) {
    _client = new GoogleAdsApi({
      client_id: process.env.GOOGLE_ADS_CLIENT_ID,
      client_secret: process.env.GOOGLE_ADS_CLIENT_SECRET,
      developer_token: process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
    });
  }

  if (!_customer) {
    const opts = {
      customer_id: process.env.GOOGLE_ADS_CUSTOMER_ID,
      refresh_token: process.env.GOOGLE_ADS_REFRESH_TOKEN,
    };
    if (process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) {
      opts.login_customer_id = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
    }
    _customer = _client.Customer(opts);
  }

  return _customer;
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------
const STATUS_MAP = {
  ENABLED: 'active',
  PAUSED: 'paused',
  REMOVED: 'removed',
};

function mapStatus(googleStatus) {
  const status = typeof googleStatus === 'number'
    ? enums.CampaignStatus[googleStatus]
    : googleStatus;
  return STATUS_MAP[status] || 'unknown';
}

// ---------------------------------------------------------------------------
// syncCampaigns — pull all campaigns, upsert into ad_campaigns
// ---------------------------------------------------------------------------
// Every sync* below takes `{ throwOnError }`: the scheduler opts in so a failed
// sync rethrows into runExclusive (job_health 'failed' → ops-queue alert);
// default callers (admin /sync route, tests) keep the "[] on failure" contract.
async function syncCampaigns({ throwOnError = false } = {}) {
  const customer = getCustomer();
  if (!customer) return [];

  try {
    logger.info('[google-ads] Syncing campaigns');

    // Everything mirrored below was observed at/after this instant. A local
    // writer (advisor apply, budget cron, manual edit, compensating rollback)
    // that touches a row AFTER this fetch began has fresher state than our
    // Google snapshot — the upsert skips those rows instead of landing a
    // stale pre-write observation over them (they bump updated_at inside
    // their own row-locked transactions). Tomorrow's sync mirrors fresh.
    // CLOCK CONTRACT: writers stamp updated_at with a JS wall-clock Date at
    // the moment of the write statement (post-push) — NOT trx.fn.now(), whose
    // transaction-START semantics would let a slow writer commit with a stamp
    // older than this fence and get silently overwritten. Both sides of the
    // comparison use this process's clock, so there is no cross-clock skew.
    const fetchStartedAt = new Date();

    const campaigns = await customer.query(`
      SELECT
        campaign.id,
        campaign.name,
        campaign.status,
        campaign_budget.amount_micros,
        campaign.advertising_channel_type,
        metrics.impressions,
        metrics.clicks,
        metrics.cost_micros,
        metrics.conversions,
        metrics.conversions_value
      FROM campaign
      WHERE campaign.status != 'REMOVED'
    `);

    const results = [];

    for (const row of campaigns) {
      const platformId = String(row.campaign.id);
      const dailyBudget = row.campaign_budget?.amount_micros
        ? Number(row.campaign_budget.amount_micros) / 1_000_000
        : null;

      const data = {
        platform: 'google_ads',
        platform_campaign_id: platformId,
        campaign_name: row.campaign.name,
        status: mapStatus(row.campaign.status),
        campaign_type: row.campaign.advertising_channel_type || null,
        daily_budget_base: dailyBudget,
        daily_budget_current: dailyBudget,
        updated_at: new Date(),
      };

      // Upsert — match on platform + platform_campaign_id. The decide+write
      // runs under the same FOR UPDATE row lock every budget writer holds,
      // and is fenced on updated_at so a stale pre-fetch observation can
      // never land over a local write that committed after our Google fetch
      // began (e.g. a compensating rollback restoring a failed push).
      await db.transaction(async (trx) => {
        const existing = await trx('ad_campaigns')
          .where({ platform: 'google_ads', platform_campaign_id: platformId })
          .forUpdate()
          .first();

        if (existing) {
          if (existing.updated_at && new Date(existing.updated_at) >= fetchStartedAt) {
            logger.info(`[google-ads] sync skipping ${data.campaign_name} — local state changed after this sync's fetch began`);
            results.push(existing);
            return;
          }
          // daily_budget_base is CANONICAL LOCAL STATE (owner-set via
          // /admin/ads setBudget, seeded on first discovery) — never overwrite
          // it from the live amount. The live amount can be a capacity
          // throttle the budget loop pushed (stop = 1% of base), including
          // one still live after a failed restore-to-base push; trusting it
          // as the new base would leave the campaign permanently throttled
          // because a green-capacity run would "restore" to the tiny base.
          // In 'base' mode we can't tell a failed restore from a legitimate
          // Ads-Manager edit, so base only changes through /admin/ads and the
          // reconcile loop enforces it outward. Live amount still lands in
          // daily_budget_current below — that column IS ground truth.
          if (existing.daily_budget_base != null) {
            delete data.daily_budget_base;
          }
          await trx('ad_campaigns').where({ id: existing.id }).update(data);
          results.push({ ...existing, ...data });
        } else {
          const [inserted] = await trx('ad_campaigns')
            .insert({ id: uuidv4(), ...data, created_at: new Date() })
            .returning('*');
          results.push(inserted);
        }
      });
    }

    // The GAQL above filters REMOVED campaigns out, so a campaign removed in
    // Google Ads never comes back to be flipped by the upsert and would stay
    // 'active'/'paused' locally (the dashboard filters status != 'removed' and
    // the budget loop would keep acting on it). After the successful fetch,
    // mark anything we hold that Google did not return as removed — with the
    // same freshness fence as the upsert: a row a local writer touched after
    // this fetch began is left for tomorrow's sync. Rows with a NULL
    // platform_campaign_id are untouched (explicit whereNotNull: knex compiles an
    // empty NOT IN list to always-true).
    //
    // The metrics query above is NOT a complete identity list: Google omits
    // rows whose selected metrics are all zero, so a quiet live campaign can be
    // missing from it. Reconcile against a metric-free identity query instead;
    // if that query fails, the catch below skips the reconcile entirely.
    const identityRows = await customer.query(`
      SELECT campaign.id
      FROM campaign
      WHERE campaign.status != 'REMOVED'
    `);
    const liveIds = identityRows.map((row) => String(row.campaign?.id)).filter((id) => id && id !== 'undefined');
    const removed = await db('ad_campaigns')
      .where({ platform: 'google_ads' })
      .whereNotNull('platform_campaign_id')
      .whereNotIn('platform_campaign_id', liveIds)
      .whereNot('status', 'removed')
      .where('updated_at', '<', fetchStartedAt)
      .update({ status: 'removed', updated_at: new Date() });
    if (Number(removed) > 0) {
      logger.info(`[google-ads] Marked ${removed} campaign(s) removed (no longer returned by Google Ads)`);
    }

    logger.info(`[google-ads] Synced ${results.length} campaigns`);
    return results;
  } catch (err) {
    logger.error(`[google-ads] syncCampaigns failed: ${err.message}`);
    if (throwOnError) throw err;
    return [];
  }
}

// ---------------------------------------------------------------------------
// syncDailyPerformance — pull per-campaign metrics for the last N days
// ---------------------------------------------------------------------------
// GAQL date range for the trailing `days` window. Google Ads requires a FINITE
// range on segments.date (query_error 55 otherwise) AND 'YYYY-MM-DD' literals —
// the old code used an open-ended `>= 'YYYYMMDD'`, which threw on every run, so
// no performance/search-term rows were ever stored. Returns dashed start/end.
// Dates are ET calendar days (the account's zone): a UTC date is already
// tomorrow after 8 PM ET.
function gaqlDateRange(days, now = new Date()) {
  return { since: etDateString(addETDays(now, -days)), until: etDateString(now) };
}

const metricNum = (value) => Number(value) || 0;

const DAILY_PERF_UPSERT_SQL = `INSERT INTO ad_performance_daily
  (id, campaign_id, date, impressions, clicks, cost, conversions, conversion_value, ctr, avg_cpc, roas, metadata, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
ON CONFLICT (campaign_id, date) DO UPDATE SET
  impressions = EXCLUDED.impressions,
  clicks = EXCLUDED.clicks,
  cost = EXCLUDED.cost,
  conversions = EXCLUDED.conversions,
  conversion_value = EXCLUDED.conversion_value,
  ctr = EXCLUDED.ctr,
  avg_cpc = EXCLUDED.avg_cpc,
  roas = EXCLUDED.roas,
  metadata = (COALESCE(ad_performance_daily.metadata, '{}'::jsonb) - 'invalid_clicks' - 'invalid_click_rate') || EXCLUDED.metadata,
  updated_at = EXCLUDED.updated_at`;

// How often each Search campaign's ad showed when it could have, and what kept it from showing. Its own query, over 90 days:
// Google revises these for days, and a failure here must not cost the night its spend and clicks.
async function syncMissedSearches(customer) {
  try {
    const { since, until } = gaqlDateRange(90);
    const rows = await customer.query(`
      SELECT campaign.id, segments.date, metrics.search_impression_share,
        metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share
      FROM campaign
      WHERE segments.date BETWEEN '${since}' AND '${until}'
        AND campaign.advertising_channel_type = 'SEARCH' AND campaign.status != 'REMOVED'
    `);
    for (const { campaign, segments, metrics: m } of rows) {
      if (!metricNum(m.search_impression_share)) continue;
      await db('ad_performance_daily')
        .where({ date: segments.date })
        .whereIn('campaign_id', db('ad_campaigns').where({ platform: 'google_ads', platform_campaign_id: String(campaign.id) }).select('id'))
        .update({
          impression_share: metricNum(m.search_impression_share), lost_is_budget: metricNum(m.search_budget_lost_impression_share),
          lost_is_rank: metricNum(m.search_rank_lost_impression_share),
        });
    }
  } catch (err) {
    logger.warn(`[google-ads] missed searches not synced: ${err.message}`);
  }
}

async function syncDailyPerformance(days = 7, { throwOnError = false } = {}) {
  const customer = getCustomer();
  if (!customer) return [];

  try {
    logger.info(`[google-ads] Syncing daily performance (last ${days} days)`);
    const { since: sinceStr, until: untilStr } = gaqlDateRange(days);
    const rows = await customer.query(`
      SELECT
        campaign.id, segments.date, metrics.impressions, metrics.clicks,
        metrics.cost_micros, metrics.conversions, metrics.conversions_value,
        metrics.ctr, metrics.average_cpc, metrics.invalid_clicks, metrics.invalid_click_rate
      FROM campaign
      WHERE segments.date BETWEEN '${sinceStr}' AND '${untilStr}'
        AND campaign.status != 'REMOVED'
    `);

    const results = [];
    for (const row of rows) {
      const campaign = await db('ad_campaigns')
        .where({ platform: 'google_ads', platform_campaign_id: String(row.campaign.id) })
        .first();
      if (!campaign) continue;

      const m = row.metrics;
      const costDollars = metricNum(m.cost_micros) / 1_000_000;
      const conversions = metricNum(m.conversions);
      const conversionValue = metricNum(m.conversions_value);
      const clicks = metricNum(m.clicks);
      const impressions = metricNum(m.impressions);
      const avgCpc = metricNum(m.average_cpc) / 1_000_000;
      const ctr = Math.round(metricNum(m.ctr) * 10000) / 100;
      const roas = Math.round((costDollars > 0 ? conversionValue / costDollars : 0) * 100) / 100;
      const metaPatch = {};
      if (m.invalid_clicks != null && Number.isFinite(Number(m.invalid_clicks))) {
        metaPatch.invalid_clicks = Number(m.invalid_clicks);
      }
      if (m.invalid_click_rate != null && Number.isFinite(Number(m.invalid_click_rate))) {
        metaPatch.invalid_click_rate = Number(m.invalid_click_rate);
      }
      const now = new Date();
      const data = {
        campaign_id: campaign.id, date: row.segments.date, impressions, clicks,
        cost: costDollars, conversions, conversion_value: conversionValue,
        ctr, avg_cpc: avgCpc, roas, metadata: metaPatch, updated_at: now,
      };

      await db.raw(DAILY_PERF_UPSERT_SQL, [
        uuidv4(), campaign.id, data.date, impressions, clicks, costDollars,
        conversions, conversionValue, ctr, avgCpc, roas,
        JSON.stringify(metaPatch), now, now,
      ]);
      results.push(data);
    }

    await syncMissedSearches(customer);
    logger.info(`[google-ads] Synced ${results.length} daily performance rows`);
    return results;
  } catch (err) {
    logger.error(`[google-ads] syncDailyPerformance failed: ${err.message}`);
    if (throwOnError) throw err;
    return [];
  }
}

// Google's search_term_view.status (SearchTermTargetingStatus) is whether the
// term is already a keyword and/or an exclusion. The library returns the
// numeric enum value; ad_search_terms.status stores its lowercase name:
// added | excluded | added_excluded | none, or unknown for anything else.
const SEARCH_TERM_STATUSES = new Set(['added', 'excluded', 'added_excluded', 'none']);
function searchTermStatusName(googleStatus) {
  const name = typeof googleStatus === 'number'
    ? enums.SearchTermTargetingStatus?.[googleStatus]
    : googleStatus;
  const lower = typeof name === 'string' ? name.toLowerCase() : '';
  return SEARCH_TERM_STATUSES.has(lower) ? lower : 'unknown';
}

// segments.search_term_match_type is NOT selected in the GAQL below: it splits
// each search term into one row per match type, and this sync upserts one row
// per campaign + term, so the last segment would overwrite the others' numbers.
// A row that does carry the segment is still stored by name; otherwise null.
function searchTermMatchTypeName(row) {
  const raw = row.segments?.search_term_match_type;
  const name = typeof raw === 'number' ? enums.SearchTermMatchType?.[raw] : raw;
  return typeof name === 'string' && name ? name.toLowerCase() : null;
}

// system_settings key holding the last successful search-term sync time.
const SEARCH_TERMS_SYNCED_KEY = 'ads.search_terms.last_synced_at';

// ---------------------------------------------------------------------------
// syncSearchTerms — pull search term report for last N days
// ---------------------------------------------------------------------------
async function syncSearchTerms(days = 30, { throwOnError = false } = {}) {
  const customer = getCustomer();
  if (!customer) return [];

  try {
    logger.info(`[google-ads] Syncing search terms (last ${days} days)`);

    const { since: sinceStr, until: untilStr } = gaqlDateRange(days);
    // The run's stamp is the moment its snapshot was fetched, so overlapping
    // runs (manual Sync during the 6 AM job) order by data age, not by who
    // reached the database first.
    const syncedAt = new Date();

    const rows = await customer.query(`
      SELECT
        campaign.id,
        search_term_view.search_term,
        search_term_view.status,
        metrics.impressions,
        metrics.clicks,
        metrics.cost_micros,
        metrics.conversions,
        metrics.conversions_value
      FROM search_term_view
      WHERE segments.date BETWEEN '${sinceStr}' AND '${untilStr}'
        AND campaign.status != 'REMOVED'
    `);

    const results = [];
    // One stamp per run, written in one transaction so a failed run commits
    // nothing. Every row ends the run carrying this run's numbers: terms Google
    // no longer reports are zeroed below, so stale spend never outlives the
    // rolling window (the ads advisor reads cost > 0 as current spend).
    // Rows for a Google campaign with no local ad_campaigns row (campaign sync
    // failed or lagging) can't be stored, so the snapshot is incomplete.
    let unmatched = 0;

    let superseded = false;

    await db.transaction(async (trx) => {
      // One snapshot writer at a time; a run whose fetch is older than the
      // last committed snapshot is superseded and writes nothing.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [SEARCH_TERMS_SYNCED_KEY]);
      const mark = await trx('system_settings').where({ key: SEARCH_TERMS_SYNCED_KEY }).first();
      if (mark?.value && new Date(mark.value) >= syncedAt) {
        superseded = true;
        return;
      }

      for (const row of rows) {
        const platformId = String(row.campaign.id);
        const searchTerm = row.search_term_view.search_term;

        const campaign = await trx('ad_campaigns')
          .where({ platform: 'google_ads', platform_campaign_id: platformId })
          .first();
        if (!campaign) { unmatched += 1; continue; }

        const costDollars = Number(row.metrics.cost_micros || 0) / 1_000_000;

        const data = {
          campaign_id: campaign.id,
          search_term: searchTerm,
          match_type: searchTermMatchTypeName(row),
          status: searchTermStatusName(row.search_term_view.status),
          impressions: Number(row.metrics.impressions || 0),
          clicks: Number(row.metrics.clicks || 0),
          cost: costDollars,
          conversions: Number(row.metrics.conversions || 0),
          conversion_value: Number(row.metrics.conversions_value || 0),
          updated_at: syncedAt,
        };

        // Upsert on campaign_id + search_term
        const existing = await trx('ad_search_terms')
          .where({ campaign_id: campaign.id, search_term: searchTerm })
          .first();

        if (existing) {
          await trx('ad_search_terms').where({ id: existing.id }).update(data);
        } else {
          await trx('ad_search_terms')
            .insert({ id: uuidv4(), ...data, created_at: syncedAt });
        }

        results.push(data);
      }

      // An incomplete snapshot is rolled back whole: the last complete
      // snapshot and its success record stay as they were, so a partial run
      // is never mixed into data the advisor reads as complete (and once that
      // record ages past 48h the advisor reads search terms as UNAVAILABLE).
      if (unmatched > 0) {
        throw Object.assign(
          new Error(`${unmatched} search-term row(s) belong to campaigns missing locally; snapshot incomplete, nothing written`),
          { code: 'search_terms_incomplete' },
        );
      }

      // Terms missing from this snapshot had no activity in the window.
      await trx('ad_search_terms')
        .where('updated_at', '<', syncedAt)
        .update({ impressions: 0, clicks: 0, cost: 0, conversions: 0, conversion_value: 0, updated_at: syncedAt });

      // Run-level success record: a run that returned zero terms is still a
      // valid snapshot, which row stamps alone can't show.
      await trx('system_settings')
        .insert({ key: SEARCH_TERMS_SYNCED_KEY, value: syncedAt.toISOString(), category: 'ads', description: 'Last successful Google Ads search-term sync' })
        .onConflict('key')
        .merge({ value: syncedAt.toISOString(), updated_at: syncedAt });
    });

    if (superseded) {
      logger.info('[google-ads] Search-term snapshot superseded by a newer run; nothing written');
      return [];
    }
    logger.info(`[google-ads] Synced ${results.length} search terms`);
    return results;
  } catch (err) {
    logger.error(`[google-ads] syncSearchTerms failed: ${err.message}`);
    if (throwOnError) throw err;
    return [];
  }
}

// ---------------------------------------------------------------------------
// fetchCallViews - read Google Ads call reporting rows for attribution bridge
// ---------------------------------------------------------------------------
function buildCallViewQuery(days = 30, limit = 200) {
  const safeDays = Math.min(Math.max(parseInt(days, 10) || 30, 1), 90);
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);
  const sinceStr = etDateString(addETDays(new Date(), -safeDays));

  return `
    SELECT
      call_view.resource_name,
      call_view.caller_area_code,
      call_view.caller_country_code,
      call_view.call_duration_seconds,
      call_view.call_status,
      call_view.call_tracking_display_location,
      call_view.end_call_date_time,
      call_view.start_call_date_time,
      call_view.type,
      campaign.id,
      campaign.name,
      ad_group.id,
      ad_group.name
    FROM call_view
    WHERE call_view.start_call_date_time >= '${sinceStr}'
    ORDER BY call_view.start_call_date_time DESC
    LIMIT ${safeLimit}
  `;
}

async function fetchCallViews(days = 30, limit = 200, { strict = false } = {}) {
  const customer = getCustomer();
  if (!customer) return [];

  try {
    logger.info(`[google-ads] Fetching call view rows (last ${days} days)`);
    return await customer.query(buildCallViewQuery(days, limit));
  } catch (err) {
    logger.error(`[google-ads] fetchCallViews failed: ${err.message}`);
    // strict: the call bridge must be able to tell "no calls" apart from
    // "scan failed" — its unclaimed→organic fallback would otherwise declare
    // boundary-age paid calls organic off a blind scan during an API outage.
    if (strict) throw err;
    return [];
  }
}

async function readCampaignStatus(customer, id) {
  const [row] = await customer.query(`SELECT campaign.id, campaign.status FROM campaign WHERE campaign.id = ${id}`);
  return row?.campaign ? mapStatus(row.campaign.status) : null;
}

async function verifyPausedReadback(customer, id) {
  try {
    const status = await readCampaignStatus(customer, id);
    if (status === 'paused') return true;
    logger.error(`[google-ads] Pause read-back mismatch for campaign ${id}: expected paused, got ${status || 'missing'}`);
    return false;
  } catch (err) {
    logger.error(`[google-ads] Pause read-back query failed for campaign ${id}: ${err.message}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// pauseCampaign — set campaign status to PAUSED via Google Ads API
// ---------------------------------------------------------------------------
async function pauseCampaign(platformCampaignId, { verifyReadback = false } = {}) {
  const customer = getCustomer();
  if (!customer || (verifyReadback && !campaignIdOk(platformCampaignId))) return null;

  try {
    let previousStatus = null;
    if (verifyReadback) {
      previousStatus = await readCampaignStatus(customer, platformCampaignId);
      if (!previousStatus) return null;
      if (previousStatus === 'paused' || previousStatus === 'removed') {
        return { success: true, noop: true, verified: true, platformCampaignId, status: previousStatus, previousStatus };
      }
    }
    logger.info(`[google-ads] Pausing campaign ${platformCampaignId}`);
    await customer.mutateResources([{
      entity: 'campaign',
      operation: 'update',
      resource: { resource_name: `customers/${process.env.GOOGLE_ADS_CUSTOMER_ID}/campaigns/${platformCampaignId}`, status: enums.CampaignStatus.PAUSED },
    }]);
    if (verifyReadback && !(await verifyPausedReadback(customer, platformCampaignId))) {
      return { success: false, mutated: true, readbackFailed: true, platformCampaignId, status: 'unknown', previousStatus };
    }
    logger.info(`[google-ads] Campaign ${platformCampaignId} paused`);
    return verifyReadback
      ? { success: true, verified: true, platformCampaignId, status: 'paused', previousStatus }
      : { success: true, platformCampaignId, status: 'paused' };
  } catch (err) {
    logger.error(`[google-ads] pauseCampaign failed: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// enableCampaign — set campaign status to ENABLED via Google Ads API
// ---------------------------------------------------------------------------
async function enableCampaign(platformCampaignId) {
  const customer = getCustomer();
  if (!customer) return null;

  try {
    logger.info(`[google-ads] Enabling campaign ${platformCampaignId}`);

    await customer.mutateResources([
      {
        entity: 'campaign',
        operation: 'update',
        resource: {
          resource_name: `customers/${process.env.GOOGLE_ADS_CUSTOMER_ID}/campaigns/${platformCampaignId}`,
          status: enums.CampaignStatus.ENABLED,
        },
      },
    ]);

    logger.info(`[google-ads] Campaign ${platformCampaignId} enabled`);
    return { success: true, platformCampaignId, status: 'active' };
  } catch (err) {
    logger.error(`[google-ads] enableCampaign failed: ${err.message}`);
    return null;
  }
}

function checkExpectedLiveBudget(platformCampaignId, expectedBudgetDollars, previousDailyBudget) {
  if (expectedBudgetDollars == null) return null;
  const expCents = Math.round(Number(expectedBudgetDollars) * 100);
  const obsCents = Number.isFinite(previousDailyBudget) ? Math.round(previousDailyBudget * 100) : null;
  if (obsCents != null && Number.isFinite(expCents) && obsCents === expCents) return null;
  logger.warn(`[google-ads] Budget drift on campaign ${platformCampaignId}: expected $${expectedBudgetDollars}/day, live is $${previousDailyBudget ?? 'unknown'}/day — refusing update`);
  return { success: false, noop: true, mismatch: true, platformCampaignId, dailyBudget: previousDailyBudget, previousDailyBudget };
}

function checkLiveBudgetDirection(platformCampaignId, dailyBudgetDollars, previousDailyBudget, { requireDirection, allowAtOrBelow, expectedBudgetDollars }) {
  const drift = checkExpectedLiveBudget(platformCampaignId, expectedBudgetDollars, previousDailyBudget);
  if (drift) return drift;
  if (!requireDirection) return null;
  if (!(Number.isFinite(previousDailyBudget) && previousDailyBudget > 0)) {
    const err = new Error(`Cannot verify live Google Ads daily budget for campaign ${platformCampaignId} before applying ${requireDirection}_budget — refusing to update.`);
    err.code = 'budget_direction_invalid';
    throw err;
  }
  if (allowAtOrBelow && requireDirection === 'decrease' && previousDailyBudget <= dailyBudgetDollars) {
    logger.info(`[google-ads] Budget for campaign ${platformCampaignId} is already $${previousDailyBudget}/day (<= $${dailyBudgetDollars}/day); skipping decrease mutation`);
    return {
      success: true,
      noop: true,
      platformCampaignId,
      dailyBudget: previousDailyBudget,
      previousDailyBudget,
    };
  }
  const wrongDirection = {
    decrease: (next, prev) => next >= prev,
    increase: (next, prev) => next <= prev,
  }[requireDirection];
  if (wrongDirection?.(dailyBudgetDollars, previousDailyBudget)) {
    const err = new Error(`Refusing ${requireDirection}_budget to $${dailyBudgetDollars}/day because live Google Ads budget is currently $${previousDailyBudget}/day.`);
    err.code = 'budget_direction_invalid';
    throw err;
  }
  return null;
}

async function verifyBudgetReadback(customer, platformCampaignId, amountMicros) {
  try {
    const [afterData] = await customer.query(`
      SELECT campaign.id, campaign_budget.amount_micros
      FROM campaign
      WHERE campaign.id = ${platformCampaignId}
    `);
    const afterMicros = Number(afterData?.campaign_budget?.amount_micros);
    if (!Number.isFinite(afterMicros) || afterMicros !== amountMicros) {
      logger.error(`[google-ads] Budget read-back mismatch for campaign ${platformCampaignId}: expected ${amountMicros} micros, got ${afterData?.campaign_budget?.amount_micros ?? 'missing'}`);
      return false;
    }
    return true;
  } catch (err) {
    logger.error(`[google-ads] Budget read-back query failed for campaign ${platformCampaignId}: ${err.message}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// updateBudget — change a campaign's daily budget via Google Ads API
// ---------------------------------------------------------------------------
async function updateBudget(platformCampaignId, dailyBudgetDollars, opts = {}) {
  const { verifyReadback = false } = opts;
  const customer = getCustomer();
  if (!customer) return null;

  try {
    logger.info(`[google-ads] Updating budget for campaign ${platformCampaignId} to $${dailyBudgetDollars}/day`);

    // First, get the campaign's budget resource name — and the amount it is
    // running RIGHT NOW: callers' compensating rollbacks restore this observed
    // pre-mutation amount, not the locally recorded current (which can be
    // stale after an Ads Manager edit or a prior failed push's committed
    // intent).
    const [campaignData] = await customer.query(`
      SELECT campaign.id, campaign.campaign_budget, campaign_budget.explicitly_shared, campaign_budget.amount_micros
      FROM campaign
      WHERE campaign.id = ${platformCampaignId}
    `);

    if (!campaignData || !campaignData.campaign.campaign_budget) {
      logger.error(`[google-ads] Campaign ${platformCampaignId} not found or has no budget`);
      return null;
    }

    // A shared budget backs MULTIPLE campaigns — mutating it for one row
    // would throttle (or overwrite the throttle of) every campaign on it,
    // with each local row recording a different intended amount. Refuse at
    // the source so every caller (cron, setMode, manual budget route) is
    // covered; the owner must unshare the budget in Ads Manager to enable
    // remote control.
    if (campaignData.campaign_budget?.explicitly_shared) {
      logger.error(`[google-ads] Campaign ${platformCampaignId} uses a SHARED budget — refusing to update (would change every campaign on it); unshare it in Ads Manager to enable remote control`);
      return null;
    }

    const previousMicros = campaignData.campaign_budget?.amount_micros;
    const previousDailyBudget = previousMicros != null && previousMicros !== ''
      ? Number(previousMicros) / 1_000_000
      : null;
    const observedPrevious = Number.isFinite(previousDailyBudget) ? previousDailyBudget : null;
    const noopResult = checkLiveBudgetDirection(
      platformCampaignId,
      dailyBudgetDollars,
      observedPrevious,
      opts,
    );
    if (noopResult) return noopResult;

    const budgetResourceName = campaignData.campaign.campaign_budget;
    const amountMicros = Math.round(dailyBudgetDollars * 1_000_000);

    await customer.mutateResources([
      {
        entity: 'campaign_budget',
        operation: 'update',
        resource: {
          resource_name: budgetResourceName,
          amount_micros: amountMicros,
        },
      },
    ]);

    if (verifyReadback && !(await verifyBudgetReadback(customer, platformCampaignId, amountMicros))) {
      return {
        success: false,
        mutated: true,
        readbackFailed: true,
        platformCampaignId,
        dailyBudget: dailyBudgetDollars,
        previousDailyBudget: observedPrevious,
      };
    }

    logger.info(`[google-ads] Budget updated for campaign ${platformCampaignId}: $${dailyBudgetDollars}/day`);
    return {
      success: true,
      platformCampaignId,
      dailyBudget: dailyBudgetDollars,
      // Live amount observed immediately before this mutation (null if the
      // API omitted it) — the rollback's restore target.
      previousDailyBudget: observedPrevious,
    };
  } catch (err) {
    if (err?.code === 'budget_direction_invalid') throw err;
    logger.error(`[google-ads] updateBudget failed: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Campaign negative keywords (owner plan A, 2026-11-02; GATE_ADS_NEGATIVES).
// Phrase-match negatives on one campaign, written and read back here; the
// callers (services/ads/negative-keyword-actions.js) own the gate, the
// database rows and every rule about which word may go. Each function returns
// null on any failure, like pauseCampaign.
// ---------------------------------------------------------------------------

// A GAQL string literal: backslash and single quote escaped. Negative words are
// already limited to letters, digits, spaces, & and ' by normalizeNegative.
const gaqlString = (text) => `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

// The resource name of a mutate's first result. MutateGoogleAdsResponse is
// { mutate_operation_responses: [{ campaign_criterion_result: { resource_name } }] }
// (google-ads-api 23; camelCase read too in case a client is built with parsing on).
function firstCriterionResourceName(response) {
  const entry = (response?.mutate_operation_responses || response?.mutateOperationResponses || [])[0];
  const result = entry?.campaign_criterion_result || entry?.campaignCriterionResult;
  return result?.resource_name || result?.resourceName || null;
}

// The resource name of the campaign's existing phrase negative with this text, or null.
async function findCampaignNegativeKeyword(customer, platformCampaignId, text) {
  if (!/^\d+$/.test(String(platformCampaignId))) throw new Error('campaign id is not a number');
  const rows = await customer.query(`
    SELECT campaign_criterion.resource_name
    FROM campaign_criterion
    WHERE campaign.id = ${String(platformCampaignId)}
      AND campaign_criterion.negative = TRUE
      AND campaign_criterion.type = 'KEYWORD'
      AND campaign_criterion.keyword.text = ${gaqlString(text)}
      AND campaign_criterion.keyword.match_type = 'PHRASE'
      AND campaign_criterion.status != 'REMOVED'
  `);
  return rows?.[0]?.campaign_criterion?.resource_name || null;
}

// Whether Google still has this criterion (not removed). A failed read throws: the caller never reads it as "gone".
async function campaignCriterionExists(customer, resourceName) {
  const rows = await customer.query(`
    SELECT campaign_criterion.resource_name
    FROM campaign_criterion
    WHERE campaign_criterion.resource_name = ${gaqlString(resourceName)}
      AND campaign_criterion.status != 'REMOVED'
  `);
  return Array.isArray(rows) && rows.length > 0;
}

// ---------------------------------------------------------------------------
// addCampaignNegativeKeyword — a phrase-match negative on one campaign
// ---------------------------------------------------------------------------
async function addCampaignNegativeKeyword(platformCampaignId, text) {
  const customer = getCustomer();
  if (!customer) return null;

  try {
    logger.info(`[google-ads] Adding negative keyword "${text}" to campaign ${platformCampaignId}`);
    try {
      const response = await customer.mutateResources([
        {
          entity: 'campaign_criterion',
          operation: 'create',
          resource: {
            campaign: `customers/${process.env.GOOGLE_ADS_CUSTOMER_ID}/campaigns/${platformCampaignId}`,
            negative: true,
            keyword: { text, match_type: enums.KeywordMatchType.PHRASE },
          },
        },
      ]);
      const resourceName = firstCriterionResourceName(response);
      if (!resourceName) {
        logger.error('[google-ads] addCampaignNegativeKeyword: Google answered without a resource name');
        return null;
      }
      return { success: true, resourceName };
    } catch (err) {
      // Google refuses a duplicate under more than one error code, and the codes are not pinned here. Whatever the
      // code, a phrase negative with this text already on the campaign (added in Ads Manager, or a retry after a lost
      // answer) means the block is in place: take that one. Otherwise the refusal stands.
      const resourceName = await findCampaignNegativeKeyword(customer, platformCampaignId, text).catch(() => null);
      if (!resourceName) throw err;
      logger.info(`[google-ads] Negative keyword "${text}" already on campaign ${platformCampaignId}`);
      return { success: true, resourceName, existed: true };
    }
  } catch (err) {
    logger.error(`[google-ads] addCampaignNegativeKeyword failed: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// removeCampaignNegativeKeyword — take a negative out of its campaign
// ---------------------------------------------------------------------------
// A refused remove counts as removed only when Google no longer has the criterion; a failed check is a failure.
async function removeCampaignNegativeKeyword(resourceName) {
  const customer = getCustomer();
  if (!customer) return null;
  if (typeof resourceName !== 'string' || !resourceName) return null;

  try {
    logger.info(`[google-ads] Removing negative keyword ${resourceName}`);
    try {
      await customer.mutateResources([
        { entity: 'campaign_criterion', operation: 'remove', resource: resourceName },
      ]);
      return { success: true, resourceName };
    } catch (err) {
      const stillThere = await campaignCriterionExists(customer, resourceName).catch(() => true);
      if (stillThere) throw err;
      logger.info(`[google-ads] Negative keyword ${resourceName} was already gone`);
      return { success: true, resourceName, alreadyGone: true };
    }
  } catch (err) {
    logger.error(`[google-ads] removeCampaignNegativeKeyword failed: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Campaign location targets (route fill record; owner 2026-11-21, "Ads Follow
// the Route"). Read where a campaign shows and find the Google id of a ZIP
// code. Reads only: nothing here changes a campaign. The caller
// (services/ads/route-fill.js) owns every rule about where a campaign shows.
// Each function returns null on any failure, like updateBudget.
// ---------------------------------------------------------------------------

// A campaign id as GAQL takes it: digits only (it is written into the query text).
const campaignIdOk = (id) => /^\d+$/.test(String(id ?? ''));

// The criterion types that say WHERE a campaign shows: a place (a ZIP, a city), a radius, and a radius around the
// account's business locations. All three are read, so a radius can never hide behind a ZIP list.
const GEO_CRITERION_TYPES = ['LOCATION', 'PROXIMITY', 'LOCATION_GROUP'];

async function readPortfolioTargetSpendCapMicros(customer, resourceName) {
  const match = /^customers\/\d+\/biddingStrategies\/(\d+)$/.exec(String(resourceName || '').trim());
  if (!match) return null;
  const [strategyRow] = await customer.query(`
    SELECT bidding_strategy.id, bidding_strategy.target_spend.cpc_bid_ceiling_micros
    FROM bidding_strategy
    WHERE bidding_strategy.id = ${match[1]}
  `);
  return strategyRow?.bidding_strategy?.target_spend?.cpc_bid_ceiling_micros ?? null;
}

function normalizeBiddingStrategyType(rawBidding) {
  if (rawBidding == null) return null;
  if (typeof rawBidding === 'number') return enums.BiddingStrategyType?.[rawBidding] || String(rawBidding);
  return rawBidding;
}

async function readCampaignBiddingMeta(customer, campaignObj) {
  const rawBidding = campaignObj.bidding_strategy_type;
  const biddingStrategyType = normalizeBiddingStrategyType(rawBidding);
  let rawCpcMicros = campaignObj.target_spend?.cpc_bid_ceiling_micros;
  const isTargetSpend = biddingStrategyType === 'TARGET_SPEND' || rawBidding === enums.BiddingStrategyType?.TARGET_SPEND;
  if (rawCpcMicros == null && isTargetSpend && campaignObj.bidding_strategy) {
    rawCpcMicros = await readPortfolioTargetSpendCapMicros(customer, campaignObj.bidding_strategy);
  }
  const cpcBidCeilingDollars = rawCpcMicros != null && Number.isFinite(Number(rawCpcMicros))
    ? Number(rawCpcMicros) / 1000000
    : null;
  return { biddingStrategyType, cpcBidCeilingDollars };
}

function buildGeoTargetSummary(campaignRow, targets, { biddingStrategyType, cpcBidCeilingDollars }) {
  const camp = campaignRow.campaign;
  const [channel, option, ns, budgetObj] = [
    camp.advertising_channel_type,
    camp.geo_target_type_setting?.positive_geo_target_type,
    camp.network_settings,
    campaignRow.campaign_budget,
  ];
  return {
    search: channel === enums.AdvertisingChannelType.SEARCH || channel === 'SEARCH',
    presenceOnly: option === enums.PositiveGeoTargetType.PRESENCE || option === 'PRESENCE',
    targets,
    ...(biddingStrategyType != null ? { biddingStrategyType, cpcBidCeilingDollars } : {}),
    ...(ns ? { targetSearchNetwork: ns.target_search_network === true, targetContentNetwork: ns.target_content_network === true } : {}),
    ...(budgetObj && typeof budgetObj.explicitly_shared === 'boolean' ? { explicitlySharedBudget: budgetObj.explicitly_shared } : {}),
    ...(camp.bidding_strategy ? { isPortfolioBidding: true } : {}),
  };
}

/**
 * Where the campaign shows: { search, presenceOnly, targets: [{ resourceName, type, geoId }] }.
 *   search: Google says it is a Search campaign (the local ad_campaigns.campaign_type can be edited).
 *   presenceOnly: the campaign's location option is "Presence" (people IN the locations). Google's default,
 *     "Presence or interest", also shows the ad to people elsewhere who search about the locations.
 *   targets: every positive LOCATION, PROXIMITY and LOCATION_GROUP criterion. geoId is set for a LOCATION only.
 * Excluded locations (negative criteria) are not listed and never changed. null on any failure, on an unknown
 * campaign, and on an answer that cannot be read in full.
 */
/** Lightweight read of advertising_channel_type only (true = SEARCH, false = non-Search, null = unreadable). */
async function isSearchCampaign(platformCampaignId) {
  const customer = getCustomer();
  if (!customer || !/^\d+$/.test(String(platformCampaignId ?? ''))) return null;
  try {
    const [row] = await customer.query(`SELECT campaign.advertising_channel_type FROM campaign WHERE campaign.id = ${platformCampaignId}`);
    if (!row?.campaign) return null;
    const ch = row.campaign.advertising_channel_type;
    return ch === 'SEARCH' || ch === enums.AdvertisingChannelType.SEARCH;
  } catch (err) {
    logger.error(`[google-ads] isSearchCampaign(${platformCampaignId}) failed: ${err.message}`);
    return null;
  }
}

async function readCampaignGeoTargets(platformCampaignId) {
  const customer = getCustomer();
  if (!customer || !campaignIdOk(platformCampaignId)) return null;

  try {
    const [campaignRow] = await customer.query(`
      SELECT campaign.id, campaign.advertising_channel_type, campaign.geo_target_type_setting.positive_geo_target_type,
        campaign.bidding_strategy_type, campaign.bidding_strategy, campaign.target_spend.cpc_bid_ceiling_micros,
        campaign.network_settings.target_search_network, campaign.network_settings.target_content_network,
        campaign_budget.explicitly_shared
      FROM campaign
      WHERE campaign.id = ${platformCampaignId}
    `);
    if (!campaignRow?.campaign) {
      logger.error(`[google-ads] readCampaignGeoTargets: campaign ${platformCampaignId} not found`);
      return null;
    }
    const biddingMeta = await readCampaignBiddingMeta(customer, campaignRow.campaign);
    const rows = await customer.query(`
      SELECT campaign.id, campaign_criterion.resource_name, campaign_criterion.type, campaign_criterion.location.geo_target_constant
      FROM campaign_criterion
      WHERE campaign.id = ${platformCampaignId}
        AND campaign_criterion.type IN (${GEO_CRITERION_TYPES.map(gaqlString).join(', ')})
        AND campaign_criterion.negative = FALSE
        AND campaign_criterion.status != 'REMOVED'
    `);
    const targets = (rows || []).map((r) => {
      const c = r.campaign_criterion || {};
      const type = typeof c.type === 'number' ? enums.CriterionType[c.type] : c.type;
      const geoId = type === 'LOCATION' ? String(c.location?.geo_target_constant || '').split('/').pop() || null : null;
      return { resourceName: c.resource_name || null, type: type || null, geoId };
    });
    // A target with no resource name could not be removed, and a place with no location id cannot be compared with
    // a wanted ZIP (it would count as a removal and an addition of the same place): the answer is not usable.
    if (targets.some((t) => !t.resourceName || (t.type === 'LOCATION' && !/^\d+$/.test(String(t.geoId ?? ''))))) {
      logger.error(`[google-ads] readCampaignGeoTargets: campaign ${platformCampaignId} has a target with no resource name or no location id`);
      return null;
    }
    return buildGeoTargetSummary(campaignRow, targets, biddingMeta);
  } catch (err) {
    logger.error(`[google-ads] readCampaignGeoTargets failed: ${err.message}`);
    return null;
  }
}

/**
 * Google's location id of each US ZIP code: { '34202': '9012345' }. A ZIP
 * Google has no enabled postal-code target for is left out of the answer.
 * The ids are the same in every account: `customer` is the account that asks.
 */
async function findPostalGeoTargets(zips, customer = getCustomer()) {
  if (!customer) return null;
  const wanted = [...new Set((zips || []).map(String).filter((z) => /^\d{5}$/.test(z)))];
  if (!wanted.length) return {};

  try {
    const rows = await customer.query(`
      SELECT geo_target_constant.id, geo_target_constant.name, geo_target_constant.canonical_name, geo_target_constant.status
      FROM geo_target_constant
      WHERE geo_target_constant.country_code = 'US'
        AND geo_target_constant.target_type = 'Postal Code'
        AND geo_target_constant.name IN (${wanted.map(gaqlString).join(', ')})
    `);
    const found = {};
    for (const r of rows || []) {
      const g = r.geo_target_constant || {};
      const enabled = g.status === enums.GeoTargetConstantStatus.ENABLED || g.status === 'ENABLED';
      // The canonical name starts with the ZIP ("34202,Florida,United States"): a row for another place is not taken.
      if (enabled && wanted.includes(String(g.name)) && String(g.canonical_name || '').startsWith(`${g.name},`) && g.id != null) {
        found[String(g.name)] = String(g.id);
      }
    }
    return found;
  } catch (err) {
    logger.error(`[google-ads] findPostalGeoTargets failed: ${err.message}`);
    return null;
  }
}

async function verifyZipTargetsReadback(platformCampaignId, toAdd, toRemove) {
  const after = await readCampaignGeoTargets(platformCampaignId);
  if (!after || !Array.isArray(after.targets) || !after.targets.length) {
    logger.error(`[google-ads] syncCampaignZipTargets read-back failed for campaign ${platformCampaignId}: empty or unreadable targets`);
    return false;
  }
  const afterGeoIds = new Set(after.targets.map((t) => String(t.geoId ?? '')));
  const afterResources = new Set(after.targets.map((t) => String(t.resourceName ?? '')));
  const missingAdded = toAdd.filter((id) => !afterGeoIds.has(id));
  const leftoverRemoved = toRemove.filter((rn) => afterResources.has(rn));
  if (missingAdded.length || leftoverRemoved.length) {
    logger.error(`[google-ads] syncCampaignZipTargets read-back mismatch for campaign ${platformCampaignId}: missing=${missingAdded.length} leftover=${leftoverRemoved.length}`);
    return false;
  }
  return true;
}

function zipSyncArgsValid(platformCampaignId, toAdd, toRemove) {
  if (toAdd.some((id) => !/^\d+$/.test(id))) {
    logger.error(`[google-ads] syncCampaignZipTargets: invalid geo target id for campaign ${platformCampaignId}`);
    return false;
  }
  if (toRemove.some((rn) => !/^customers\/[^/]+\/campaignCriteria\/[^/]+$/.test(rn))) {
    logger.error(`[google-ads] syncCampaignZipTargets: invalid criterion resource name for campaign ${platformCampaignId}`);
    return false;
  }
  return true;
}

/**
 * Syncs positive location (ZIP) targets on a campaign in one atomic mutate call.
 * Creates new targets BEFORE removing old ones so the campaign never transiently has zero locations.
 * Returns { ok: true, added, removed } on success (or immediate no-op when both lists are empty),
 * or null on any validation/API failure. Never throws.
 */
async function syncCampaignZipTargets(platformCampaignId, { addGeoIds = [], removeResourceNames = [], verifyReadback = false } = {}) {
  if (!campaignIdOk(platformCampaignId)) return null;
  const toAdd = [...new Set(addGeoIds.map(String))];
  const toRemove = [...new Set(removeResourceNames.filter(Boolean).map(String))];
  if (!toAdd.length && !toRemove.length) return { ok: true, added: 0, removed: 0 };
  if (!zipSyncArgsValid(platformCampaignId, toAdd, toRemove)) return null;

  const customer = getCustomer();
  if (!customer) return null;

  try {
    const campaignResource = `customers/${process.env.GOOGLE_ADS_CUSTOMER_ID}/campaigns/${platformCampaignId}`;
    const operations = [
      ...toAdd.map((geoId) => ({
        entity: 'campaign_criterion',
        operation: 'create',
        resource: {
          campaign: campaignResource,
          negative: false,
          location: { geo_target_constant: `geoTargetConstants/${geoId}` },
        },
      })),
      ...toRemove.map((resourceName) => ({
        entity: 'campaign_criterion',
        operation: 'remove',
        resource: resourceName,
      })),
    ];

    logger.info(`[google-ads] Syncing geo targets for campaign ${platformCampaignId}: +${toAdd.length} -${toRemove.length}`);
    await customer.mutateResources(operations);
    if (verifyReadback && !(await verifyZipTargetsReadback(platformCampaignId, toAdd, toRemove))) {
      return { ok: false, mutated: true, readbackFailed: true, added: toAdd.length, removed: toRemove.length };
    }
    return verifyReadback
      ? { ok: true, added: toAdd.length, removed: toRemove.length, verified: true }
      : { ok: true, added: toAdd.length, removed: toRemove.length };
  } catch (err) {
    logger.error(`[google-ads] syncCampaignZipTargets failed: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// convertingSearchTerms — every search term that brought a conversion
// ---------------------------------------------------------------------------
// Read-only. All campaigns, trailing `days`. null on any failure, so a caller
// never reads "no answer" as "no conversions".
async function convertingSearchTerms(days = 90) {
  const customer = getCustomer();
  if (!customer) return null;

  try {
    const { since, until } = gaqlDateRange(days);
    const rows = await customer.query(`
      SELECT
        campaign.id,
        search_term_view.search_term,
        metrics.conversions
      FROM search_term_view
      WHERE segments.date BETWEEN '${since}' AND '${until}'
        AND metrics.conversions > 0
    `);
    return rows.map((row) => ({
      term: row.search_term_view.search_term,
      campaignId: String(row.campaign.id),
      conversions: Number(row.metrics.conversions || 0),
    }));
  } catch (err) {
    logger.error(`[google-ads] convertingSearchTerms failed: ${err.message}`);
    return null;
  }
}

module.exports = {
  isConfigured,
  // Read-only GAQL access for the Intelligence Bar ops tools — mutations
  // stay behind the exported budget/status functions above.
  getCustomer,
  syncCampaigns,
  syncDailyPerformance,
  syncSearchTerms,
  SEARCH_TERMS_SYNCED_KEY,
  fetchCallViews,
  pauseCampaign,
  enableCampaign,
  updateBudget,
  addCampaignNegativeKeyword,
  removeCampaignNegativeKeyword,
  isSearchCampaign,
  readCampaignGeoTargets,
  findPostalGeoTargets,
  syncCampaignZipTargets,
  convertingSearchTerms,
  _private: {
    gaqlString,
    searchTermStatusName,
    buildCallViewQuery,
    gaqlDateRange,
  },
};
