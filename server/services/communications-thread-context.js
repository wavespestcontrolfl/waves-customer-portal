const INLINE_PENDING_DRAFT_INTENTS = ['photo_triage', 'estimate_clarify'];
const OPEN_QUOTE_STATUSES = ['draft', 'sent', 'viewed', 'scheduled'];

function parseFlags(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function formatOpenQuote(row) {
  if (!row || !row.id) return null;
  return {
    id: row.id,
    status: row.status || null,
    monthlyTotal: row.monthly_total != null ? Number(row.monthly_total) : null,
    onetimeTotal: row.onetime_total != null ? Number(row.onetime_total) : null,
    createdAt: row.created_at || null,
  };
}

function formatNextVisit(svc) {
  if (!svc || !svc.id) return null;
  return {
    id: svc.id,
    scheduledDate: svc.scheduled_date || null,
    windowStart: svc.window_start || null,
    windowEnd: svc.window_end || null,
    serviceType: svc.service_type || null,
  };
}

function formatInlinePendingDraft(row) {
  if (!row || !row.id || !row.draft_response) return null;
  const flags = parseFlags(row.flags);
  return {
    id: row.id,
    intent: row.intent,
    draftResponse: row.draft_response,
    inboundMessage: row.inbound_message || null,
    contextSummary: row.context_summary || null,
    recipientPhone: row.sms_from_phone || flags.phone || flags.toPhone || flags.leadPhone || row.customer_phone || null,
    flags: {
      gauge_version: flags.gauge_version || null,
      assessment_type: flags.assessment_type || null,
      assessment_id: flags.assessment_id || null,
    },
    createdAt: row.created_at || null,
  };
}

async function loadThreadContext({ db, customerId, isTechnician, soonestUpcomingVisit, logger }) {
  if (!customerId) return { nextVisit: null, openQuote: null };

  const nextVisitPromise = (async () => {
    try {
      if (typeof soonestUpcomingVisit !== 'function') return null;
      const svc = await soonestUpcomingVisit([customerId]);
      return formatNextVisit(svc);
    } catch (err) {
      logger?.warn?.(`[communications] next-visit context skipped: ${err?.code || err?.name || 'error'}`);
      return null;
    }
  })();

  const openQuotePromise = (async () => {
    if (isTechnician) return null;
    try {
      const row = await db('estimates')
        .where({ customer_id: customerId })
        .whereNull('archived_at')
        .whereIn('status', OPEN_QUOTE_STATUSES)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .first('id', 'status', 'monthly_total', 'onetime_total', 'created_at');
      return formatOpenQuote(row);
    } catch (err) {
      logger?.warn?.(`[communications] open-quote context skipped: ${err?.code || err?.name || 'error'}`);
      return null;
    }
  })();

  const [nextVisit, openQuote] = await Promise.all([nextVisitPromise, openQuotePromise]);
  return { nextVisit, openQuote };
}

function applyPhoneLast10Filter(qb, phoneLast10) {
  qb.whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10])
    .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10])
    .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(c.phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10])
    .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(md.flags->>'phone', ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10])
    .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(md.flags->>'toPhone', ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10])
    .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(md.flags->>'leadPhone', ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10]);
}

async function loadInlinePendingDrafts({ db, customerId, phoneLast10, isTechnician, logger }) {
  if (isTechnician || (!customerId && !phoneLast10)) return [];
  try {
    let q = db('message_drafts as md')
      .leftJoin('sms_log as s', 'md.sms_log_id', 's.id')
      .leftJoin('customers as c', 'md.customer_id', 'c.id')
      .where('md.status', 'pending')
      .whereIn('md.intent', INLINE_PENDING_DRAFT_INTENTS)
      .whereNotNull('md.draft_response')
      .whereRaw("NULLIF(TRIM(md.draft_response), '') IS NOT NULL");

    if (customerId && phoneLast10) {
      q = q.andWhere(function matchCustomerOrUnlinkedPhone() {
        this.where('md.customer_id', customerId).orWhere(function unlinkedPhoneMatch() {
          this.whereNull('md.customer_id').andWhere(function byPhone() {
            applyPhoneLast10Filter(this, phoneLast10);
          });
        });
      });
    } else if (customerId) {
      q = q.andWhere('md.customer_id', customerId);
    } else {
      q = q.andWhere(function byPhoneOnly() {
        applyPhoneLast10Filter(this, phoneLast10);
      });
    }

    const rows = await q
      .orderBy('md.created_at', 'desc')
      .orderBy('md.id', 'desc')
      .limit(3)
      .select(
        'md.id',
        'md.intent',
        'md.draft_response',
        'md.inbound_message',
        'md.context_summary',
        'md.flags',
        'md.created_at',
        's.from_phone as sms_from_phone',
        'c.phone as customer_phone',
      );
    if (!Array.isArray(rows)) return [];
    return rows.map(formatInlinePendingDraft).filter(Boolean);
  } catch (err) {
    logger?.warn?.(`[communications] inline pending drafts skipped: ${err?.code || err?.name || 'error'}`);
    return [];
  }
}

async function loadComposerThreadSupplement({
  db,
  customerId,
  phoneLast10,
  isTechnician = false,
  soonestUpcomingVisit,
  logger,
}) {
  const [threadContext, pendingDrafts] = await Promise.all([
    loadThreadContext({ db, customerId, isTechnician, soonestUpcomingVisit, logger }),
    loadInlinePendingDrafts({ db, customerId, phoneLast10, isTechnician, logger }),
  ]);
  return { threadContext, pendingDrafts };
}

module.exports = {
  INLINE_PENDING_DRAFT_INTENTS,
  OPEN_QUOTE_STATUSES,
  loadThreadContext,
  loadInlinePendingDrafts,
  loadComposerThreadSupplement,
};
