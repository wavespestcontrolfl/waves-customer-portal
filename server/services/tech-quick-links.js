/**
 * Quick Links for technicians (owner 2026-12-21, "ok go, build"): what a technician login may mint, and for whom.
 *
 * - Only for a customer on their own current/recent route (technician-visit-scope.js), named by id. The link builders
 *   widen a customer to the whole account, so the account is cut back to that same route here. A technician who may
 *   use office messages (tech-messages.js) makes links for every customer.
 * - use 'code' (show the link as a QR code) is live. Anything else is a link for a text and needs
 *   GATE_TECH_QUICK_LINK_TEXTS.
 * - Pages that show prices stay with the office: balance due is the only money a technician sees (owner 2026-11-04).
 *   The card request page shows the visit or plan price, so it is one of them.
 * - Showing a code never sends anything and never marks a review request as sent.
 *
 * Admin requests pass through every function here unchanged.
 */
const db = require('../models/db');
const { isTechnicianRequest, technicianCustomerIdsSubquery } = require('./technician-visit-scope');
const { ownRouteOnly, mayMessageCustomer } = require('./tech-messages');

const OFFICE_ONLY_LINK_KINDS = ['estimate', 'receipt', 'statement', 'contract', 'card_request'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const textsLive = () => require('../config/feature-gates').techQuickLinkTextsLive();
const refusal = (status, error) => ({ status, error, code: 'TECHNICIAN_SCOPE' });

// null = go on; { status, error, code } = refuse, before anything is read or minted.
async function technicianLinkRefusal(req, kind) {
  if (!isTechnicianRequest(req)) return null;
  const { customerId, use, channel } = req.body || {};
  if (OFFICE_ONLY_LINK_KINDS.includes(kind)) return refusal(403, 'The office sends this link, because its page shows prices.');
  if (use !== 'code' && !textsLive()) {
    return refusal(403, 'Texting customer links is not turned on for technicians yet. Show the code instead.');
  }
  // channel 'email' and 'both' send an email: the office's button, never a link.
  if (channel && channel !== 'sms') return refusal(403, 'The office sends review emails.');
  if (!UUID_RE.test(String(customerId || ''))) return refusal(403, 'Pick the customer first.');
  if (!(await mayMessageCustomer(req, customerId))) return { status: 404, error: 'Customer not found' };
  return null;
}

// A code shows the link and nothing else, so nothing else is answered (either role). A technician's link is recorded.
function answerQuickLink(req, res, kind) {
  const { customerId, use } = req.body || {};
  const technician = isTechnicianRequest(req);
  if (use !== 'code' && !technician) return;
  const json = res.json.bind(res);
  res.json = (body) => {
    if (!body?.url) return json(body);
    if (technician) {
      require('./audit-log').recordAuditEvent({
        actor_type: 'technician', actor_id: req.technicianId, action: 'tech_quick_link.made',
        resource_type: 'customer', resource_id: customerId, metadata: { kind, use: use === 'code' ? 'code' : 'text' },
      }).catch(() => {});
    }
    return json(use === 'code' ? { kind, url: body.url } : body);
  };
}

// Route step for the link endpoints. kindOf reads the link kind from the body.
function technicianLinkStep(kindOf) {
  return async (req, res, next) => {
    try {
      const kind = kindOf(req.body || {});
      const refused = await technicianLinkRefusal(req, kind);
      if (!refused) {
        answerQuickLink(req, res, kind);
        return next();
      }
      const { status, ...body } = refused;
      return res.status(status).json(body);
    } catch (err) {
      return next(err);
    }
  };
}

// Portal pages that are the same for everyone: the login page (portal login, cancel plan, how-to guides) and booking.
const PUBLIC_PORTAL_PAGES = ['login', 'book'];

// Any other link to our portal or a short link of ours is one customer's own page.
async function carriesCustomerLink(body) {
  const links = require('./composer-customer-links');
  let rest = body;
  for (const span of links.ownedPortalLinkSpans(body).reverse()) {
    if (PUBLIC_PORTAL_PAGES.includes(span.family)) rest = `${rest.slice(0, span.start)} ${rest.slice(span.end)}`;
  }
  return (await links.composerOnlyLinkPresence(rest, { includeVerifyOnly: true })).present;
}

// With the texting switch off, a technician's text may not carry a customer's personal link, however it got into the
// message. An Agent Review draft sent word for word keeps working as before. Returns the reason to refuse, or null.
async function technicianTextLinkRefusal(req, { body, reviewRequestId, agentDecisionId, agentDraft }) {
  if (!isTechnicianRequest(req) || textsLive()) return null;
  if (agentDecisionId && String(agentDraft || '').trim() === body) return null;
  if (!reviewRequestId && !(await carriesCustomerLink(body))) return null;
  return 'Texting customer links is not turned on for technicians yet. Take the link out, or show its code instead.';
}

// The account's customer ids a technician may build a link from: only the ones on their own route.
async function ownRouteCustomerIds(req, customerIds) {
  if (!ownRouteOnly(req) || !customerIds.length) return customerIds;
  const rows = await db('customers').whereIn('id', customerIds).whereIn('id', technicianCustomerIdsSubquery(req, db)).select('id');
  return rows.map((row) => row.id);
}

// Label and safety-sheet rows for the Quick Links "Product labels" group: what a technician can pick on a visit, web
// links only (three catalog rows hold a file path instead).
async function productLabelLinks() {
  const products = await db('products_catalog').where({ active: true, tech_selectable: true })
    .orderBy('name').select('id', 'name', 'active_ingredient', 'label_url', 'sds_url');
  return products.flatMap((p) => [['label', p.label_url], ['safety sheet', p.sds_url]]
    .filter(([, url]) => /^https?:\/\//i.test(String(url || '').trim()))
    .map(([what, url]) => ({
      key: `${what === 'label' ? 'label' : 'sds'}-${p.id}`,
      category: 'labels',
      name: `${p.name} ${what}`,
      url: String(url).trim(),
      clause: `Here is the ${p.name} ${what}`,
      keywords: ['product', what, what === 'label' ? null : 'sds msds', p.active_ingredient].filter(Boolean).join(' '),
    })));
}

module.exports = { OFFICE_ONLY_LINK_KINDS, technicianLinkRefusal, technicianLinkStep, technicianTextLinkRefusal, ownRouteCustomerIds, productLabelLinks };
