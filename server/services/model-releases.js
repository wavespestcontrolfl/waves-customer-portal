// New-model alert: every hour, compare the makers' live model lists
// (model-discovery, read-only, no tokens) with the ids seen before, and ring
// one bell for what is new. Runs beside the hourly AI spend check
// (scheduler.js, :15); it adds no cron of its own. Anthropic, OpenAI and Google
// come from their own lists, xAI and Meta from OpenRouter's public one
// (owner 2026-12-30: hourly, Grok, Muse, and OpenAI's voice and picture models).
//
// Seen ids live in one system_settings row: { [list]: { [release]: day } },
// where day is the ET date it was first seen. A list's first run records it
// whole; only a model dated inside RECENT_DAYS counts as new then. A source
// that is unavailable is left alone, so an outage never reads as "everything
// is new" the next hour. The run still fails, after the other sources are saved,
// so a source that stays dark shows as a failing job instead of as no news.

const { createHash } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const discovery = require('./model-discovery');
const { etDateString } = require('../utils/datetime-et');

const STATE_KEY = 'ai_model_releases_seen';
const RECENT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAKERS = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Google' };
// These two lists grew on 2026-12-30 (voice, pictures, transcription), so they are
// saved under a new name: the older models that joined are recorded, not rung.
const SAVED_AS = { openai: 'openai-all', gemini: 'gemini-all' };

// One release, however many ids it ships under: a dated snapshot, a numbered
// build and "-latest" are the same model as the plain name.
function releaseKey(id) {
  return String(id).toLowerCase().replace(/-latest$/, '').replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{3})$/, '');
}

// Every release a lane or a selector runs on today: nothing to tell the owner about.
function releasesInUse() {
  const { lanes, selectors } = require('./model-switchboard').getSwitchboard();
  const legs = lanes.flatMap((l) => [l.primary, l.fallback, l.retry, ...l.also]);
  return new Set([...legs.map((leg) => leg?.model), ...selectors.map((s) => s.current)].filter(Boolean).map(releaseKey));
}

const isRecent = (createdAt, now) => createdAt != null && now.getTime() - new Date(createdAt).getTime() < RECENT_DAYS * DAY_MS;

// Pure: what one list adds to what was seen. The shortest id stands for its
// release, so the plain name wins over a dated snapshot.
function newReleases({ provider, items }, seen, inUse, now) {
  const list = SAVED_AS[provider] || provider;
  const known = { ...seen[provider], ...seen[list] };
  const found = new Map();
  for (const item of [...items].sort((a, b) => a.id.length - b.id.length)) {
    const key = releaseKey(item.id);
    if (!found.has(key)) found.set(key, item);
  }
  const added = [...found.keys()].filter((key) => !seen[list]?.[key]);
  const fresh = added
    .filter((key) => !known[key] && !inUse.has(key) && (seen[list] ? true : isRecent(found.get(key).createdAt, now)))
    .map((key) => ({ maker: found.get(key).maker || MAKERS[provider], id: found.get(key).id, label: found.get(key).label }));
  return { list, added, fresh };
}

async function readSeen(conn) {
  const row = await conn('system_settings').where({ key: STATE_KEY }).first('value');
  return row?.value ? JSON.parse(row.value) : {};
}

async function saveSeen(conn, seen, now) {
  await conn('system_settings')
    .insert({ key: STATE_KEY, value: JSON.stringify(seen), category: 'ai', description: 'AI models already seen in the provider lists', created_at: now, updated_at: now })
    .onConflict('key')
    .merge(['value', 'updated_at']);
}

function raiseReleaseAlert(fresh, day) {
  const makers = new Intl.ListFormat('en', { type: 'conjunction' }).format(new Set(fresh.map((m) => m.maker)));
  // The key names the models, so a second release on the same day rings too.
  const ids = createHash('sha256').update(fresh.map((m) => m.id).sort().join()).digest('hex').slice(0, 12);
  const one = fresh.length === 1;
  return require('./admin-alert-compose').raiseAdminAlert('agents', {
    area: 'System',
    action: one ? `look at ${fresh[0].label}`.slice(0, 50).trim() : `look at ${fresh.length} new AI models`,
    why: one ? `${makers} released it and no job uses it yet` : `New from ${makers} and not used by any job yet`,
    severity: 'needs-you',
    link: '/admin/agents?tab=models',
    subject: { type: 'check', id: 'ai-model-releases' },
    doneWhen: 'models_reviewed',
    who: 'person',
  }, { bell: true, dedupeKey: `ai-model-releases:${day}:${ids}`, detail: fresh.map((m) => m.label).join('\n') });
}

/**
 * Seen ids are saved only after the bell is stored, so a failure repeats the
 * check the next hour instead of losing the news.
 */
async function runModelReleaseCheck({ now = new Date(), conn = db, fetchImpl = fetch } = {}) {
  const lists = await Promise.all(discovery.RELEASE_SOURCES.map((source) => discovery.listReleases(source, { fetchImpl })));
  const live = lists.filter((l) => l.available && l.items.length > 0);
  const seen = await readSeen(conn);
  const inUse = releasesInUse();
  const day = etDateString(now);
  const results = live.map((list) => newReleases(list, seen, inUse, now));
  const fresh = results.flatMap((r) => r.fresh);
  if (fresh.length) {
    const alert = await raiseReleaseAlert(fresh, day);
    if (!alert || (alert.id == null && !alert.suppressed)) throw new Error('new model alert was not persisted');
  }
  for (const { list, added } of results) {
    seen[list] = { ...seen[list], ...Object.fromEntries(added.map((key) => [key, day])) };
  }
  if (results.some((r) => r.added.length)) await saveSeen(conn, seen, now);
  if (fresh.length) logger.info(`[model-releases] ${fresh.length} new model(s): ${fresh.map((m) => m.id).join(', ')}`);
  const dark = lists.filter((l) => !live.includes(l)).map((l) => `${l.provider} (${l.reason || 'empty list'})`);
  if (dark.length) throw new Error(`model lists not read: ${dark.join(', ')}`);
  return { checked: live.length, fresh };
}

module.exports = { runModelReleaseCheck, releaseKey, STATE_KEY };
