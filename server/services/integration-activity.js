/**
 * Read-only 30-day activity counts (and active push device counts) for the
 * Settings > Integrations hub.
 *
 * Rules:
 * - Only reports counts from tables the portal already writes to.
 * - Never fabricates 0 when a query fails: failed queries return
 *   { tracked: true, available: false, count: null, label: null } so the UI
 *   renders "No count yet".
 * - Never exposes dollar totals (counts only).
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const WINDOW_DAYS = 30;
const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'linkedin', 'youtube'];
const LLM_PROVIDER_TO_INTEGRATION = {
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'gemini',
  typesafe: 'typesafe',
  cloudflare: 'cloudflare_workers_ai',
};

function fmtCount(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function plural(n, singular, pluralWord) {
  return `${fmtCount(n)} ${Number(n) === 1 ? singular : (pluralWord || `${singular}s`)}`;
}

function trackedResult(count, label, window = '30d') {
  return { tracked: true, available: true, count: Number(count), label, window };
}

function unavailableResult(window = '30d') {
  return { tracked: true, available: false, count: null, label: null, window };
}

async function readSafe(label, fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    logger.warn(`[integration-activity] ${label} lookup failed: ${err.message}`);
    return { ok: false, value: null };
  }
}

function countRow(row) {
  return parseInt(row?.count ?? 0, 10) || 0;
}

function sumRow(row) {
  return parseInt(row?.total ?? 0, 10) || 0;
}

function parsePlatformsPosted(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function extractPublishedPlatforms(raw) {
  const seen = new Set();
  for (const entry of parsePlatformsPosted(raw)) {
    if (typeof entry === 'string') {
      const key = entry.trim().toLowerCase();
      if (SOCIAL_PLATFORMS.includes(key)) seen.add(key);
    } else if (entry && typeof entry === 'object') {
      const key = String(entry.platform || '').trim().toLowerCase();
      const succeeded = entry.success === true || entry.status === 'published';
      if (SOCIAL_PLATFORMS.includes(key) && succeeded) seen.add(key);
    }
  }
  return seen;
}

function resolveLlmCounts(rows) {
  const byKind = { call: new Map(), chain: new Map(), session_turn: new Map() };
  for (const row of rows || []) {
    const kind = byKind[row.row_kind] ? row.row_kind : null;
    const provider = String(row.provider || '').trim().toLowerCase();
    const id = LLM_PROVIDER_TO_INTEGRATION[provider];
    if (!kind || !id) continue;
    byKind[kind].set(id, (byKind[kind].get(id) || 0) + countRow(row));
  }
  const merged = new Map(byKind.call.size > 0 ? byKind.call : byKind.chain);
  for (const [id, count] of byKind.session_turn.entries()) {
    merged.set(id, (merged.get(id) || 0) + count);
  }
  return merged;
}

function buildTwilioActivity(smsRes, callRes) {
  if (!smsRes.ok && !callRes.ok) return unavailableResult('30d');
  const parts = [];
  let total = 0;
  if (smsRes.ok) {
    parts.push(plural(smsRes.value, 'text'));
    total += smsRes.value;
  }
  if (callRes.ok) {
    parts.push(plural(callRes.value, 'call'));
    total += callRes.value;
  }
  return trackedResult(total, `${parts.join(' · ')} (30d)`, '30d');
}

function singleActivity(res, singular, pluralWord, window = '30d') {
  if (!res.ok) return unavailableResult(window);
  const suffix = window === 'active' ? '' : ` (${window})`;
  return trackedResult(res.value, `${plural(res.value, singular, pluralWord)}${suffix}`, window);
}

function readMessagingAndPayments(sinceIso, sinceDate) {
  return Promise.all([
    readSafe('sms_log', async () => countRow(
      await excludeUnresolvedSendReservations(db('sms_log').where('created_at', '>=', sinceIso)).count('* as count').first(),
    )),
    readSafe('call_log', async () => countRow(
      await whereNotSandboxCall(db('call_log').where('created_at', '>=', sinceIso)).count('* as count').first(),
    )),
    readSafe('sendgrid', async () => countRow(await db('email_messages').where('provider', 'sendgrid').whereNotNull('sent_at').where('sent_at', '>=', sinceIso).count('* as count').first())),
    readSafe('gmail', async () => countRow(await db('emails').where('received_at', '>=', sinceIso).count('* as count').first())),
    readSafe('stripe', async () => countRow(
      await db('payments')
        .where('status', 'paid')
        .where('payment_date', '>=', sinceDate)
        .where((qb) => qb.whereNotNull('stripe_payment_intent_id').orWhereNotNull('stripe_charge_id'))
        .count('* as count')
        .first(),
    )),
    readSafe('plaid', async () => countRow(await db('bank_transactions').where('source', 'plaid').where('txn_date', '>=', sinceDate).count('* as count').first())),
  ]);
}

function readAdsAndSocial(sinceIso, sinceDate) {
  return Promise.all([
    readSafe('ad_clicks', async () => {
      const rows = await db('ad_performance_daily as p')
        .join('ad_campaigns as c', 'c.id', 'p.campaign_id')
        .where('p.date', '>=', sinceDate)
        .whereIn('c.platform', ['google_ads', 'facebook'])
        .select('c.platform')
        .sum('p.clicks as total')
        .groupBy('c.platform');
      return new Map((rows || []).map((r) => [String(r.platform), sumRow(r)]));
    }),
    readSafe('meta_capi', async () => countRow(
      await db('meta_conversion_uploads').where({ status: 'sent', test_mode: false }).where('sent_at', '>=', sinceIso).count('* as count').first(),
    )),
    readSafe('lsa_leads', async () => countRow(
      await db('lsa_leads').whereRaw('COALESCE(lead_created_at, first_seen_at) >= ?', [sinceIso]).count('* as count').first(),
    )),
    readSafe('google_reviews', async () => countRow(
      await db('google_reviews').whereRaw('COALESCE(review_created_at, created_at) >= ?', [sinceIso]).count('* as count').first(),
    )),
    readSafe('social_posts', async () => {
      const rows = await db('social_media_posts')
        .where({ status: 'published' })
        .where((qb) => qb.where('published_at', '>=', sinceIso).orWhere((q) => q.whereNull('published_at').andWhere('created_at', '>=', sinceIso)))
        .select('platforms_posted');
      const counts = Object.fromEntries(SOCIAL_PLATFORMS.map((p) => [p, 0]));
      for (const row of rows || []) {
        for (const platform of extractPublishedPlatforms(row.platforms_posted)) {
          counts[platform] += 1;
        }
      }
      return counts;
    }),
  ]);
}

function readAiDataInfraAndMobile(sinceIso, sinceDate) {
  return Promise.all([
    readSafe('llm_dispatch_log', async () => {
      const rows = await db('llm_dispatch_log')
        .where('created_at', '>=', sinceIso)
        .whereIn('row_kind', ['call', 'session_turn', 'chain'])
        .whereNotNull('provider')
        .select('row_kind', 'provider')
        .count('* as count')
        .groupBy('row_kind', 'provider');
      return resolveLlmCounts(rows);
    }),
    readSafe('perplexity', async () => countRow(
      await db('seo_llm_mentions').where({ llm_platform: 'perplexity' }).where('created_at', '>=', sinceIso).count('* as count').first(),
    )),
    readSafe('gsc', async () => sumRow(
      await db('gsc_performance_daily').where('device', 'all').where('date', '>=', sinceDate).sum('clicks as total').first(),
    )),
    readSafe('dataforseo', async () => countRow(
      await db('seo_rank_history').where('check_date', '>=', sinceDate).count('* as count').first(),
    )),
    readSafe('sam_gov', async () => countRow(
      await db('bid_opportunities').where({ source: 'sam_gov' }).where('created_at', '>=', sinceIso).count('* as count').first(),
    )),
    readSafe('bouncie', async () => countRow(
      await db('mileage_log').where({ source: 'bouncie' }).where('trip_date', '>=', sinceDate).count('* as count').first(),
    )),
    readSafe('growthbook', async () => countRow(
      await db('experiment_exposures').where('exposed_at', '>=', sinceIso).count('* as count').first(),
    )),
    readSafe('aws_s3', async () => countRow(
      await db('service_photos').where('created_at', '>=', sinceIso).count('* as count').first(),
    )),
    readSafe('push_subscriptions', async () => {
      const rows = await db('push_subscriptions')
        .where({ active: true })
        .select('platform')
        .count('* as count')
        .groupBy('platform');
      return new Map((rows || []).map((r) => [String(r.platform || 'web').toLowerCase(), countRow(r)]));
    }),
  ]);
}

function mapAdAndSocialActivity(adClicks, metaCapi, lsaLeads, gbpReviews, socialPosts) {
  const map = {
    google_ads: adClicks.ok
      ? trackedResult(adClicks.value.get('google_ads') || 0, `${plural(adClicks.value.get('google_ads') || 0, 'ad click')} (30d)`)
      : unavailableResult(),
    meta_ads: adClicks.ok
      ? trackedResult(adClicks.value.get('facebook') || 0, `${plural(adClicks.value.get('facebook') || 0, 'ad click')} (30d)`)
      : unavailableResult(),
    meta_capi: singleActivity(metaCapi, 'conversion sent', 'conversions sent'),
    google_lsa: singleActivity(lsaLeads, 'lead'),
    google_business_profile: singleActivity(gbpReviews, 'review synced', 'reviews synced'),
  };
  for (const platform of SOCIAL_PLATFORMS) {
    map[platform] = socialPosts.ok
      ? trackedResult(socialPosts.value[platform] || 0, `${plural(socialPosts.value[platform] || 0, 'post published', 'posts published')} (30d)`)
      : unavailableResult();
  }
  return map;
}

function mapLlmAndPushActivity(llmCounts, pushSubs) {
  const map = {};
  for (const id of Object.values(LLM_PROVIDER_TO_INTEGRATION)) {
    map[id] = llmCounts.ok
      ? trackedResult(llmCounts.value.get(id) || 0, `${plural(llmCounts.value.get(id) || 0, 'AI call')} (30d)`)
      : unavailableResult();
  }
  map.apns = pushSubs.ok
    ? trackedResult(pushSubs.value.get('ios') || 0, `${plural(pushSubs.value.get('ios') || 0, 'active iOS device')}`, 'active')
    : unavailableResult('active');
  map.fcm = pushSubs.ok
    ? trackedResult(pushSubs.value.get('android') || 0, `${plural(pushSubs.value.get('android') || 0, 'active Android device')}`, 'active')
    : unavailableResult('active');
  map.web_push = pushSubs.ok
    ? trackedResult(pushSubs.value.get('web') || 0, `${plural(pushSubs.value.get('web') || 0, 'active browser')}`, 'active')
    : unavailableResult('active');
  return map;
}

async function getIntegrationActivityCounts(now = new Date()) {
  const sinceIso = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
  const sinceDate = etDateString(addETDays(now, -WINDOW_DAYS));

  const [msgPay, adsSoc, aiInfra] = await Promise.all([
    readMessagingAndPayments(sinceIso, sinceDate),
    readAdsAndSocial(sinceIso, sinceDate),
    readAiDataInfraAndMobile(sinceIso, sinceDate),
  ]);

  const [smsRes, callRes, sendgridRes, gmailRes, stripeRes, plaidRes] = msgPay;
  const [adClicks, metaCapi, lsaLeads, gbpReviews, socialPosts] = adsSoc;
  const [llmCounts, perplexity, gsc, dataforseo, samGov, bouncie, growthbook, awsS3, pushSubs] = aiInfra;

  return {
    twilio: buildTwilioActivity(smsRes, callRes),
    sendgrid: singleActivity(sendgridRes, 'email sent', 'emails sent'),
    gmail: singleActivity(gmailRes, 'email synced', 'emails synced'),
    stripe: singleActivity(stripeRes, 'payment'),
    plaid: singleActivity(plaidRes, 'transaction synced', 'transactions synced'),
    ...mapAdAndSocialActivity(adClicks, metaCapi, lsaLeads, gbpReviews, socialPosts),
    ...mapLlmAndPushActivity(llmCounts, pushSubs),
    perplexity: singleActivity(perplexity, 'mention check'),
    google_search_console: singleActivity(gsc, 'search click'),
    dataforseo: singleActivity(dataforseo, 'rank check'),
    sam_gov: singleActivity(samGov, 'bid found', 'bids found'),
    bouncie: singleActivity(bouncie, 'trip logged', 'trips logged'),
    growthbook: singleActivity(growthbook, 'experiment view'),
    aws_s3: singleActivity(awsS3, 'service photo'),
  };
}

module.exports = {
  getIntegrationActivityCounts,
  _private: { extractPublishedPlatforms, resolveLlmCounts, buildTwilioActivity },
};
