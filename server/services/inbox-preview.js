const { phoneIdentityKey } = require('../utils/phone');

// Keep all filters, customer history, alert anchors and later pages on
// the full-history contract. Never accept a phone as a visibility shortcut.
function wantsInboxRows({ techRole, query }) {
  return techRole === 'admin' && query.view === 'inbox'
    && (!query.page || query.page === '1')
    && Object.keys(query).every((key) => ['page', 'limit', 'view', 'expandId'].includes(key));
}

function peer(message) {
  return phoneIdentityKey(message.direction === 'inbound' ? message.from : message.to);
}

function header(message, latest) {
  const {
    body, media, twilioSid: _sid, readAt: _read, officeLike: _like, customerReaction: _reaction, likeable: _likeable,
    responseCreatedAt, responseMessageType, responseStatus, ...row
  } = message;
  // Preserve explicit null triage fields, false response flags and the
  // presence of photos. Only the newest message needs a list snippet.
  if (+new Date(responseCreatedAt) !== +new Date(message.createdAt)) row.responseCreatedAt = responseCreatedAt;
  if (responseMessageType !== message.messageType) row.responseMessageType = responseMessageType;
  if (responseStatus !== message.status) row.responseStatus = responseStatus;
  if (latest) row.previewText = (body || '').slice(0, 61);
  return { ...row, inboxPreview: true, media: media.map(() => null) };
}

// Preserve one header per visible row, including pending messages appended
// outside the page. Match the stable ascending thread sort on equal dates.
async function inboxRows(messages, expandId, signMedia) {
  const newest = new Map();
  let selected;
  for (const message of messages) {
    const key = peer(message);
    if (String(message.id) === expandId) selected = key;
    const previous = newest.get(key);
    if (!previous || Date.parse(message.createdAt) >= Date.parse(previous.createdAt)) newest.set(key, message);
  }
  return Promise.all(messages.map(async (message) => {
    const key = peer(message);
    if (key === selected) return { ...message, media: await signMedia(message.media) };
    return header(message, newest.get(key) === message);
  }));
}

// Defer all media work until after the visibility and policy projections.
// The default path still signs every attachment, exactly as before.
async function logPage(req, messages, paging) {
  const { parseStoredMedia, signMediaForClient } = require('./sms-media');
  if (wantsInboxRows(req)) {
    const rows = messages.map((m) => ({ ...m, media: parseStoredMedia(m.media) }));
    return { ...paging, inboxRows: await inboxRows(rows, req.query.expandId, signMediaForClient) };
  }
  return { ...paging, messages: await Promise.all(messages.map(async (message) => ({
    ...message, media: await signMediaForClient(message.media),
  }))) };
}

module.exports = { wantsInboxRows, inboxRows, logPage };
