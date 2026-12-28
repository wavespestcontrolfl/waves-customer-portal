'use strict';

// The friend-joined bell (owner 2026-12-28). A member gives us a friend's name and phone ahead of time
// (referral-engine submitReferral), which saves an open referral. The credits only follow a plan visit once that
// referral is converted, and nothing said when the friend joined, so an unconverted one paid nobody. Now a friend on
// a plan whose phone matches an open referral gets one admin row with Confirm <referrer>: the Queue's own Convert
// (convertReferral), run with deferredOnly, so nothing is sent and no money moves at the tap. It is offered only for
// one open referral, only while rewards wait for a plan visit, and not when it earns the referrer a milestone (a
// bonus and a text at once); those are answered in Referrals → Queue. A friend who came in on their own (no saved
// referral) is referral-inbound-bell.js's row; the two never ring for the same customer.

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { isEnabled } = require('../config/feature-gates');
const { composeAdminAlert, raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction, shortDateET, tidyName } = require('./admin-alert-names');
const episodes = require('./admin-alert-episodes');
const engine = require('./referral-engine');
const inbound = require('./referral-inbound');
const { confirmLabel, fitWhy } = require('./referral-inbound-bell');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');

const CATEGORY = 'customer';
const AREA = 'Customers';
const KEY_PREFIX = 'referral-joined:';
const LINK = '/admin/referrals?tab=queue';
const BUTTON_KIND = 'referral_joined';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOSED = { confirmed: 'Referrer confirmed', gone: 'No longer waiting in Referrals → Queue' };

const keyFor = (customerId) => `${KEY_PREFIX}${customerId}`;
// phoneIdentityKey (utils/phone.js) in SQL: a US number by its ten digits however it was typed, any other country's
// by its full number, and null (which matches nothing) for anything else.
const phoneKey = (column) => {
  const digits = `regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g')`;
  return `(case when ${digits} ~ '^1[0-9]{10}$' then right(${digits}, 10) when ltrim(${column}) like '+%' then '+' || ${digits}
    when length(${digits}) = 10 then ${digits} end)`;
};

// One card per friend: a customer on a plan whose phone an open referral names. A phone that already converted or
// paid a referral is settled (creditReferralOnFirstService pays once per phone). Profiles that share the phone are
// one friend: the first one that joined. A household never refers itself.
async function listJoinedReferrals(conn = db, { customerId = null } = {}) {
  const friends = conn('customers').whereNull('deleted_at').whereRaw(inbound.ON_PLAN_SQL)
    .whereRaw(`${phoneKey('phone')} is not null`)
    .modify((qb) => {
      if (INTERNAL_TEST_CUSTOMERS.length) {
        qb.whereNotIn(conn.raw("lower(coalesce(first_name, '') || ' ' || coalesce(last_name, ''))"), INTERNAL_TEST_CUSTOMERS);
      }
    })
    .select(conn.raw(`distinct on (${phoneKey('phone')}) id, first_name, last_name, phone, email, account_id, waveguard_tier, monthly_rate, ${phoneKey('phone')} as phone_key`))
    .orderByRaw(`${phoneKey('phone')}, created_at, id`);
  const rows = await conn('referrals as r')
    .join(friends.as('f'), 'f.phone_key', conn.raw(phoneKey('r.referee_phone')))
    .join('customers as m', 'm.id', 'r.referrer_customer_id')
    .whereNull('m.deleted_at')
    .whereIn('r.status', engine.CONVERTIBLE_STATUSES)
    .whereNull('r.converted_at')
    .whereNotExists(conn('referrals as o').whereRaw(`${phoneKey('o.referee_phone')} = f.phone_key`)
      .where((q) => q.whereNotNull('o.converted_at').orWhere('o.first_service_completed', true)).select(conn.raw('1')))
    .modify((qb) => { if (customerId) qb.where('f.id', customerId); })
    .orderBy('r.created_at', 'asc')
    .select('f.id as customer_id', 'f.first_name', 'f.last_name', 'f.waveguard_tier', 'f.monthly_rate',
      'r.id as referral_id', 'r.promoter_id', 'r.referrer_customer_id', 'r.created_at',
      'm.first_name as member_first', 'm.last_name as member_last',
      conn.raw('to_jsonb(f) as friend'), conn.raw("jsonb_build_object('id', m.id, 'account_id', m.account_id, 'phone', m.phone, 'email', m.email) as member"));
  const cards = new Map();
  for (const row of rows.filter((r) => !inbound.sameHousehold(r.friend, r.member))) {
    const card = cards.get(row.customer_id) || {
      customerId: row.customer_id, name: tidyName(`${row.first_name || ''} ${row.last_name || ''}`) || 'a new customer',
      tier: row.waveguard_tier, monthlyRate: Number(row.monthly_rate), referrals: [],
    };
    card.referrals.push({
      id: row.referral_id, promoterId: row.promoter_id, referrerCustomerId: row.referrer_customer_id,
      referrer: tidyName(`${row.member_first || ''} ${row.member_last || ''}`) || 'A customer', createdAt: row.created_at,
    });
    cards.set(row.customer_id, card);
  }
  return [...cards.values()];
}

// Why Confirm is not on the row, or null when it is.
async function confirmBlock(conn, card, deferred) {
  if (card.referrals.length > 1) return 'several';
  if (!deferred) return 'reward_not_deferred';
  const promoter = card.referrals[0].promoterId
    ? await conn('referral_promoters').where({ id: card.referrals[0].promoterId }).first('total_referrals_converted', 'milestone_level')
    : null;
  const earns = promoter && engine.milestoneLevelEarned(Number(promoter.total_referrals_converted || 0) + 1, promoter.milestone_level);
  return earns ? 'milestone' : null;
}

const NEXT = {
  several: 'pick the referrer in the Queue',
  reward_not_deferred: 'rewards pay at once now, so convert in the Queue',
  milestone: 'it earns a milestone bonus, so convert in the Queue',
};
const CREDITS_FOLLOW = 'referral credits follow the next plan visit';

function composeCard(card, block) {
  const [{ referrer, createdAt }] = card.referrals;
  const next = NEXT[block] || CREDITS_FOLLOW;
  const how = card.referrals.length > 1 ? `${card.referrals.length} customers referred them` : `${referrer} referred them`;
  return {
    area: AREA,
    action: fitAction(AREA, card.name, [(who) => `confirm ${who}'s referrer`]),
    why: fitWhy([`Joined a plan; ${how} ${shortDateET(createdAt)}; ${next}.`, `Joined a plan; ${how}; ${next}.`]),
    severity: 'needs-you',
    link: LINK,
    subject: { type: 'customer', id: String(card.customerId) },
    doneWhen: 'referral_answered',
    who: 'person',
    buttons: block ? null : {
      kind: BUTTON_KIND,
      items: [{
        id: 'confirm',
        label: confirmLabel(referrer),
        prompt: fitWhy([`Make ${referrer} the referrer of ${card.name} (${CREDITS_FOLLOW})?`, `Make ${referrer} the referrer of ${card.name}?`]),
        args: { referralId: String(card.referrals[0].id) },
      }],
    },
  };
}

// A copy violation (an odd name) still rings through raiseAdminAlert's fallback, and throws under tests.
function raiseRow(spec, opts) {
  let alert;
  try { alert = composeAdminAlert(spec); } catch (err) {
    if (err.code !== 'ADMIN_ALERT_RULE') throw err;
    return raiseAdminAlert(CATEGORY, spec, { ...opts, bell: true });
  }
  return episodes.raiseAdminAlertWithReopen(CATEGORY, alert.headline, alert.why, { ...opts, bell: true, link: alert.link, metadata: { ...opts.metadata, ...alert.metadata } });
}

// One friend's row, under the row's own advisory lock, with the card read again inside it.
async function syncCard(customerId, { now, deferred }) {
  const dedupeKey = keyFor(customerId);
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${dedupeKey}`]);
    const [card] = await listJoinedReferrals(trx, { customerId });
    if (!card) {
      const closed = await episodes.closeAdminAlertKeys(trx, [dedupeKey], 'referral_answered', { now, resolution: CLOSED.gone });
      return closed ? 'closed' : 'unchanged';
    }
    const spec = composeCard(card, await confirmBlock(trx, card, deferred));
    const result = await raiseRow(spec, {
      dedupeKey, trx, refreshOnDedupe: true, ringOnRefresh: () => false,
      // The buttons are content: a changed referral rewrites the row even when its words stay the same.
      dedupeVersion: crypto.createHash('sha1').update(JSON.stringify(spec.buttons)).digest('hex').slice(0, 16),
      metadata: { customerId: String(customerId), buttons: null },
    });
    if (!result) throw new Error('referral bell row was not written');
    return result.rang ? 'raised' : 'unchanged';
  });
}

// Every friend waiting, plus every open row. One friend's failure is logged and never stops the rest.
async function syncReferralJoinedBells({ now = new Date() } = {}) {
  const tally = { raised: 0, unchanged: 0, closed: 0, failed: 0 };
  const ids = new Set((await episodes.openAdminAlertKeys(db, KEY_PREFIX)).map((key) => key.slice(KEY_PREFIX.length)).filter((id) => UUID_RE.test(id)));
  for (const card of await listJoinedReferrals()) ids.add(String(card.customerId));
  if (!ids.size) return tally;
  const deferred = isEnabled('referralStep2') || (await engine.getSettings()).require_service_completion === true;
  for (const customerId of ids) {
    try {
      tally[await syncCard(customerId, { now, deferred })] += 1;
    } catch (err) {
      tally.failed += 1;
      logger.warn(`[referral-joined-bell] ${customerId} not synced: ${err.code || err.message}`);
    }
  }
  return tally;
}

const refused = (code, message, close) => ({ ok: false, code, message, ...(close ? { close } : {}) });

// A tap (admin-alert-buttons.js runs it): the friend is read again, and only the referral the button names converts.
async function runButton({ row, item }) {
  const customerId = String(row.metadata?.subject?.id || '');
  if (item.id !== 'confirm' || !UUID_RE.test(customerId)) return refused('unknown_action', 'This button is not known.');
  const [card] = await listJoinedReferrals(db, { customerId });
  if (!card) return refused('answered', 'This referral was already answered.', CLOSED.gone);
  const [referral, another] = card.referrals;
  if (another || String(referral.id) !== String(item.args?.referralId)) {
    return refused('referrer_changed', 'The referral changed. Convert it in Referrals → Queue.');
  }
  try {
    const result = await engine.convertReferral(referral.id, {
      customerId, tier: card.tier, monthlyValue: card.monthlyRate || null, deferredOnly: true,
    });
    if (result.alreadyConverted) return refused('answered', 'This referral was already answered.', CLOSED.gone);
  } catch (err) {
    if (!err.statusCode) throw err;
    return refused(String(err.code || 'refused').toLowerCase(), err.message);
  }
  return { ok: true, message: `${referral.referrer} is confirmed as ${card.name}'s referrer. Referral credits follow the next plan visit.`, resolution: CLOSED.confirmed };
}

module.exports = { listJoinedReferrals, syncReferralJoinedBells, buttonHandler: { live: () => true, run: runButton } };
