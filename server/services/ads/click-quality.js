'use strict';

/**
 * Google Ads click-quality monitor and Search-safeguard reader.
 * Automatic alerts use Google-reported campaign metrics ONLY (>= $150 7d spend,
 * >= 10 invalid clicks, >= 25% raise / < 20% clear hysteresis on active Search).
 * Invalid clicks are filtered by Google before billing (never dollars lost).
 */
const { enums } = require('google-ads-api');
const db = require('../../models/db');
const { alertEpisodesLive } = require('../../config/feature-gates');
const { composeAdminAlert, raiseAdminAlert, breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { fitAction } = require('../admin-alert-names');
const { hasNewItemKeys } = require('../ops-digest');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const ALERT_KEY = 'ads-health:click-quality';
const CATEGORY = 'system';
const AREA = 'Leads';
const LINK = '/admin/ppc';
const ALERT_WINDOW_DAYS = 7;
const DASHBOARD_WINDOW_DAYS = 30;
const MIN_SPEND_USD = 150;
const MIN_INVALID_CLICKS = 10;
const RAISE_RATE = 0.25;
const CLEAR_RATE = 0.20;
const SEARCH_CHANNELS = new Set(['SEARCH', '2']);

function isSearchChannel(channelType) {
  return SEARCH_CHANNELS.has(String(channelType ?? '').trim().toUpperCase());
}

function enumName(enumObj, val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val;
  return enumObj?.[val] ?? String(val);
}

// Completed ET day range ending yesterday: length = `days` full calendar days.
function completedETRange(days, now = new Date()) {
  return { startDay: etDateString(addETDays(now, -days)), endDay: etDateString(addETDays(now, -1)) };
}

function weightedInvalidRate(clicks, invalidClicks) {
  const denom = clicks + invalidClicks;
  return denom > 0 ? invalidClicks / denom : 0;
}

const NETWORK_CHECKS = [
  ['target_search_network', 'Search Partners'],
  ['target_content_network', 'Display Network'],
];

function evaluateCampaignHygiene(r) {
  if (!r?.campaign) return null;
  const channel = enumName(enums.AdvertisingChannelType, r.campaign.advertising_channel_type);
  if (!isSearchChannel(channel)) return null;

  const issues = [];
  const geo = enumName(enums.PositiveGeoTargetType, r.campaign.geo_target_type_setting?.positive_geo_target_type);
  if (!geo) issues.push('Location targeting could not be verified');
  else if (geo !== 'PRESENCE') issues.push('Location targeting allows outside interest (not Presence only)');
  const net = r.campaign.network_settings || {};
  for (const [key, label] of NETWORK_CHECKS) {
    if (net[key] === true) issues.push(`${label} is ON`);
    else if (net[key] !== false) issues.push(`${label} setting could not be verified`);
  }

  const autoSettings = Array.isArray(r.campaign.asset_automation_settings) ? r.campaign.asset_automation_settings : [];
  const urlExp = autoSettings.find((s) => enumName(enums.AssetAutomationType, s.asset_automation_type) === 'FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION');
  if (urlExp && enumName(enums.AssetAutomationStatus, urlExp.asset_automation_status) !== 'OPTED_OUT') {
    issues.push('Final URL expansion is ON');
  }
  return { id: String(r.campaign.id), name: r.campaign.name || `Campaign ${r.campaign.id}`, ok: issues.length === 0, issues };
}

async function readCampaignHygiene(customer) {
  if (!customer || typeof customer.query !== 'function') return null;
  const rows = await customer.query(`
    SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
      campaign.geo_target_type_setting.positive_geo_target_type,
      campaign.network_settings.target_search_network,
      campaign.network_settings.target_content_network,
      campaign.asset_automation_settings
    FROM campaign
    WHERE campaign.status = 'ENABLED'
  `);
  const campaigns = rows.map(evaluateCampaignHygiene).filter(Boolean);
  return { checked: campaigns.length, allOk: campaigns.every((c) => c.ok), campaigns };
}

async function readClickQualitySummary(now = new Date()) {
  const { startDay, endDay } = completedETRange(DASHBOARD_WINDOW_DAYS, now);
  const perfRes = await db.raw(
    `SELECT c.id, c.campaign_name AS name, c.status, c.campaign_type,
       COALESCE(SUM(p.clicks) FILTER (WHERE (p.metadata->>'invalid_clicks') ~ '^[0-9]+$'), 0)::int AS clicks,
       COALESCE(SUM(CASE WHEN (p.metadata->>'invalid_clicks') ~ '^[0-9]+$' THEN (p.metadata->>'invalid_clicks')::int ELSE 0 END), 0)::int AS invalid_clicks,
       COUNT(p.date) FILTER (WHERE (p.metadata->>'invalid_clicks') ~ '^[0-9]+$')::int AS days_with_data,
       COUNT(p.date)::int AS days_total
     FROM ad_campaigns c
     LEFT JOIN ad_performance_daily p ON p.campaign_id = c.id AND p.date BETWEEN ? AND ?
     WHERE c.platform = 'google_ads' AND c.status != 'removed'
     GROUP BY c.id, c.campaign_name, c.status, c.campaign_type
     ORDER BY c.campaign_name`,
    [startDay, endDay],
  );

  const campaigns = (perfRes?.rows || [])
    .filter((r) => isSearchChannel(r.campaign_type))
    .map((r) => {
      const clicks = Number(r.clicks || 0);
      const invalidClicks = Number(r.invalid_clicks || 0);
      return {
        id: String(r.id),
        name: r.name,
        status: r.status,
        clicks,
        invalidClicks,
        invalidClickRatePct: Math.round(weightedInvalidRate(clicks, invalidClicks) * 1000) / 10,
        daysWithData: Number(r.days_with_data || 0),
        daysTotal: Number(r.days_total || 0),
      };
    });
  return { windowDays: DASHBOARD_WINDOW_DAYS, campaigns };
}

async function readEligibleAlertCandidates(now = new Date()) {
  const { startDay, endDay } = completedETRange(ALERT_WINDOW_DAYS, now);
  const res = await db.raw(
    `SELECT c.id, c.campaign_name AS name, c.campaign_type,
       COALESCE(SUM(p.cost), 0)::numeric AS spend_7d,
       COALESCE(SUM(p.clicks), 0)::int AS clicks_7d,
       COALESCE(SUM(CASE WHEN (p.metadata->>'invalid_clicks') ~ '^[0-9]+$' THEN (p.metadata->>'invalid_clicks')::int ELSE 0 END), 0)::int AS invalid_7d,
       COUNT(p.date)::int AS rows_7d,
       COUNT(p.date) FILTER (WHERE (p.metadata->>'invalid_clicks') ~ '^[0-9]+$')::int AS metadata_rows_7d
     FROM ad_campaigns c
     JOIN ad_performance_daily p ON p.campaign_id = c.id AND p.date BETWEEN ? AND ?
     WHERE c.platform = 'google_ads' AND c.status = 'active'
     GROUP BY c.id, c.campaign_name, c.campaign_type`,
    [startDay, endDay],
  );

  return (res?.rows || [])
    .filter((r) => isSearchChannel(r.campaign_type))
    .map((r) => {
      const clicks = Number(r.clicks_7d || 0);
      const invalidClicks = Number(r.invalid_7d || 0);
      const rows = Number(r.rows_7d || 0);
      return {
        id: String(r.id),
        name: r.name,
        spend: Number(r.spend_7d || 0),
        clicks,
        invalidClicks,
        rate: weightedInvalidRate(clicks, invalidClicks),
        complete: rows > 0 && Number(r.metadata_rows_7d || 0) === rows,
      };
    });
}

function buildAlertPayload(breached) {
  const itemKeys = breached.map((c) => `campaign:${c.id}`).sort();
  const top = breached[0];
  const pct = (top.rate * 100).toFixed(1);
  const fallbackAction = `Check invalid clicks on a Search campaign (${pct}%)`;
  const action = breached.length === 1
    ? (breaksAlertRules(top.name)
      ? fallbackAction
      : fitAction(AREA, top.name, [
        (n) => `Check invalid clicks on ${n} (${pct}%)`,
        (n) => `Invalid clicks on ${n} (${pct}%)`,
        () => fallbackAction,
      ]))
    : `Check invalid clicks on ${breached.length} Search campaigns`;
  const namedWhy = `Google blocked ${top.invalidClicks} invalid clicks (${pct}%) on ${top.name} over 7 days ($${top.spend.toFixed(0)} billed)`;
  const fallbackWhy = `Google blocked ${top.invalidClicks} invalid clicks (${pct}%) on a Search campaign over 7 days ($${top.spend.toFixed(0)} billed)`;
  const rawWhy = breached.length === 1
    ? (breaksAlertRules(namedWhy) ? fallbackWhy : namedWhy)
    : `${breached.length} active Search campaigns topped 25% Google-blocked invalid clicks over 7 days`;
  const detail = breached
    .map((c) => `${c.name}: ${c.invalidClicks} invalid / ${c.clicks + c.invalidClicks} total (${(c.rate * 100).toFixed(1)}%), $${c.spend.toFixed(2)} billed spend (7d)`)
    .join('\n');

  return {
    spec: {
      area: AREA, action, why: cutAtWord(rawWhy, MAX_WHY_CHARS), severity: 'needs-you',
      link: LINK, subject: { type: 'check', id: ALERT_KEY }, doneWhen: 'count_zero', who: 'person',
    },
    detail,
    itemKeys,
    count: itemKeys.length,
  };
}

async function evaluateClickQualityAlert({ now = new Date() } = {}) {
  const eligible = (await readEligibleAlertCandidates(now)).filter((c) => c.spend >= MIN_SPEND_USD);
  if (eligible.some((c) => !c.complete)) return { outcome: 'incomplete', count: 0 };

  const breached = eligible.filter((c) => c.invalidClicks >= MIN_INVALID_CLICKS && c.rate >= RAISE_RATE);
  const stillElevated = eligible.filter((c) => c.invalidClicks >= MIN_INVALID_CLICKS && c.rate >= CLEAR_RATE);

  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${ALERT_KEY}`]);
    const episodes = alertEpisodesLive() ? require('../admin-alert-episodes') : null;
    const openMetas = episodes ? await episodes.openAdminAlertMetadata(trx, ALERT_KEY) : [];
    const openKeys = new Set(openMetas.flatMap((m) => (Array.isArray(m.itemKeys) ? m.itemKeys : [])));
    const held = stillElevated.filter((c) => openKeys.has(`campaign:${c.id}`));

    if (!breached.length) {
      if (held.length) return { outcome: 'held_hysteresis', count: held.length };
      const closed = episodes
        ? Number(await episodes.closeAdminAlertKeys(trx, [ALERT_KEY], 'count_zero', {
          now, resolution: 'Cleared: alerted Search campaigns are back below 20% invalid clicks or $150 7-day spend',
        })) || 0
        : 0;
      return { outcome: closed ? 'closed' : 'clear', count: 0 };
    }

    const breachedIds = new Set(breached.map((c) => c.id));
    const active = [...breached, ...held.filter((c) => !breachedIds.has(c.id))];
    const composed = buildAlertPayload(active);
    const opts = {
      dedupeKey: ALERT_KEY,
      trx,
      bell: true,
      refreshOnDedupe: true,
      ringOnRefresh: (_existing, existingMeta) => hasNewItemKeys(composed.itemKeys, existingMeta?.itemKeys),
      bumpOnRefresh: true,
      detail: composed.detail,
      metadata: { itemKeys: composed.itemKeys, count: composed.count },
    };
    const result = episodes
      ? await (async () => {
        const alert = composeAdminAlert(composed.spec);
        return episodes.raiseAdminAlertWithReopen(CATEGORY, alert.headline, alert.why, {
          ...opts, link: alert.link, metadata: { ...opts.metadata, ...alert.metadata },
        });
      })()
      : await raiseAdminAlert(CATEGORY, composed.spec, opts);

    if (!result) throw new Error('click quality alert row was not written');
    const outcome = result.suppressed ? 'suppressed' : (!result.deduped ? 'raised' : (result.refreshed ? (result.rung === false ? 'refreshed' : 'raised') : 'unchanged'));
    return { outcome, count: composed.count };
  });
}

module.exports = {
  ALERT_KEY,
  MIN_SPEND_USD,
  MIN_INVALID_CLICKS,
  RAISE_RATE,
  CLEAR_RATE,
  readCampaignHygiene,
  readClickQualitySummary,
  evaluateClickQualityAlert,
  _private: { isSearchChannel, completedETRange, weightedInvalidRate, buildAlertPayload },
};
