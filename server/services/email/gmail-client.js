const { Readable } = require('node:stream');
const { google } = require('googleapis');
const MailComposer = require('nodemailer/lib/mail-composer');
const db = require('../../models/db');
const logger = require('../logger');

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.labels',
  'https://www.googleapis.com/auth/postmaster.traffic.readonly',
];

function getOAuth2Client() {
  return new google.auth.OAuth2(
    process.env.GMAIL_CLIENT_ID,
    process.env.GMAIL_CLIENT_SECRET,
    process.env.GMAIL_REDIRECT_URI
  );
}

async function getAuthClient() {
  const oauth2 = getOAuth2Client();
  const state = await db('email_sync_state').first();
  if (!state?.refresh_token) return null;

  oauth2.setCredentials({
    refresh_token: state.refresh_token,
    access_token: state.access_token || undefined,
    expiry_date: state.token_expires_at ? new Date(state.token_expires_at).getTime() : undefined,
  });

  // Refresh if expired
  oauth2.on('tokens', async (tokens) => {
    try {
      const updates = {};
      if (tokens.access_token) updates.access_token = tokens.access_token;
      if (tokens.expiry_date) updates.token_expires_at = new Date(tokens.expiry_date);
      if (tokens.refresh_token) updates.refresh_token = tokens.refresh_token;
      if (Object.keys(updates).length > 0) {
        await db('email_sync_state').where('id', state.id).update(updates);
      }
    } catch (e) {
      logger.warn(`[gmail] Token update failed: ${e.message}`);
    }
  });

  return oauth2;
}

function getAuthUrl(state) {
  const oauth2 = getOAuth2Client();
  return oauth2.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent',
    state,
    login_hint: process.env.GMAIL_USER_EMAIL || 'contact@wavespestcontrol.com',
  });
}

async function handleCallback(code) {
  const oauth2 = getOAuth2Client();
  const { tokens } = await oauth2.getToken(code);

  await db('email_sync_state').where('id', 1).update({
    refresh_token: tokens.refresh_token,
    access_token: tokens.access_token,
    token_expires_at: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
  });

  logger.info('[gmail] OAuth tokens stored successfully');
  return tokens;
}

async function getGmail() {
  const auth = await getAuthClient();
  if (!auth) throw new Error('Gmail not connected. Please authorize via OAuth.');
  return google.gmail({ version: 'v1', auth });
}

async function listMessages(query = '', maxResults = 50) {
  const gmail = await getGmail();
  const messages = [];
  let pageToken;

  do {
    const remaining = maxResults ? Math.max(maxResults - messages.length, 0) : 500;
    if (remaining === 0) break;
    const res = await gmail.users.messages.list({
      userId: 'me',
      q: query,
      maxResults: Math.min(remaining, 500),
      pageToken,
    });
    messages.push(...(res.data.messages || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken && (!maxResults || messages.length < maxResults));

  return messages;
}

async function getMessage(messageId) {
  const gmail = await getGmail();
  const res = await gmail.users.messages.get({
    userId: 'me',
    id: messageId,
    format: 'full',
  });
  return parseMessage(res.data);
}

const { parseReplyToHeaders, isValidSingleMailbox } = require('./reply-to-parser');
const { reactionContent, reactionColumns } = require('./email-reaction');

function parseMessage(msg) {
  const headers = msg.payload?.headers || [];
  const getHeader = (name) => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || '';

  const fromRaw = getHeader('From');
  const fromMatch = fromRaw ? fromRaw.match(/^"?([^"<]*)"?\s*<?([^>]*)>?$/) : null;
  const fromName = fromMatch && fromMatch[1] ? fromMatch[1].trim() : '';
  const fromAddress = fromMatch && fromMatch[2] ? fromMatch[2].trim() : (fromRaw || '').trim();

  const listUnsubscribe = getHeader('List-Unsubscribe');
  const listUnsubscribePost = getHeader('List-Unsubscribe-Post');
  // Reply-To carries the actionable recipient for relayed mail (contact
  // forms, ticketing) whose From is a provider no-reply mailbox. It is
  // attacker-typed — accept ONLY a header holding exactly one plain mailbox
  // (the same shape createDraft enforces for recipients); a multi-recipient
  // list stays null ENTIRELY (extracting just the first address would
  // silently drop the ticketing/audit recipient), as does any other junk —
  // replies then fall back to From.
  const { replyTo, replyToInvalid } = parseReplyToHeaders(headers);
  // Authentication-Results is only trustworthy when GMAIL wrote it — a
  // sender can inject their own copy claiming dkim=pass. Take the first
  // instance whose authserv-id is Google's receiving MX.
  const trustedAuthResults = headers
    .filter((h) => h.name.toLowerCase() === 'authentication-results')
    .map((h) => h.value || '')
    .find((v) => /^\s*mx\.google\.com[;\s]/i.test(v)) || null;

  const body = extractBody(msg.payload);
  const attachments = extractAttachments(msg.payload, msg.id);

  return {
    gmail_id: msg.id,
    gmail_thread_id: msg.threadId,
    from_address: fromAddress,
    from_name: fromName,
    to_address: getHeader('To'),
    // Cc / Bcc: '' when the header is absent, never null — NULL in the
    // column then means "synced before capture existed" (customer linkage
    // refuses a SENT row whose recipients were never captured).
    cc_address: getHeader('Cc'),
    bcc_address: getHeader('Bcc'),
    subject: getHeader('Subject'),
    body_text: body.text,
    body_html: body.html,
    snippet: msg.snippet || '',
    has_attachments: attachments.length > 0,
    label_ids: msg.labelIds || [],
    received_at: new Date(parseInt(msg.internalDate)),
    is_read: !(msg.labelIds || []).includes('UNREAD'),
    is_starred: (msg.labelIds || []).includes('STARRED'),
    list_unsubscribe: listUnsubscribe || null,
    // RFC Message-ID — required (with In-Reply-To/References) for a reply
    // draft to join the source thread.
    message_id: getHeader('Message-ID') || null,
    in_reply_to: getHeader('In-Reply-To'),
    has_references: Boolean(getHeader('References')),
    reaction: reactionColumns(msg.payload, getHeader('In-Reply-To')),
    reply_to: replyTo,
    reply_to_invalid: replyToInvalid,
    // RFC 8058 one-click consent — POST is only allowed when the sender
    // explicitly declared it.
    list_unsubscribe_post: listUnsubscribePost || null,
    // Gmail's own SPF/DKIM/DMARC verdict (trusted authserv-id only) — the
    // spam-rescue sweep and known-sender override require aligned
    // authentication before trusting a From address.
    authentication_results: trustedAuthResults,
    attachments,
    historyId: msg.historyId,
  };
}

function extractBody(payload) {
  let text = '';
  let html = '';

  if (!payload) return { text, html };

  // Direct body on the payload
  if (payload.body?.data) {
    const decoded = Buffer.from(payload.body.data, 'base64url').toString('utf-8');
    if (payload.mimeType === 'text/html') html = decoded;
    else text = decoded;
  }

  // Recurse into parts
  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data && !text) {
        text = Buffer.from(part.body.data, 'base64url').toString('utf-8');
      } else if (part.mimeType === 'text/html' && part.body?.data && !html) {
        html = Buffer.from(part.body.data, 'base64url').toString('utf-8');
      } else if (part.mimeType?.startsWith('multipart/') && part.parts) {
        const nested = extractBody(part);
        if (!text && nested.text) text = nested.text;
        if (!html && nested.html) html = nested.html;
      }
    }
  }

  return { text, html };
}

function extractAttachments(payload, messageId) {
  const attachments = [];
  if (!payload?.parts) return attachments;

  for (const part of payload.parts) {
    if (part.filename && part.body?.attachmentId) {
      attachments.push({
        gmail_attachment_id: part.body.attachmentId,
        filename: part.filename,
        mime_type: part.mimeType,
        size_bytes: part.body.size || 0,
      });
    }
    // Recurse into nested multipart
    if (part.parts) {
      attachments.push(...extractAttachments(part, messageId));
    }
  }
  return attachments;
}

async function getAttachment(messageId, attachmentId) {
  const gmail = await getGmail();
  const res = await gmail.users.messages.attachments.get({
    userId: 'me',
    messageId,
    id: attachmentId,
  });
  return Buffer.from(res.data.data, 'base64url');
}

function sanitizeHeaderValue(val) {
  if (val == null) return '';
  // Strip CR/LF to prevent header injection (RFC 5322)
  return String(val).replace(/[\r\n]+/g, ' ').trim();
}

function encodeHeaderUtf8(val) {
  // RFC 2047 encoded-word for non-ASCII subject lines
  const safe = sanitizeHeaderValue(val);
  if (/^[\x20-\x7E]*$/.test(safe)) return safe;
  return `=?UTF-8?B?${Buffer.from(safe, 'utf-8').toString('base64')}?=`;
}

// the ONE address this client sends as — every outbound header and every "is this message ours" check read it here
function ownAddress() {
  return sanitizeHeaderValue(process.env.GMAIL_USER_EMAIL || 'contact@wavespestcontrol.com');
}

// Every file a message carries, with a loader for its bytes: each part that is not its text,
// is marked as an attachment, or is text too long for Gmail to give with the message (the synced
// row has none of it, so it goes along as a file). Inline pictures have a cid; a file sent without a name has no
// filename. Read live: the synced rows skip unnamed files and do not record which are inline.
async function listMessageFiles(messageId) {
  const gmail = await getGmail();
  const { data } = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
  // An attached email is one file: what is inside it stays inside it.
  const leaves = (part) => (/^multipart\//i.test(part.mimeType) ? (part.parts || []).flatMap(leaves) : [part]);
  const header = (part, name) => (part.headers || []).find((h) => h.name.toLowerCase() === name)?.value || '';
  const isFile = (part) => part.filename || !/^text\/(plain|html)$/i.test(part.mimeType) || part.body?.attachmentId
    || /^\s*attachment/i.test(header(part, 'content-disposition'));
  return leaves(data.payload).filter(isFile).map((part) => {
    const cid = header(part, 'content-id').replace(/^\s*<|>\s*$/g, '');
    return {
      filename: part.filename || undefined, contentType: part.mimeType, size: part.body?.size || 0,
      ...(cid && { cid, contentDisposition: /^\s*inline/i.test(header(part, 'content-disposition')) ? 'inline' : 'attachment' }),
      load: async () => (part.body?.attachmentId ? getAttachment(messageId, part.body.attachmentId) : Buffer.from(part.body?.data || '', 'base64url')),
    };
  });
}

// The From header of every message this client sends (the Intelligence Bar's compose_email card shows it).
function fromHeader() {
  return `Waves Pest Control <${ownAddress()}>`;
}

// options.timeoutMs (optional) aborts the request: the error is classified
// like any other post-request failure (outcomeUnknown), never retried blindly.
const sendRequestOptions = (options) => ({ retry: false, timeout: (options && options.timeoutMs) || undefined });
// options.beforeSend (optional) runs just before the message request; it
// throws to stop a send that is no longer wanted. The access token is
// refreshed first (the SDK would otherwise refresh it inside messages.send,
// after the hook), so nothing slow is left between the hook and the request.
async function runBeforeSend(gmail, options) {
  if (!options || !options.beforeSend) return;
  const auth = gmail.context && gmail.context._options && gmail.context._options.auth;
  if (auth && auth.getAccessToken) await auth.getAccessToken();
  await options.beforeSend();
}

// The base64url MIME message: our From, the recipients, an encoded subject,
// HTML body, and In-Reply-To / References when it answers a message. Gmail
// delivers to the Bcc header and removes it from every copy it sends out.
// options.reaction sends one emoji as a Gmail reaction in place of the body.
function buildRawMessage(to, subject, body, inReplyTo, { cc, bcc, reaction } = {}) {
  const safeTo = sanitizeHeaderValue(to);
  if (!safeTo) throw new Error('Recipient (to) is required');
  const safeInReplyTo = sanitizeHeaderValue(inReplyTo);
  const content = reaction ? reactionContent(reaction) : { contentType: 'text/html; charset=utf-8', body };
  const copies = [['Cc', sanitizeHeaderValue(cc)], ['Bcc', sanitizeHeaderValue(bcc)]].filter(([, line]) => line);
  const headers = [
    `From: ${fromHeader()}`,
    `To: ${safeTo}`,
    ...copies.map(([name, line]) => `${name}: ${line}`),
    `Subject: ${encodeHeaderUtf8(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: ${content.contentType}`,
    ...(safeInReplyTo ? [`In-Reply-To: ${safeInReplyTo}`, `References: ${safeInReplyTo}`] : []),
  ];
  return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + content.body).toString('base64url');
}

// Marks a messages.send failure that may hide an accepted email
// (providerOutcome.outcomeUnknown). OAuth refresh can fail inside
// messages.send before any message POST: its token endpoint must never be
// mistaken for an uncertain delivery, nor a pre-send transport failure or a
// definite 4xx (408 excepted).
function markUncertainSendFailure(err) {
  const failedUrl = String(err.config?.url || err.response?.config?.url || '');
  const messagePost = /\/gmail\/v1\/users\/[^/]+\/messages\/send(?:\?|$)/.test(failedUrl);
  const status = Number(err.response?.status || err.status || err.code);
  const definite = require('../../utils/provider-transport').isPreSendFailure(err) || (status >= 400 && status < 500 && status !== 408);
  if (messagePost && !definite) err.providerOutcome = { outcomeUnknown: true };
  return err;
}

// A message with files is uploaded as it is: the JSON request below is only for small ones.
async function uploadRequest(to, subject, body, answers, { cc, bcc, forward, attachments = [] }) {
  const mail = new MailComposer({ from: fromHeader(), to: sanitizeHeaderValue(to), cc, bcc, subject, html: body + (forward?.html || ''),
    attachments: [...attachments, ...(forward?.attachments || [])],
    ...(answers.inReplyTo && { inReplyTo: answers.inReplyTo, references: answers.inReplyTo }) }).compile();
  // Gmail reads the Bcc header to deliver, then removes it.
  mail.keepBcc = true;
  return { requestBody: answers.threadId ? { threadId: answers.threadId } : {}, media: { mimeType: 'message/rfc822', body: Readable.from([await mail.build()]) } };
}

// options.cc / options.bcc (optional): comma-separated addresses.
// options.forward (optional): forward-original.js's { html, attachments }.
// options.attachments (optional): email-files.js's attachments, listed before a forwarded email's own.
async function sendMessage(to, subject, body, threadId = null, inReplyTo = null, options) {
  const gmail = await getGmail();
  const params = { userId: 'me', ...(options?.forward || options?.attachments
    ? await uploadRequest(to, subject, body, { threadId, inReplyTo: sanitizeHeaderValue(inReplyTo) }, options)
    : { requestBody: { raw: buildRawMessage(to, subject, body, inReplyTo, options || {}), ...(threadId ? { threadId } : {}) } }) };

  await runBeforeSend(gmail, options);
  let res;
  try {
    res = await gmail.users.messages.send(params, sendRequestOptions(options));
  } catch (err) {
    throw markUncertainSendFailure(err);
  }
  if (!res.data?.id) {
    throw Object.assign(new Error('Gmail returned no message identifier; reconcile the send before retrying'), { providerOutcome: { outcomeUnknown: true } });
  }
  return res.data;
}

async function modifyLabels(messageId, addLabels = [], removeLabels = []) {
  const gmail = await getGmail();
  await gmail.users.messages.modify({
    userId: 'me',
    id: messageId,
    requestBody: { addLabelIds: addLabels, removeLabelIds: removeLabels },
  });
}

async function archiveMessage(messageId) {
  return modifyLabels(messageId, [], ['INBOX']);
}

async function trashMessage(messageId) {
  const gmail = await getGmail();
  await gmail.users.messages.trash({ userId: 'me', id: messageId });
}

async function getHistory(startHistoryId) {
  const gmail = await getGmail();
  // Bulk label sweeps (quarantine, spam rescue) can span multiple history
  // pages in one run — advancing the sync cursor after a single page would
  // permanently skip the later pages' messages. Drain the whole feed; a
  // backlog too deep to drain is treated like an expired cursor (the error
  // message carries 'historyId' so email-sync falls back to a full resync
  // instead of advancing past unseen changes).
  const history = [];
  let latestHistoryId = null;
  let pageToken;
  for (let page = 0; page < 50; page += 1) {
    const res = await gmail.users.history.list({
      userId: 'me',
      startHistoryId,
      historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
      pageToken,
    });
    if (res.data.history) history.push(...res.data.history);
    if (res.data.historyId) latestHistoryId = res.data.historyId;
    pageToken = res.data.nextPageToken;
    if (!pageToken) break;
  }
  if (pageToken) {
    const err = new Error('historyId backlog exceeds 50 pages — full resync required');
    err.code = 'HISTORY_BACKLOG_EXCEEDED';
    throw err;
  }
  return { history: history.length ? history : undefined, historyId: latestHistoryId };
}

/**
 * The mailbox's CURRENT historyId — the only safe anchor for a fresh
 * incremental cursor after a full scan (per-message historyIds end on the
 * oldest message and would hand the next run an unbounded backlog).
 */
async function getProfileHistoryId() {
  const gmail = await getGmail();
  const res = await gmail.users.getProfile({ userId: 'me' });
  return res.data?.historyId || null;
}

async function isConnected() {
  const state = await db('email_sync_state').first();
  return !!(state?.refresh_token);
}

/**
 * Create (or find) a user label and return its id. Gmail's modify API takes
 * label IDs, not names, for custom labels — system labels (INBOX, SPAM,
 * TRASH, IMPORTANT, STARRED) pass through by name. Cached per process; the
 * create call races safely (a concurrent create returns 409 and the
 * follow-up list finds the winner's label).
 */
const labelIdCache = new Map();
const LABEL_CACHE_TTL_MS = 15 * 60000;
async function ensureLabel(name) {
  // TTL'd cache — a deleted/recreated label or a re-authed mailbox changes
  // label ids, and a permanently cached id would 400 every quarantine call
  // until restart.
  const cached = labelIdCache.get(name);
  if (cached && Date.now() - cached.at < LABEL_CACHE_TTL_MS) return cached.id;
  const gmail = await getGmail();
  const list = await gmail.users.labels.list({ userId: 'me' });
  const existing = (list.data.labels || []).find((l) => l.name === name);
  if (existing) {
    labelIdCache.set(name, { id: existing.id, at: Date.now() });
    return existing.id;
  }
  try {
    const created = await gmail.users.labels.create({
      userId: 'me',
      requestBody: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
    });
    labelIdCache.set(name, { id: created.data.id, at: Date.now() });
    return created.data.id;
  } catch (e) {
    const retry = await gmail.users.labels.list({ userId: 'me' });
    const won = (retry.data.labels || []).find((l) => l.name === name);
    if (won) {
      labelIdCache.set(name, { id: won.id, at: Date.now() });
      return won.id;
    }
    throw e;
  }
}

/**
 * Create a reply DRAFT in the given thread. Never sends — the draft sits in
 * the thread for the operator's one-click review (owner rule: drafts never
 * auto-send). Same header discipline as sendMessage.
 */
async function createDraft(to, subject, body, threadId = null, inReplyTo = null) {
  const gmail = await getGmail();
  const fromEmail = sanitizeHeaderValue(process.env.GMAIL_USER_EMAIL || 'contact@wavespestcontrol.com');
  const safeTo = sanitizeHeaderValue(to);
  const safeSubject = encodeHeaderUtf8(subject);
  const safeInReplyTo = sanitizeHeaderValue(inReplyTo);
  if (!safeTo) throw new Error('Recipient (to) is required');
  // Exactly ONE valid mailbox (shared with parseReplyToHeaders so valid RFC 5322
  // quoted local parts accepted at ingestion can also receive drafts, while
  // multi-recipient lists like "victim@x.com, attacker@y.com" are still rejected).
  if (!isValidSingleMailbox(safeTo)) {
    throw new Error('Draft recipient must be a single plain mailbox address');
  }

  const headers = [
    `From: Waves Pest Control <${fromEmail}>`,
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
  ];
  if (safeInReplyTo) {
    headers.push(`In-Reply-To: ${safeInReplyTo}`);
    headers.push(`References: ${safeInReplyTo}`);
  }
  const raw = Buffer.from(headers.join('\r\n') + '\r\n\r\n' + body).toString('base64url');
  const requestBody = { message: { raw } };
  if (threadId) requestBody.message.threadId = threadId;
  const res = await gmail.users.drafts.create({ userId: 'me', requestBody });
  return { ...res.data, message_id: res.data?.message?.id };
}

/** A saved draft as Gmail has it now. `mime_type` is its outermost part's. */
async function getDraft(draftId) {
  const gmail = await getGmail();
  const { data: { message } } = await gmail.users.drafts.get({ userId: 'me', id: draftId, format: 'full' });
  return { ...parseMessage(message), mime_type: message.payload?.mimeType };
}

/** Permanent: Gmail does not put a deleted draft in Trash. */
async function deleteDraft(draftId) {
  const gmail = await getGmail();
  await gmail.users.drafts.delete({ userId: 'me', id: draftId });
}

// The Gmail "send as" signature for the shared inbox (owner-controlled Gmail settings HTML). Cached 60 minutes, and only
// a NON-EMPTY value: an empty answer or an error is re-read on the next call. Errors propagate so the caller decides.
const SIGNATURE_CACHE_MS = 60 * 60 * 1000;
let signatureCache = { value: '', at: 0 };

// `fresh` skips the cache: the Email page's Refresh, after the owner edits the signature in Gmail.
async function getSendAsSignature({ fresh = false } = {}) {
  if (!fresh && signatureCache.value && Date.now() - signatureCache.at < SIGNATURE_CACHE_MS) return signatureCache.value;
  const gmail = await getGmail();
  const res = await gmail.users.settings.sendAs.get({ userId: 'me', sendAsEmail: ownAddress() });
  const signature = String(res?.data?.signature || '');
  signatureCache = { value: signature, at: Date.now() };
  return signature;
}

/**
 * Paginated message listing — walks nextPageToken up to `cap` ids so a
 * burst of junk can't hide older matches behind a single-page limit.
 * Callers that must drain BEYOND the cap resume with the returned
 * nextPageToken (pass it back as opts.pageToken).
 */
async function listAllMessages(query = '', cap = 500, { includeSpamTrash = false, pageToken = null } = {}) {
  const gmail = await getGmail();
  const ids = [];
  let token = pageToken || undefined;
  while (ids.length < cap) {
    const res = await gmail.users.messages.list({
      userId: 'me',
      q: query,
      maxResults: Math.min(100, cap - ids.length),
      pageToken: token,
      // messages.list EXCLUDES Spam/Trash by default even when the query
      // says in:spam — the caller must opt in.
      includeSpamTrash,
    });
    ids.push(...(res.data.messages || []));
    token = res.data.nextPageToken;
    if (!token) break;
  }
  return { messages: ids, truncated: !!token, nextPageToken: token || null };
}

/** Live labelIds for one message — the quarantine sweep's operator-veto check. */
async function getMessageLabels(messageId) {
  const gmail = await getGmail();
  const res = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'minimal' });
  return res.data.labelIds || [];
}

/** Thread metadata (per-message labelIds + headers) for reply detection. */
async function getThread(threadId) {
  const gmail = await getGmail();
  const res = await gmail.users.threads.get({
    userId: 'me',
    id: threadId,
    format: 'metadata',
    // Message-ID / In-Reply-To / To / Reply-To: lets auto-reply screening verify
    // raw Reply-To headers and lets stale-claim reconciliation match the actual
    // prospect-addressed reply instead of an operator forward to a colleague.
    metadataHeaders: ['From', 'To', 'Reply-To', 'Date', 'Message-ID', 'In-Reply-To'],
  });
  return res.data;
}

module.exports = {
  getAuthUrl,
  handleCallback,
  getAuthClient,
  getGmail,
  listMessages,
  getMessage,
  getAttachment,
  listMessageFiles,
  sendMessage,
  createDraft,
  getDraft,
  deleteDraft,
  ensureLabel,
  getThread,
  getSendAsSignature,
  ownAddress,
  fromHeader,
  getMessageLabels,
  listAllMessages,
  modifyLabels,
  archiveMessage,
  trashMessage,
  getHistory,
  getProfileHistoryId,
  isConnected,
  parseMessage,
};
