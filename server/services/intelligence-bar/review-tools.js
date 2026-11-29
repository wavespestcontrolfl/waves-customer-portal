/**
 * Intelligence Bar — Review & Reputation Tools
 * server/services/intelligence-bar/review-tools.js
 *
 * Tools for managing Google reviews, AI reply drafting,
 * review request outreach, and review velocity tracking.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays, startOfETMonth, etMonthStart, parseETDateTime } = require('../../utils/datetime-et');

const { DRAFT_REPLY_PREFIX, isDraftReply, hasRealReply, whereNeedsRealReply, whereHasRealReply } = require('../review-reply/draft-prefix');

function whereNotDismissed(qb) {
  qb.where(function () {
    this.where('google_reviews.dismissed', false).orWhereNull('google_reviews.dismissed');
  });
}

const REVIEW_PIN_FIELDS = ['id', 'customer_id', 'link_source', 'reviewer_name', 'location_id',
  'star_rating', 'review_created_at', 'review_text', 'review_reply', 'missing_since', 'dismissed'];
function reviewReplyVersion(review) {
  return require('./pending-actions').paramsHash('submit_review_reply',
    Object.fromEntries(REVIEW_PIN_FIELDS.map(field => [field,
      review[field] instanceof Date ? review[field].toISOString() : review[field] ?? null])));
}
function reviewPinChanged(review, pin) {
  return pin && (reviewReplyVersion(review) !== pin.version
    || (pin.resourceName && review.gbp_review_name !== pin.resourceName));
}

async function loadReviewReplyPin(reviewId) {
  const review = await db('google_reviews').where('id', reviewId).first([...REVIEW_PIN_FIELDS, 'gbp_review_name']);
  if (!review || review.reviewer_name === '_stats' || review.missing_since || review.dismissed) return null;
  return { review_id: review.id, reviewer: review.reviewer_name, location: review.location_id,
    rating: review.star_rating, review_created_at: review.review_created_at,
    customer_id: review.customer_id || null, attribution: review.link_source || null,
    _pin: { version: reviewReplyVersion(review), resourceName: review.gbp_review_name || null } };
}

const REVIEW_TOOLS = [
  {
    name: 'get_review_stats',
    description: `Get review overview: total reviews, avg rating, breakdown by stars, per-location stats, unresponded count, response rate, new this month.
Use for: "how are our reviews?", "what's our Google rating?", "which location has the most reviews?"`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_unresponded_reviews',
    description: `Get reviews that need a reply. Prioritizes low-star reviews first. Shows reviewer name, text, rating, location, date.
Use for: "any reviews need replies?", "show me unanswered reviews", "any negative reviews we haven't responded to?"`,
    input_schema: {
      type: 'object',
      properties: {
        max_rating: { type: 'number', description: 'Only show reviews at or below this rating (e.g. 3 for negative)' },
        location: { type: 'string', description: 'Filter by location ID' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'draft_review_reply',
    description: `Generate an AI-written reply for a specific Google review. Returns a draft for operator approval — does NOT post it automatically.
Use for: "draft a reply for the Smith review", "write a response to that 3-star review"`,
    input_schema: {
      type: 'object',
      properties: {
        review_id: { type: 'string', format: 'uuid', description: 'Review UUID' },
      },
      required: ['review_id'],
    },
  },
  {
    name: 'submit_review_reply',
    description: `Post a reply to a Google review. ALWAYS show the draft and ask for confirmation first.
Use for: "post that reply", "send the response I just approved"`,
    input_schema: {
      type: 'object',
      properties: {
        review_id: { type: 'string', format: 'uuid' },
        reply_text: { type: 'string', description: 'The reply to post' },
        grounding_token: { type: 'string', description: 'The grounding_token returned by draft_review_reply for this exact draft (required — binds the reply to the review it was written for AND to the exact reply_draft text; submit that text unchanged)' },
      },
      required: ['review_id', 'reply_text', 'grounding_token'],
    },
  },
  {
    name: 'get_outreach_candidates',
    description: `Find customers who are good candidates for a review request: recently serviced, active, no existing review, not over-asked.
Use for: "who should we ask for reviews?", "review request candidates", "eligible customers for outreach"`,
    input_schema: {
      type: 'object',
      properties: {
        location: { type: 'string', description: 'Filter by location/zone' },
        min_tier: { type: 'string', enum: ['Bronze', 'Silver', 'Gold', 'Platinum'], description: 'Only customers at or above this tier' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'trigger_review_request',
    description: `Send a review request SMS to a customer. Creates a review_request record and triggers the SMS flow.
ALWAYS confirm with the operator before sending.
Use for: "send a review request to Smith", "ask Henderson for a review"`,
    input_schema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string' },
        customer_name: { type: 'string', description: 'Alternative: find by name' },
      },
    },
  },
  {
    name: 'search_reviews',
    description: `Search reviews by text, reviewer name, rating, or location.
Use for: "find reviews mentioning lawn care", "show me all 1-star reviews", "reviews from Lakewood Ranch location"`,
    input_schema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Text search in review content or reviewer name' },
        rating: { type: 'number', description: 'Filter by exact star rating (1-5)' },
        location: { type: 'string' },
        responded: { type: 'boolean', description: 'true=has reply, false=no reply' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'get_review_trends',
    description: `Analyze review trends over time: reviews per month, average rating trend, response rate trend.
Use for: "are our reviews improving?", "review trend over the last 6 months", "is our response rate going up?"`,
    input_schema: {
      type: 'object',
      properties: {
        months: { type: 'number', description: 'How many months back (default 6)' },
      },
    },
  },
  {
    name: 'get_velocity_pipeline',
    description: `Get the review request velocity pipeline: how many requests sent, reminded, converted to reviews, declined. Shows conversion rates.
Use for: "how's our review velocity?", "what's the conversion rate on review requests?", "outreach pipeline stats"`,
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Look back N days (default 30)' },
      },
    },
  },
];


// ─── EXECUTION ──────────────────────────────────────────────────

async function executeReviewTool(toolName, input, actionContext = {}) {
  try {
    switch (toolName) {
      case 'get_review_stats': return await getReviewStats();
      case 'get_unresponded_reviews': return await getUnrespondedReviews(input);
      case 'draft_review_reply': return await draftReviewReply(input.review_id);
      case 'submit_review_reply': return await submitReviewReply(input.review_id, input.reply_text, input.grounding_token,
        { reviewPin: input._ib_review_pin, actorId: actionContext.actorId });
      case 'get_outreach_candidates': return await getOutreachCandidates(input);
      case 'trigger_review_request': return await triggerReviewRequest(input);
      case 'search_reviews': return await searchReviews(input);
      case 'get_review_trends': return await getReviewTrends(input.months || 6);
      case 'get_velocity_pipeline': return await getVelocityPipeline(input.days || 30);
      default: return { error: `Unknown review tool: ${toolName}` };
    }
  } catch (err) {
    logger.error(`[intelligence-bar:reviews] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

async function getReviewStats() {
  // Live rows only, across EVERY aggregate: this tool answers "what's our
  // Google rating / review count right now", and rows Google has removed
  // (missing_since stamped) are retained history, not current state — they
  // stay visible in the Reviews page's dedicated Removed view instead.
  const reviews = db('google_reviews')
    .where('reviewer_name', '!=', '_stats')
    .whereNull('missing_since');

  const [totals, unresponded, respondedRow, thisMonth, perLocation, breakdown] = await Promise.all([
    reviews.clone().select(db.raw('COUNT(*) as total'), db.raw('ROUND(AVG(star_rating)::numeric, 1) as avg_rating')).first(),
    reviews.clone().modify(whereNeedsRealReply).modify(whereNotDismissed).count('* as count').first(),
    reviews.clone().modify(whereHasRealReply).count('* as count').first(),
    reviews.clone().where('review_created_at', '>=', startOfETMonth().toISOString()).count('* as count').first(),
    reviews.clone().select('location_id', db.raw('COUNT(*) as count'), db.raw('ROUND(AVG(star_rating)::numeric, 1) as avg_rating')).groupBy('location_id'),
    reviews.clone().select('star_rating', db.raw('COUNT(*) as count')).groupBy('star_rating').orderBy('star_rating', 'desc'),
  ]);

  const total = parseInt(totals?.total || 0);
  const responded = parseInt(respondedRow?.count || 0);
  const responseRate = total > 0 ? Math.round(responded / total * 100) : 0;

  const starBreakdown = {};
  breakdown.forEach(b => { starBreakdown[b.star_rating] = parseInt(b.count); });

  return {
    total_reviews: total,
    avg_rating: parseFloat(totals?.avg_rating || 0),
    unresponded: parseInt(unresponded?.count || 0),
    new_this_month: parseInt(thisMonth?.count || 0),
    response_rate: responseRate,
    star_breakdown: starBreakdown,
    per_location: perLocation.map(l => ({
      location: l.location_id,
      count: parseInt(l.count),
      avg_rating: parseFloat(l.avg_rating),
    })),
  };
}


async function getUnrespondedReviews(input) {
  const { max_rating, location, limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 10, 50);

  let query = db('google_reviews')
    .where('reviewer_name', '!=', '_stats')
    .modify(whereNeedsRealReply)
    .modify(whereNotDismissed)
    // A review Google has removed (missing_since stamped) has no live GBP
    // resource — it is evidence, not an actionable reply target.
    .whereNull('google_reviews.missing_since')
    .leftJoin('customers', 'google_reviews.customer_id', 'customers.id')
    .select('google_reviews.*', 'customers.first_name as cust_first', 'customers.last_name as cust_last', 'customers.waveguard_tier')
    .orderBy('star_rating', 'asc') // Low stars first (priority)
    .orderBy('review_created_at', 'desc');

  if (max_rating) query = query.where('star_rating', '<=', max_rating);
  if (location) query = query.where('location_id', location);

  const reviews = await query.limit(limit);

  return {
    unresponded: reviews.map(r => ({
      id: r.id,
      reviewer: r.reviewer_name,
      rating: r.star_rating,
      text: r.review_text,
      location: r.location_id,
      date: r.review_created_at,
      matched_customer: r.cust_first ? `${r.cust_first} ${r.cust_last}` : null,
      customer_tier: r.waveguard_tier,
    })),
    total: reviews.length,
    priority_note: max_rating ? `Showing reviews rated ${max_rating} stars or below` : 'Sorted by rating (lowest first)',
  };
}


async function draftReviewReply(reviewId) {
  const review = await db('google_reviews').where('id', reviewId).first();
  if (!review || review.reviewer_name === '_stats') return { error: 'Review not found' };
  if (review.missing_since) {
    return { error: 'This review has been removed from Google — replies are disabled. The row is retained as evidence for a missing-reviews support case.' };
  }
  // ONE drafter for every path (admin button, this tool, the auto-reply
  // runner): public-safe grounding + deterministic verifier, via the shared
  // cross-provider dispatcher. No raw SDK client, no second prompt.
  const { buildReplyGrounding } = require('../review-reply/grounding');
  const Drafter = require('../review-reply/drafter');
  const grounding = await buildReplyGrounding(review);
  const recentReplies = await Drafter.loadRecentPostedReplies(review.location_id);
  const draft = await Drafter.draftReviewReply({ grounding, recentReplies });
  if (!draft.ok) {
    return {
      error: draft.reason === 'provider_unavailable'
        ? 'Reply providers are unavailable right now.'
        : `No draft passed the safety checks (${(draft.rejections || []).join(', ')}) — this one needs a human-written reply.`,
    };
  }
  return {
    draft: true,
    review_id: reviewId,
    reviewer: review.reviewer_name,
    rating: review.star_rating,
    review_text: review.review_text,
    reply_draft: draft.text,
    reply_mode: draft.mode,
    // Binds this draft to the review + account facts it was written from;
    // submit_review_reply requires it (validated inside the publish claim).
    grounding_token: require('../review-reply/runner').groundingToken(review, grounding, draft.text),
    note: 'This is a DRAFT. Say "post it" or "send it" to submit (pass grounding_token back), or "revise it" to regenerate.',
  };
}


async function submitReviewReply(reviewId, replyText, groundingToken, { reviewPin, actorId }) {
  const { parseGroundingToken } = require('../review-reply/runner');
  // Posts to Google through the canonical publisher (liveness lock + audit).
  // This tool used to write review_reply locally and claim the reply would
  // "sync to Google" — it never did. Now it either reaches Google or errors.
  const { publishReviewReply, ReviewReplyError } = require('../review-reply/publisher');
  let submitGuard = null;
  // reply_text is a MODEL-proposed tool argument: it may differ from the
  // verified draft the operator saw. Re-run the canonical verifier against
  // fresh grounding before anything reaches Google (fail closed).
  try {
    const review = await db('google_reviews').where('id', reviewId).first();
    if (!review || review.reviewer_name === '_stats') return { error: 'Review not found' };
    if (reviewPinChanged(review, reviewPin)) {
      return { error: 'The review identity or content changed. Review a fresh proposal.', code: 'preview_changed', preview_changed: true };
    }
    if (review.missing_since) return { error: 'This review has been removed from Google — replies are disabled. The row is retained as evidence for a missing-reviews support case.' };
    const { buildReplyGrounding } = require('../review-reply/grounding');
    const Drafter = require('../review-reply/drafter');
    const grounding = await buildReplyGrounding(review);
    const recentReplies = await Drafter.loadRecentPostedReplies(review.location_id);
    const verdict = Drafter.verifyReplyText(replyText, grounding, { recentReplies });
    if (verdict) return { error: `That reply does not pass the public-reply safety checks (${verdict}). Draft it again with draft_review_reply; the bar can\'t post a reply that fails them from here.`, code: 'verifier_reject', rejection: verdict };
    // The draft is bound to the review + account facts it was WRITTEN from
    // (the grounding_token draft_review_reply returned), not to whatever the
    // row says at submission time: a reviewer rewrite the sync recorded in
    // between must refuse a draft written for the old review. Same shared
    // guard as the editor's AI drafts, validated inside the publish claim.
    const { pipelineDraftGuard } = require('../review-reply/runner');
    const parsedToken = parseGroundingToken(groundingToken);
    if (!parsedToken) {
      return { error: 'Draft it first with draft_review_reply and pass its grounding_token back unchanged — the token binds the reply to the review it was written for.', code: 'grounding_token_required' };
    }
    // Conversational confirmation approves ONE text: the reply_draft the
    // operator read. A different verifier-valid variant is not approved.
    const { replyTextFingerprint } = require('../review-reply/runner');
    if (!parsedToken.text || parsedToken.text !== replyTextFingerprint(replyText)) {
      return { error: 'reply_text must be exactly the reply_draft that was approved. Re-run draft_review_reply if a different wording is wanted.', code: 'draft_text_mismatch' };
    }
    const draftGuard = pipelineDraftGuard(replyText, { groundingToken });
    submitGuard = fresh => reviewPinChanged(fresh, reviewPin)
      ? 'The approved review identity or content changed.' : draftGuard(fresh);
  } catch (err) {
    if (err instanceof ReviewReplyError) return { error: err.message, code: err.code };
    return { error: `Could not verify the reply before posting (${err.message}).`, code: 'verify_failed' };
  }
  try {
    const result = await publishReviewReply({
      reviewId,
      text: replyText,
      actor: { type: 'ib', adminUserId: actorId || null },
      // This tool submits a draft for an UNANSWERED review; it is not an
      // explicit edit of a known reply, so it takes the non-overwrite path
      // (local + live Google reply checks) and yields to anyone who answered
      // meanwhile.
      allowOverwrite: false,
      autoFields: require('../review-reply/runner').manualReplyCloseFields(db),
      guard: submitGuard,
      expectedAccountFingerprint: parseGroundingToken(groundingToken).account,
    });
    const review = await db('google_reviews').where('id', reviewId).first();
    logger.info(`[intelligence-bar:reviews] Posted reply to review ${reviewId}`);
    return {
      success: true,
      review_id: reviewId,
      reviewer: review?.reviewer_name || null,
      google_posted: result.googlePosted,
      note: result.googlePosted
        ? 'Reply posted to Google.'
        : 'Google Business Profile is not configured in this environment — the reply was saved locally only.',
      // The card presents this as an irreversible PUBLIC post — a
      // local-only save surfaces as a warning the card renders (GH r9 P2).
      ...(result.googlePosted ? {} : {
        warning: 'The reply was saved locally only — it was NOT posted to Google (Business Profile not configured in this environment).',
      }),
    };
  } catch (err) {
    if (err instanceof ReviewReplyError) return { error: err.message, code: err.code };
    throw err;
  }
}


async function getOutreachCandidates(input) {
  const { location, min_tier, limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 20, 100);
  const thirtyDaysAgo = etDateString(addETDays(new Date(), -30));

  let query = db('customers')
    .where('customers.active', true)
    .whereNull('customers.deleted_at')
    .whereExists(function () {
      this.select(db.raw(1)).from('scheduled_services')
        .whereRaw('scheduled_services.customer_id = customers.id')
        .where('scheduled_services.status', 'completed')
        .where('scheduled_services.scheduled_date', '>=', thirtyDaysAgo);
    })
    .whereNotExists(function () {
      this.select(db.raw(1)).from('google_reviews')
        .whereRaw('google_reviews.customer_id = customers.id');
    })
    .select('customers.id', 'customers.first_name', 'customers.last_name',
      'customers.phone', 'customers.city', 'customers.waveguard_tier');

  if (location) query = query.whereILike('customers.city', `%${location}%`);
  if (min_tier) {
    const tierOrder = { Bronze: 1, Silver: 2, Gold: 3, Platinum: 4 };
    const minVal = tierOrder[min_tier] || 1;
    query = query.whereIn('customers.waveguard_tier', Object.entries(tierOrder).filter(([, v]) => v >= minVal).map(([k]) => k));
  }

  const customers = await query.orderBy('customers.waveguard_tier', 'desc').limit(limit);

  // Check if review request was already sent
  const ids = customers.map(c => c.id);
  const sentRequests = ids.length > 0
    ? await db('review_requests').whereIn('customer_id', ids).select('customer_id', 'status')
    : [];
  const sentMap = {};
  sentRequests.forEach(r => { sentMap[r.customer_id] = r.status; });

  return {
    candidates: customers.map(c => ({
      id: c.id,
      name: `${c.first_name} ${c.last_name}`,
      phone: c.phone,
      city: c.city,
      tier: c.waveguard_tier,
      already_asked: sentMap[c.id] || null,
    })),
    total: customers.length,
  };
}


async function triggerReviewRequest(input) {
  const { customer_id, customer_name } = input;

  let customer;
  if (customer_id) {
    customer = await db('customers').where('id', customer_id).whereNull('deleted_at').first();
  } else if (customer_name) {
    customer = await db('customers').whereNull('deleted_at').where(function () {
      const s = `%${customer_name}%`;
      this.whereILike('first_name', s).orWhereILike('last_name', s)
        .orWhereRaw("TRIM(first_name || ' ' || COALESCE(last_name, '')) ILIKE ?", [s]);
    }).first();
  }
  if (!customer) return { error: 'Customer not found' };
  // The effective SMS recipient is what the centralized sender resolves
  // (service contact when consented, else the account holder) — validate
  // THAT, not the bare primary phone, so a service-contact-only account is
  // neither refused here nor promised a card that cannot execute.
  // Opt-in aware, like the sender: a contact who has not replied YES yet
  // resolves to the account holder.
  const { resolveServiceContactSmsRecipient } = require('../recipient-optin');
  const target = await resolveServiceContactSmsRecipient(customer);
  if (!target.phone) return { error: `${customer.first_name} ${customer.last_name} has no phone number` };
  // W0B pinned recipient: the operator approved THIS phone on the card —
  // enforced here before ReviewService.create.
  if (input._pinned_phone && String(target.phone) !== String(input._pinned_phone)) {
    return { error: 'The review-request recipient changed after the card was shown — nothing was sent. Ask again for a fresh card.', preview_changed: true };
  }

  // Check if already sent recently. "Last 30 days" is a rolling DURATION, not a
  // calendar boundary, so compare created_at (a UTC timestamp) against the exact
  // instant 30×24h ago — both sides are UTC instants, so there's no ET leak. A
  // bare ET date string here would be read as midnight in the session tz and
  // wrongly block a request sent early on the cutoff date (Codex #1378 P2).
  const recent = await db('review_requests')
    .where({ customer_id: customer.id })
    .where('created_at', '>=', new Date(Date.now() - 30 * 86400000).toISOString())
    .first();
  if (recent) {
    // A card-confirmed run promised a send: suppression here is a failed
    // effect, never a silent Done (the route also re-checks before commit).
    if (input._pinned_phone) {
      return { error: 'A review request was already sent to this customer in the last 30 days — nothing was sent. Ask again after the cooldown.', preview_changed: true, already_sent: true };
    }
    return { already_sent: true, status: recent.status, sent_at: recent.created_at, note: 'Already sent a review request in the last 30 days' };
  }

  // Create request
  try {
    const ReviewService = require('../review-request');
    const request = await ReviewService.create({
      customerId: customer.id,
      triggeredBy: 'intelligence_bar',
      // The approved phone rides to the FINAL recipient read (GH r14 P1):
      // sendSMS re-resolves the recipient from a fresh customer load, so
      // the pre-create check above cannot cover a phone changed after it —
      // the sender itself refuses the drifted number.
      expectedPhone: input._pinned_phone || null,
    });
    const fresh = await db('review_requests').where({ id: request.id }).first().catch(() => null);
    const status = fresh?.status || request.status || 'pending';

    logger.info(`[intelligence-bar:reviews] Triggered review request for customer ${customer.id}`);

    return {
      success: true,
      customer: `${customer.first_name} ${customer.last_name}`,
      phone: target.phone,
      request_id: request.id,
      status,
      sent_at: fresh?.sms_sent_at || null,
      note: fresh?.sms_sent_at
        ? 'Review request SMS sent through the centralized messaging policy.'
        : 'Review request created; status reflects whether it is queued, blocked, or awaiting retry.',
      // The card promised "Send review request" — an unsent SMS surfaces as
      // a warning the card renders, never only a note (GH r9 P2).
      ...(fresh?.sms_sent_at ? {} : {
        warning: request.sendOutcome?.failed === 'review_link_clicked'
          ? `${require('../review-click-guard').REVIEW_LINK_CLICKED_REASON} Nothing was sent.`
          : 'The review request was recorded, but the SMS has NOT been sent (queued, blocked, or awaiting retry) — check the request status.',
      }),
    };
  } catch (err) {
    if (err && err.code === 'approved_phone_drift') {
      // The sender's own message discloses whether a queued ask was parked
      // as part of the refusal — pass it through verbatim.
      return { error: `${err.message} Ask again for a fresh card.`, preview_changed: true };
    }
    return { error: `Failed to create review request: ${err.message}` };
  }
}


async function searchReviews(input) {
  const { search, rating, location, responded, limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 20, 100);

  let query = db('google_reviews')
    .where('reviewer_name', '!=', '_stats')
    .whereNull('google_reviews.missing_since')
    .leftJoin('customers', 'google_reviews.customer_id', 'customers.id')
    .select('google_reviews.*', 'customers.first_name as cust_first', 'customers.last_name as cust_last')
    .orderBy('review_created_at', 'desc');

  if (search) query = query.where(function () {
    this.whereILike('reviewer_name', `%${search}%`).orWhereILike('review_text', `%${search}%`);
  });
  if (rating) query = query.where('star_rating', rating);
  if (location) query = query.where('location_id', location);
  if (responded === true) query = query.modify(whereHasRealReply);
  if (responded === false) query = query.modify(whereNeedsRealReply);

  const reviews = await query.limit(limit);

  return {
    reviews: reviews.map(r => ({
      id: r.id,
      reviewer: r.reviewer_name,
      rating: r.star_rating,
      text: r.review_text,
      reply: hasRealReply(r.review_reply) ? r.review_reply.substring(0, 100) + '...' : null,
      draft_reply: isDraftReply(r.review_reply) ? r.review_reply.replace(/^\[DRAFT\]\s*/, '').substring(0, 100) + '...' : null,
      has_reply: hasRealReply(r.review_reply),
      location: r.location_id,
      date: r.review_created_at,
      customer: r.cust_first ? `${r.cust_first} ${r.cust_last}` : null,
    })),
    total: reviews.length,
  };
}


async function getReviewTrends(months) {
  const results = [];
  const now = new Date();

  for (let i = months - 1; i >= 0; i--) {
    // ET-calendar month window as a half-open instant range [monthStart, nextMonthStart).
    // The old `new Date(y, m, 0)` upper bound was UTC-anchored AND landed on the last
    // day at 00:00, truncating most of that day; the half-open ET range fixes both.
    const start = parseETDateTime(`${etMonthStart(now, -i)}T00:00`);
    const end = parseETDateTime(`${etMonthStart(now, -i + 1)}T00:00`);
    const label = start.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'America/New_York' });

    const stats = await db('google_reviews')
      .where('reviewer_name', '!=', '_stats')
      .whereNull('missing_since')
      .where('review_created_at', '>=', start.toISOString())
      .where('review_created_at', '<', end.toISOString())
      .select(
        db.raw('COUNT(*) as total'),
        db.raw('ROUND(AVG(star_rating)::numeric, 1) as avg_rating'),
        db.raw("COUNT(*) FILTER (WHERE review_reply IS NOT NULL AND review_reply NOT LIKE '[DRAFT]%') as responded"),
        db.raw("COUNT(*) FILTER (WHERE star_rating >= 4) as positive"),
        db.raw("COUNT(*) FILTER (WHERE star_rating <= 2) as negative"),
      ).first();

    const total = parseInt(stats?.total || 0);
    results.push({
      month: label,
      total,
      avg_rating: parseFloat(stats?.avg_rating || 0),
      responded: parseInt(stats?.responded || 0),
      response_rate: total > 0 ? Math.round(parseInt(stats?.responded || 0) / total * 100) : 0,
      positive: parseInt(stats?.positive || 0),
      negative: parseInt(stats?.negative || 0),
    });
  }

  return {
    trend: results,
    direction: results.length >= 2 && results[results.length - 1].avg_rating > results[results.length - 2].avg_rating ? 'improving' : results.length >= 2 && results[results.length - 1].avg_rating < results[results.length - 2].avg_rating ? 'declining' : 'stable',
  };
}


async function getVelocityPipeline(days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();

  const pipeline = await db('review_requests')
    .where('created_at', '>=', since)
    .select('status', db.raw('COUNT(*) as count'))
    .groupBy('status');

  const counts = {};
  pipeline.forEach(p => { counts[p.status] = parseInt(p.count); });

  const totalSent = Object.values(counts).reduce((s, c) => s + c, 0);
  const reviewed = counts.reviewed || counts.completed || 0;

  return {
    period_days: days,
    pipeline: counts,
    total_sent: totalSent,
    total_reviewed: reviewed,
    conversion_rate: totalSent > 0 ? Math.round(reviewed / totalSent * 100) : 0,
    pending: counts.pending || 0,
    reminded: counts.reminded || 0,
    declined: counts.declined || 0,
  };
}



// Full customer row for the proposal-time recipient pin — the service-contact
// resolver needs the slot columns + consent artifact, not a phone projection.
async function loadReviewRecipient(customerId) {
  if (!customerId) return null;
  return db('customers').where('id', String(customerId)).first();
}

// The FULL outreach gate stack ReviewService.create enforces (GH r17 P1),
// run at proposal AND at the confirm preflight so a card can never promise
// a send create() deterministically rejects: archived customer,
// already-reviewed flag, then checkUnscheduledAskGates (30-day cooldown,
// 3-in-180-days cap, active cadence, already-queued ask). Returns null when
// the ask may proceed, else the operator-facing reason.
async function reviewAskBlockedReason(customer) {
  if (!customer) return 'Customer not found';
  if (customer.deleted_at) return 'This customer is archived — review outreach is not sent to archived customers.';
  if (customer.has_left_google_review) return 'This customer is marked as already having left a Google review.';
  const ReviewService = require('../review-request');
  const gate = await ReviewService.checkUnscheduledAskGates(customer.id);
  if (gate && gate.allowed === false) {
    const messages = {
      in_cadence: 'Customer is in an active review cadence — manage outreach from the cadence instead of a one-off send.',
      at_cap: 'Customer has already received 3 review requests in the last 6 months.',
      cooldown: 'Customer received a review request in the last 30 days.',
      already_queued: 'A review request to this customer is already queued and will send automatically.',
    };
    return messages[gate.outcome] || 'Review request blocked by the outreach gates.';
  }
  return null;
}

module.exports = { REVIEW_TOOLS, executeReviewTool, loadReviewRecipient, reviewAskBlockedReason, loadReviewReplyPin };
