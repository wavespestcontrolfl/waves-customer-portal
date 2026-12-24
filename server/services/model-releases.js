// New-model alert: once a day, compare the providers' live model lists
// (model-discovery, read-only, no tokens) with the ids seen before, and ring
// one bell for what is new. Runs beside the daily AI spend check
// (scheduler.js, 7:40 AM ET); it adds no cron of its own.
//
// Seen ids live in one system_settings row: { [provider]: { [release]: day } },
// where day is the ET date it was first seen. A provider's first run records
// its whole list; only a model the provider dates inside RECENT_DAYS counts as
// new then. A provider that is unavailable is left alone, so an outage never
// reads as "everything is new" the next day.

const db = require('../models/db');
const logger = require('./logger');
const discovery = require('./model-discovery');
const { etDateString } = require('../utils/datetime-et');

const STATE_KEY = 'ai_model_releases_seen';
const RECENT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAKERS = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Google' };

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

// Pure: what one provider's list adds to what was seen. The shortest id stands
// for its release, so the plain name wins over a dated snapshot.
function newReleases({ provider, items }, seen, inUse, now) {
  const found = new Map();
  for (const item of [...items].sort((a, b) => a.id.length - b.id.length)) {
    const key = releaseKey(item.id);
    if (!seen?.[key] && !found.has(key)) found.set(key, item);
  }
  const added = [...found.keys()];
  const fresh = [...found]
    .filter(([key, item]) => !inUse.has(key) && (seen ? true : isRecent(item.createdAt, now)))
    .map(([, item]) => ({ provider, id: item.id, label: item.label }));
  return { added, fresh };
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
  const makers = [...new Set(fresh.map((m) => MAKERS[m.provider]))].join(' and ');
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
  }, { bell: true, dedupeKey: `ai-model-releases:${day}`, detail: fresh.map((m) => m.label).join('\n') });
}

/**
 * Seen ids are saved only after the bell is stored, so a failure repeats the
 * check the next day instead of losing the news.
 */
async function runModelReleaseCheck({ now = new Date(), conn = db, fetchImpl = fetch } = {}) {
  const lists = await Promise.all(discovery.PROVIDERS.map((p) => discovery.listProvider(p, { fetchImpl, force: true })));
  const live = lists.filter((l) => l.available && l.items.length > 0);
  if (!live.length) return { checked: 0, fresh: [] };
  const seen = await readSeen(conn);
  const inUse = releasesInUse();
  const day = etDateString(now);
  const results = live.map((list) => ({ provider: list.provider, ...newReleases(list, seen[list.provider], inUse, now) }));
  const fresh = results.flatMap((r) => r.fresh);
  if (fresh.length) {
    const alert = await raiseReleaseAlert(fresh, day);
    if (!alert || (alert.id == null && !alert.suppressed)) throw new Error('new model alert was not persisted');
  }
  for (const { provider, added } of results) {
    seen[provider] = { ...seen[provider], ...Object.fromEntries(added.map((key) => [key, day])) };
  }
  if (results.some((r) => r.added.length)) await saveSeen(conn, seen, now);
  if (fresh.length) logger.info(`[model-releases] ${fresh.length} new model(s): ${fresh.map((m) => m.id).join(', ')}`);
  return { checked: live.length, fresh };
}

module.exports = { runModelReleaseCheck, releaseKey, STATE_KEY };
