/**
 * The ONE native email send, shared by POST /api/admin/email/send (the Email page's Send) and the Intelligence Bar's
 * compose_email card (services/intelligence-bar/compose-email-tools.js), so the two can never drift.
 *
 * It sends one Gmail message from the connected mailbox (gmail-client.sendMessage: From "Waves Pest Control
 * <GMAIL_USER_EMAIL>", the recipient, a UTF-8 subject, an HTML body with the saved Waves Gmail signature appended
 * inside the idempotency fence, In-Reply-To / References and a thread id when it answers a message). No copy is logged
 * or linked to a customer, and there is no suppression or opt-out check: the page's own composer is the only gate.
 * Only the Gmail message id is logged, never the recipient.
 *
 * Returns { status, json } so the route can answer with it unchanged:
 *   200 { success, status: 'provider_accepted', messageId }   Gmail accepted it
 *   202 { status: 'outcome_unknown' }                          Gmail may have accepted it (no id, or a timeout): check Sent
 *   502 { status: 'failed' }                                   Gmail definitely did not accept it
 */
const logger = require('../logger');

// In-process idempotency fence for native sends (H01): a retry carrying the
// same attempt idempotencyKey while a send is in-flight or after Gmail
// accepted (200) / returned an ambiguous outcome (202) returns the original
// outcome without calling Gmail a second time. Definite pre-send failures
// (502, status: 'failed') clear their entry so the operator can safely retry.
const SEND_IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const SEND_IDEMPOTENCY_MAX_ENTRIES = 500;
const sendIdempotencyCache = new Map();

function pruneIdempotencyCache(now = Date.now()) {
  for (const [key, entry] of sendIdempotencyCache.entries()) {
    if (entry.state === 'settled' && now - entry.createdAt > SEND_IDEMPOTENCY_TTL_MS) {
      sendIdempotencyCache.delete(key);
    }
  }
  if (sendIdempotencyCache.size <= SEND_IDEMPOTENCY_MAX_ENTRIES) return;
  for (const [key, entry] of sendIdempotencyCache.entries()) {
    if (sendIdempotencyCache.size <= SEND_IDEMPOTENCY_MAX_ENTRIES) break;
    // Never evict an active in-flight send — doing so would let a concurrent
    // retry bypass the fence and double-send via Gmail.
    if (entry.state === 'settled') sendIdempotencyCache.delete(key);
  }
}

async function performGmailSend({ to, cc, bcc, subject, body, threadId, inReplyTo, forwardEmailId, files }) {
  try {
    const gmailClient = require('./gmail-client');
    const signed = await appendSavedGmailSignatureHtml(body, gmailClient, logger, 'send');
    if (!signed.ok) {
      return { status: 502, json: { status: 'failed', error: signed.error } };
    }
    const forward = await require('./forward-original').loadForward(forwardEmailId, gmailClient, { added: files });
    const attachments = await require('./email-files').loadFiles(files);
    const result = await gmailClient.sendMessage(to, subject || '(no subject)', signed.html, threadId, inReplyTo,
      ...([cc, bcc, forward, attachments].some(Boolean) ? [{ cc, bcc, forward, attachments }] : []));
    // Log only the provider message id — no recipient address, even masked.
    if (!result?.id) return { status: 202, json: { status: 'outcome_unknown', error: 'Check the Sent folder before retrying.' } };
    logger.info(`[email] Sent email: ${result.id}`);
    return { status: 200, json: { success: true, status: 'provider_accepted', messageId: result.id } };
  } catch (err) {
    const unknown = err.providerOutcome?.outcomeUnknown === true;
    logger.error(`[email] Send outcome: ${unknown ? 'unknown' : 'failed'}`);
    return {
      status: unknown ? 202 : 502,
      json: { status: unknown ? 'outcome_unknown' : 'failed', error: unknown ? 'Check the Sent folder before retrying.' : err.operatorMessage || 'The email was not accepted. Try again.' },
    };
  }
}

async function sendEmailMessage({ idempotencyKey, ...message } = {}) {
  const key = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : null;
  if (!key) return performGmailSend(message);

  const now = Date.now();
  pruneIdempotencyCache(now);

  const existing = sendIdempotencyCache.get(key);
  if (existing) {
    if (existing.state === 'in_flight') return existing.promise;
    if (now - existing.createdAt <= SEND_IDEMPOTENCY_TTL_MS) return existing.result;
    sendIdempotencyCache.delete(key);
  }

  const promise = performGmailSend(message).then((outcome) => {
    if (outcome.json?.status === 'failed') {
      // Definite refusal: Gmail never accepted it, so release the key for retry.
      sendIdempotencyCache.delete(key);
    } else {
      sendIdempotencyCache.set(key, { state: 'settled', result: outcome, createdAt: Date.now() });
    }
    return outcome;
  });
  sendIdempotencyCache.set(key, { state: 'in_flight', promise, createdAt: now });
  return promise;
}

function __resetIdempotencyCache() {
  sendIdempotencyCache.clear();
}

// The Email page's composer sends plain text as HTML (client/src/pages/admin/email/useEmailEditor.js encodeEmailBody):
// the four HTML-significant characters escaped, then newlines as <br>, so what an operator reads is what arrives.
// The bar's compose_email sends its carded plain text through the same encoding.
function encodeEmailBody(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\n/g, '<br>');
}

const SIGNATURE_MISSING_ERROR = 'Saved Waves Gmail signature could not be loaded — nothing was sent. Try again in a moment.';

function hasVisibleSignatureContent(html) {
  if (/<img\b[^>]*\bsrc=/i.test(html)) return true;
  const visibleText = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').trim();
  return visibleText.length > 0;
}

function safeWarn(log, message) {
  if (log && typeof log.warn === 'function') log.warn(message);
}

async function appendSavedGmailSignatureHtml(encodedBody, gmailClient, log = logger, contextId = 'send') {
  const html = String(encodedBody ?? '');
  try {
    const rawSig = typeof gmailClient?.getSendAsSignature === 'function'
      ? await gmailClient.getSendAsSignature()
      : '';
    const signature = String(rawSig ?? '').trim();
    if (!hasVisibleSignatureContent(signature)) {
      safeWarn(log, `[email] saved signature unavailable (${contextId}) — refusing unsigned send`);
      return { ok: false, error: SIGNATURE_MISSING_ERROR };
    }
    // No gmail_signature label: it marks the block as one Gmail may fold behind its three dots (owner 2026-12-23).
    const sigDiv = `<div dir="ltr">${signature}</div>`;
    return { ok: true, html: html.trimEnd().endsWith(sigDiv) ? html : `${html}<div><br></div>${sigDiv}` };
  } catch (err) {
    safeWarn(log, `[email] saved signature lookup failed (${contextId}): ${err?.code || 'error'}`);
    return { ok: false, error: SIGNATURE_MISSING_ERROR };
  }
}

async function requireSavedGmailSignatureHtml(encodedBody, gmailClient, log = logger, contextId = 'send') {
  const signed = await appendSavedGmailSignatureHtml(encodedBody, gmailClient, log, contextId);
  if (!signed.ok) throw new Error(signed.error);
  return signed.html;
}

module.exports = {
  sendEmailMessage,
  encodeEmailBody,
  appendSavedGmailSignatureHtml,
  requireSavedGmailSignatureHtml,
  hasVisibleSignatureContent,
  SIGNATURE_MISSING_ERROR,
  __resetIdempotencyCache,
};
