'use strict';

/**
 * One alert a day while any bid still has no decision. A new bid rings once, in the bell only, and one left there
 * could pass its due date unseen. This is ONE standing row for every undecided bid, with one phone banner, Monday to
 * Saturday from 8 AM to 6 PM Eastern: it rings on the first tick of the day, its words then follow the list without
 * ringing (except for a new bid due within 2 days), and it closes by itself once no bid waits. Done hides it until the next ring. Admins only.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, etParts } = require('../../utils/datetime-et');
const { raiseAdminAlert } = require('../admin-alert-compose');
const { closeAdminAlertKeys } = require('../admin-alert-episodes');
const alerts = require('./alerts');

const UNDECIDED_KEY = 'bid-desk:undecided';
const BANNER_KIND = 'bids_undecided';
// A new bid's own alert has the first day, unless the bid is due within 2 days: then it is named at once.
const WAIT_MS = 24 * 60 * 60 * 1000;
const SOON_MS = 2 * WAIT_MS;
const waitedSince = (now) => new Date(now.getTime() - WAIT_MS);

function inHours(now) {
  const { hour, dayOfWeek } = etParts(now);
  return dayOfWeek !== 0 && hour >= 8 && hour < 18;
}

// Soonest due first. A Check bid (its title does not name our work) never rings. A bid past its due date is left out: closeLapsedBids closes it.
function undecidedBids(now) {
  return db('bid_opportunities as b').leftJoin('emails as e', 'e.id', 'b.first_email_id')
    .where({ 'b.status': 'new', 'b.historical': false, 'b.trade_unclear': false })
    .where((q) => q.where('b.created_at', '<=', waitedSince(now)).orWhere('b.due_at', '<=', new Date(now.getTime() + SOON_MS)))
    .where((q) => q.whereNull('b.due_at').orWhere('b.due_at', '>', now))
    .orderByRaw('b.due_at ASC NULLS LAST, b.created_at ASC')
    .select('b.id', 'b.project_title', 'b.gc_or_agency', 'b.buyer_name', 'b.due_at', 'b.due_confirmed', 'b.created_at',
      'e.subject as first_subject', 'e.from_name as first_from_name', 'e.from_address as first_from_address');
}

/** Never throws. Returns how many bids still wait. */
async function remindUndecidedBids({ now = new Date() } = {}) {
  try {
    const bids = await undecidedBids(now);
    if (!bids.length) {
      await closeAdminAlertKeys(db, [UNDECIDED_KEY], 'bid_decided', { now, resolution: 'No bid is waiting for a decision' });
    } else if (inHours(now)) {
      const today = etDateString(now);
      // New bids due within 2 days. One that arrives after today's ring rings again.
      const rushed = bids.filter((bid) => bid.created_at > waitedSince(now)).map((bid) => bid.id).sort();
      const { spec, detail } = alerts.undecidedSpec(bids);
      await raiseAdminAlert('lead', { ...spec, doneWhen: 'bid_decided' }, {
        bell: true, bannerKind: BANNER_KIND, dedupeKey: UNDECIDED_KEY, detail,
        // autoCleared: false, so a row that closed itself and rings again can close itself again.
        metadata: { autoCleared: false, itemKeys: rushed },
        dedupeVersion: today, refreshOnDedupe: true, bumpOnRefresh: true,
        ringOnRefresh: (_row, meta) => meta.dedupeVersion !== today || rushed.some((id) => !meta.itemKeys?.includes(id)),
      });
    }
    return bids.length;
  } catch (err) {
    logger.error(`[bid-desk] undecided alert failed: ${require('../notification-service').safeErrorSummary(err)}`);
    return 0;
  }
}

module.exports = { remindUndecidedBids, UNDECIDED_KEY };
