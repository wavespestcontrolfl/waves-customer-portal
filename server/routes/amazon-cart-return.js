/**
 * POST /api/public/amazon-cart/:token — where Amazon Business sends a filled cart back to (owner 2026-12-27, Punchout).
 *
 * It is a form post from amazon.com in the staff member's own browser, so no staff sign-in comes with it. The token (32
 * random bytes, stored as a hash, two hours, one use) is the key, and the cart must carry the session's own number too.
 * All it can do is store a waiting cart: it buys nothing, and its page says nothing about the cart.
 *
 * Mounted whole, above cors(), the global limiter and the body parsers (server/index.js): headers, then the generic 404
 * while GATE_AMAZON_PUNCHOUT is off or for any path that is not one token, then its own limiter and its own small parser.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const logger = require('../services/logger');
const { amazonPunchoutLive } = require('../config/feature-gates');
const { notFoundBody } = require('../middleware/errors');
const { noStore } = require('../middleware/no-store');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const { receiveCart } = require('../services/procurement/amazon-orders');
const { renderConfirmPage } = require('./public-newsletter');

const TOKEN_PATH = /^\/[0-9a-f]{64}\/?$/;
const FIELDS = ['cxml-urlencoded', 'cxml-base64'];

const page = (res, status, heading, text) => res.status(status).type('html')
  .send(renderConfirmPage(heading, `<p>${text}</p><a class="btn" href="/admin/schedule?cart=1">Open the cart</a>`));
// One answer for a cart it cannot read and for a token that is unknown, used or too old: it never says which tokens work.
const notSaved = (res) => page(res, 404, 'Cart not saved', 'This cart could not be used, or this page was already used or is too old. Nothing was ordered. Start again from the portal.');

const router = express.Router();
router.use(noStore);
router.use((req, res, next) => (amazonPunchoutLive() && req.method === 'POST' && TOKEN_PATH.test(req.path) ? next() : res.status(404).json(notFoundBody(req))));
router.use(rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, keyGenerator: unauthenticatedAuthLimitKey, message: { error: 'Too many requests. Try again in a minute.' } }));
router.use(express.urlencoded({ extended: false, limit: '256kb', parameterLimit: 10, inflate: false }));

// Amazon may name the field in either case.
function cartXml(body) {
  const [name, value] = Object.entries(body || {}).find(([key]) => FIELDS.includes(key.toLowerCase())) || [];
  if (typeof value !== 'string') return null;
  return name.toLowerCase() === 'cxml-base64' ? Buffer.from(value, 'base64').toString('utf8') : value;
}

router.post('/:token', async (req, res) => {
  const xml = cartXml(req.body);
  if (!xml) return notSaved(res);
  try {
    const result = await receiveCart({ token: req.params.token, xml });
    if (!result) return notSaved(res);
    if (result.empty) return page(res, 200, 'Nothing in the cart', 'Amazon sent an empty cart. Nothing was ordered.');
    return page(res, 200, 'Cart saved', 'Nothing is ordered yet. Check the cart in the portal and tap Buy there.');
  } catch (err) {
    logger.warn(`[amazon-cart] return refused: ${err.badMessage ? err.message : err.code || err.name}`);
    return err.badMessage ? notSaved(res) : page(res, 503, 'Cart not saved', 'Something went wrong. Nothing was ordered. Start again from the portal.');
  }
});

// A body the parser refused (too large, wrong encoding): the same page, never the shared error handler.
router.use((err, _req, res, _next) => notSaved(res));

module.exports = router;
