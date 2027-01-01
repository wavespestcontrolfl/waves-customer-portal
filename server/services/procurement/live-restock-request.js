/**
 * procurement/live-restock-request.js — THE any-source live-request check
 * every restock creator runs after taking the product row lock.
 *
 * A live request is one in 'open' or 'ordered' for the product, whatever
 * raised it (staff readiness route, forecast route, Intelligence Bar tool,
 * auto-reorder sweep). The product row lock serializes the writers; this
 * read, run UNDER that lock, is what stops the writer that resumes after a
 * concurrent commit from raising a second live request — a manual request
 * and its automatic twin (Codex r8 P1, r9 P1). Oldest first, so the row a
 * caller hands back is the one the Restock queue already shows.
 */
const LIVE_RESTOCK_STATUSES = ['open', 'ordered'];

// A line a technician put in their own cart and has not sent (tech-cart.js) is not a request to anyone else yet: it never
// blocks another person's request, automatic ordering or a receipt.
const SOURCE_TECH_CART = 'tech_cart';
const sentSql = (t = '') => `(${t}source IS DISTINCT FROM 'tech_cart' OR ${t}metadata->'cart'->>'state' IS NOT NULL)`;
// `t`: the requests' alias with its dot ('prr.'), when the query joins other tables.
const exceptDrafts = (query, t) => query.whereRaw(sentSql(t));

// A store canceled part of an order bought by hand: that part is its own line, which names the one still on its way (siteone-canceled.js).
// Ordering the part again is not a second order of the rest. Every other live request still counts.
const exceptSplitRest = (query, lineIds) => query.whereRaw(`NOT EXISTS (SELECT 1 FROM product_restock_requests split
  WHERE split.id = ANY(?::uuid[]) AND split.metadata->>'splitFrom' = product_restock_requests.id::text)`, [lineIds]);

async function findLiveRestockRequest(conn, productId, { preferActorId = null } = {}) {
  let query = conn('product_restock_requests')
    .where({ product_id: productId })
    .whereIn('status', LIVE_RESTOCK_STATUSES);
  if (!preferActorId) query = exceptDrafts(query);
  else {
    query = query.whereRaw(`(${sentSql()} OR created_by = ?)`, [preferActorId])
      .orderByRaw('CASE WHEN created_by = ? THEN 0 ELSE 1 END', [preferActorId]);
  }
  return query.orderBy('created_at', 'asc').first();
}

module.exports = { findLiveRestockRequest, exceptDrafts, exceptSplitRest, SOURCE_TECH_CART, LIVE_RESTOCK_STATUSES };
