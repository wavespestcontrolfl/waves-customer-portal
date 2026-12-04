'use strict';

const db = require('../../models/db');
const logger = require('../logger');
const { composeAdminAlert } = require('../admin-alert-compose');

async function saveHealthSnapshot(key, description, snapshot) {
  await db('system_settings')
    .insert({ key, value: JSON.stringify(snapshot), description, updated_at: db.fn.now() })
    .onConflict('key')
    .merge(['value', 'description', 'updated_at']);
}

async function syncEngineeringDigest({
  key, subject, spec, text, itemKeys, count, resolvedBy, preserveOnEmpty = false,
}) {
  const OpsDigest = require('../ops-digest');
  if (!count) {
    if (preserveOnEmpty) return { count: 0, outcome: 'preserved_on_error' };
    const retired = await OpsDigest.resolveOpsDigest({ key, source: null, resolvedBy, throwOnError: true });
    return { count: 0, outcome: retired ? 'retired' : 'clear' };
  }
  if (typeof OpsDigest.inAppEnabled === 'function' && !OpsDigest.inAppEnabled()) {
    logger.warn(`[${key}] in-app ops digest disabled; skipping delivery (${count} finding(s))`);
    return { count, outcome: 'in_app_disabled' };
  }
  const alert = composeAdminAlert(spec);
  const result = await OpsDigest.deliverOpsDigest({
    key,
    subject,
    headline: alert.headline,
    summary: alert.why,
    text,
    audience: 'engineering',
    link: alert.link,
    dedupeKey: key,
    refreshOnDedupe: true,
    fallOff: true,
    count,
    itemKeys,
    metadata: alert.metadata,
    sendEmail: async () => ({ ok: false, error: `${key} has no email path` }),
  });
  if (result?.channel !== 'in_app') throw new Error(`${key} digest row was not written`);
  return { count, outcome: 'recorded' };
}

module.exports = { saveHealthSnapshot, syncEngineeringDigest };
