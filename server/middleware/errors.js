const crypto = require('crypto');
const logger = require('../services/logger');
const { redactRequestUrlFor, isAdminReadRequest } = require('../utils/redact-request-url');

// req.body is logged on every unhandled error, and a key-based denylist kept
// leaking PII through keys it didn't anticipate — admin SMS payloads
// ({ to, body, fromNumber, message }) reach this handler via next(err) and
// would log the recipient phone and the full SMS body raw (AGENTS.md non-card
// PII rule). So instead of guessing which keys are sensitive, keep only the
// body's SHAPE: every string/number value is replaced by a type:length marker
// (e.g. '[string:34]') — no free text or number can leak through ANY key,
// while the log still shows what was posted and roughly how big. Booleans and
// null/undefined carry no PII and pass through as debugging signal.
// Depth-capped and cycle-safe (a crafted body must not be able to crash the
// error handler). (The content pii-redactor in services/content is a
// free-TEXT scrubber for publishing surfaces — this is the structured,
// shape-only counterpart for log payloads.)
//
// KEYS are content too: a payload like { "jane@example.com": true } would put
// an email in the logs even with every value masked. So a key only passes
// through verbatim when it is a known structural field name (ids, enum
// discriminators, dates/times, pagination, the booking-flow containers —
// nothing a route treats as free text). Every other key is replaced by a
// '[key:string:<len>:<hash8>]' marker: the length keeps the shape readable
// and the short one-way sha256 prefix keeps repeated shapes correlatable
// across log lines (and distinct keys from colliding) without exposing the
// key text itself.
const SAFE_LOG_KEYS = new Set([
  // ids / references
  'id', 'ids', 'uuid',
  'estimate_id', 'estimateid', 'customer_id', 'customerid',
  'invoice_id', 'invoiceid', 'service_id', 'serviceid',
  'slot_id', 'slotid', 'session_id', 'sessionid',
  'booking_id', 'bookingid', 'visit_id', 'visitid',
  'pricing_estimate_id',
  // enum discriminators
  'type', 'service_type', 'servicetype', 'status', 'state',
  'action', 'mode', 'source', 'kind', 'code', 'version',
  // dates / times / scheduling
  'date', 'dates', 'time', 'start', 'end',
  'start_date', 'startdate', 'end_date', 'enddate',
  'scheduled_for', 'scheduledfor', 'duration_minutes', 'durationminutes',
  'capture_client_ts',
  // pagination / quantities
  'page', 'limit', 'offset', 'count', 'qty', 'quantity', 'amount', 'total',
  // structural containers the booking/confirm flow posts
  'new_customer', 'newcustomer', 'items',
  'selected_frequency', 'selectedfrequency',
  'payment_preference', 'paymentpreference',
]);

function redactKey(key) {
  const name = String(key);
  if (SAFE_LOG_KEYS.has(name.toLowerCase())) return name;
  const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
  return `[key:string:${name.length}:${hash}]`;
}

function redactSensitiveBody(value, depth = 0, seen = new WeakSet()) {
  if (value == null) return value;
  const type = typeof value;
  if (type === 'boolean') return value;
  if (type === 'string' || type === 'number' || type === 'bigint') {
    return `[${type}:${String(value).length}]`;
  }
  if (type !== 'object') return `[${type}]`;
  if (depth > 8) return '[Truncated]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redactSensitiveBody(v, depth + 1, seen));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[redactKey(key)] = redactSensitiveBody(val, depth + 1, seen);
  }
  return out;
}

// An Intelligence Bar admin read (marked loopback request) carries
// model-supplied values in its path and query, and a database error can echo
// one of them ("invalid input syntax for type uuid: \"9415550100\""). For a
// marked request the log keeps the error's class, code and status only, and
// the stack's frames without its message line.
function loggedErrorText(err, req) {
  if (!isAdminReadRequest(req)) return { message: err.message, stack: err.stack };
  const parts = [err.name || 'Error', err.code ? `code ${err.code}` : '', err.statusCode ? `status ${err.statusCode}` : ''].filter(Boolean);
  const frames = String(err.stack || '').split('\n').filter(line => /^\s+at /.test(line)).join('\n');
  return { message: `[admin read] ${parts.join(', ')}`, stack: frames };
}

// A client that hangs up in the middle of an upload. multer 2 reports it to the route as
// Error('Request aborted') or Error('Request closed'); multer 1 never called back. A route that
// passes the error on would log a server error and raise a Sentry issue for a dropped phone
// connection. Nobody is waiting for a reply and nothing failed here: one info line, and the
// error goes no further. Mounted BEFORE the Sentry handler. Every other error passes through.
// The test reads multer's own message, so a route that rewrites errors before it passes them on
// must hand a hang-up over unchanged (isUploadHangUp; admin-bid-kit.js receiveFile does).
const UPLOAD_HANG_UP_MESSAGES = new Set(['Request aborted', 'Request closed']);
function isUploadHangUp(err, req) {
  return !!err && !err.code && UPLOAD_HANG_UP_MESSAGES.has(err.message)
    && (req.destroyed === true || req.aborted === true);
}
function uploadHangUp(err, req, res, next) {
  if (!isUploadHangUp(err, req)) return next(err);
  logger.info(`${req.method} ${redactRequestUrlFor(req, req.originalUrl || req.path || '')}: client hung up during an upload`);
  if (!res.headersSent && !res.destroyed) res.status(400).end();
  return undefined;
}

// A database error's message starts with the SQL that failed: only the sentence the trigger raised may leave the server.
const SAME_DAY_MOVE_WORDS = /This visit cannot move to another day yet: [^"]*\.$/;

function errorHandler(err, req, res, next) {
  // Public bearer tokens ride the PATH (/api/pay/<token>, …) — redact before
  // logging or the error log becomes a reusable-credential store.
  const { message, stack } = loggedErrorText(err, req);
  logger.error(`${req.method} ${redactRequestUrlFor(req, req.originalUrl || req.path || '')}: ${message}`, {
    stack,
    body: redactSensitiveBody(req.body),
  });

  // Known operational errors
  if (err.isOperational) {
    return res.status(err.statusCode || 400).json({
      error: err.message,
      code: err.code,
    });
  }

  // A visit the database will not move while the same-day fee is on it (migrations 20261224240000 to 20261225030000): the words are ours.
  if (err.code === 'WVFEE') return res.status(409).json({ error: SAME_DAY_MOVE_WORDS.exec(err.message)?.[0], code: 'SAME_DAY_FEE_MOVE_REFUSED' });

  // Joi validation errors
  if (err.isJoi) {
    return res.status(400).json({
      error: 'Validation failed',
      details: err.details.map(d => d.message),
    });
  }

  // Default server error
  res.status(500).json({
    error: process.env.NODE_ENV === 'production'
      ? 'Internal server error'
      : err.message,
  });
}

// The one formatter for the unknown-route body. Dark-gated surfaces that
// must be indistinguishable from an unknown route (routes/ops-digest-ingest
// and its pre-router gate in server/index.js) call THIS, never a retyped
// string, so a change here changes them too. Built from originalUrl so the
// text reads the same at app level (req.path is the full path) and inside
// a mounted router (req.path is the remainder).
function notFoundBody(req) {
  const full = String(req.originalUrl || req.path || '').split('?')[0];
  return { error: `Route not found: ${req.method} ${full}` };
}

// Sentry Express error-handler filter: client input errors (Joi 400s,
// operational 4xxs, explicit 4xx status errors) are handled by errorHandler
// and should not page Sentry as server crashes.
function shouldCaptureSentryError(err) {
  if (!err) return false;
  if (err.isJoi) return false;
  if (err.isOperational) {
    const status = Number(err.statusCode || err.status || 400);
    return status >= 500;
  }
  const status = Number(err.status ?? err.statusCode);
  if (Number.isFinite(status) && status >= 400 && status < 500) return false;
  return true;
}

function notFound(req, res) {
  res.status(404).json(notFoundBody(req));
}

module.exports = {
  errorHandler,
  uploadHangUp,
  isUploadHangUp,
  shouldCaptureSentryError,
  notFound,
  notFoundBody,
  redactSensitiveBody,
};
