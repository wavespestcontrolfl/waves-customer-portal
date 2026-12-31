'use strict';

/**
 * The bell for a used-up AI credit. The key pool raises it when a provider's
 * last credit key says its credit is gone, because from then on those calls
 * bill the main key. The hourly spend check (llm-cost.js) clears it once a
 * credit key answers a call after the latest run-out, so next month's rings anew.
 */
const logger = require('../logger');

const CATEGORY = 'llm_cost';
const KEY_PREFIX = 'ai-credit-out:';
const PROVIDER_NAMES = Object.freeze({ anthropic: 'Claude', openai: 'ChatGPT' });
// A call that was already running when the credit ended can land just after it.
const SETTLE_AFTER_MS = 10 * 60 * 1000;

async function raiseCreditOut(provider, { now = new Date() } = {}) {
  try {
    const name = PROVIDER_NAMES[provider];
    const composed = require('../admin-alert-compose').composeAdminAlert({
      area: 'System',
      action: `check ${name} spend, its free credit is used up`,
      why: `${name} calls now bill the main key until the credit resets`,
      severity: 'needs-you',
      link: '/admin/agents',
      subject: { type: 'check', id: `ai-credit-${provider}` },
      doneWhen: 'credit_back',
      who: 'person',
    });
    return await require('../admin-alert-episodes').raiseAdminAlertWithReopen(CATEGORY, composed.headline, composed.why, {
      link: composed.link,
      dedupeKey: `${KEY_PREFIX}${provider}`,
      // A run-out while the bell stands moves outAt without ringing, so a credit call from before it cannot clear it.
      dedupeVersion: now.toISOString(),
      refreshOnDedupe: true,
      ringOnRefresh: false,
      metadata: { ...composed.metadata, lane: 'llm_cost', kind: 'credit_out', provider, outAt: now.toISOString() },
    });
  } catch (err) {
    logger.warn(`[credit-keys] ${provider} credit-out alert failed: ${err.message}`);
    return null;
  }
}

/** Close the bell of every provider whose credit key has answered a call since it last ran out. */
async function settleCreditOut(conn, now = new Date()) {
  const episodes = require('../admin-alert-episodes');
  const back = [];
  for (const item of await episodes.openAdminAlertMetadata(conn, KEY_PREFIX)) {
    const served = await conn('llm_dispatch_log')
      .where({ row_kind: 'call', provider: item.provider, billed_key: 'credit', ok: true })
      .where('created_at', '>', new Date(new Date(item.outAt).getTime() + SETTLE_AFTER_MS))
      .first('id');
    if (served) back.push(item.dedupeKey);
  }
  if (!back.length) return 0;
  return episodes.closeAdminAlertKeys(conn, back, 'credit_back', { now, resolution: 'The free credit is paying again' });
}

module.exports = { raiseCreditOut, settleCreditOut };
