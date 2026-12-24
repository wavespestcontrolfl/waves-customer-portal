const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const crypto = require('crypto');
const config = require('../config');
const logger = require('./logger');

const PREFIX = 'sms-media/';
const OUTBOUND_PREFIX = 'sms-attachments/';
const URL_TTL_SECONDS = 60 * 60;

function attachmentTokenSecret() {
  return config.jwt?.secret || config.twilio?.authToken || null;
}

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId
    ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
    : undefined,
});

function parseStoredMedia(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function createAttachmentToken({ key, size, mimeType }) {
  const secret = attachmentTokenSecret();
  if (!secret) throw new Error('SMS attachment token secret is not configured');
  const payload = [key || '', size || '', mimeType || ''].join('|');
  return crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');
}

function isValidAttachmentToken(attachment = {}) {
  if (!attachment?.key || !attachment?.attachmentToken) return false;
  if (!attachment.key.startsWith(OUTBOUND_PREFIX)) return false;
  const expected = createAttachmentToken({
    key: attachment.key,
    size: attachment.size,
    mimeType: attachment.mimeType || attachment.contentType,
  });
  try {
    return crypto.timingSafeEqual(
      Buffer.from(String(attachment.attachmentToken), 'hex'),
      Buffer.from(expected, 'hex'),
    );
  } catch {
    return false;
  }
}

function isSignableStoredMediaKey(key) {
  return typeof key === 'string' &&
    (key.startsWith(`${PREFIX}inbound/`) || key.startsWith(OUTBOUND_PREFIX));
}

function extractTwilioMedia(body = {}) {
  const count = Math.min(parseInt(body.NumMedia || '0', 10) || 0, 10);
  const media = [];
  for (let i = 0; i < count; i++) {
    const url = body[`MediaUrl${i}`];
    if (!url) continue;
    media.push({
      provider: 'twilio',
      providerUrl: url,
      contentType: body[`MediaContentType${i}`] || null,
      index: i,
    });
  }
  return media;
}

const TWILIO_API_ORIGIN = 'https://api.twilio.com';
const TWILIO_SID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TWILIO_MEDIA_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function parseSafeTwilioBaseUrl(url) {
  if (typeof url !== 'string' || !url || CONTROL_CHAR_RE.test(url)) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.twilio.com') return null;
  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed;
}

function resolveValidatedTwilioSids(body) {
  const configuredSid = typeof config.twilio?.accountSid === 'string' ? config.twilio.accountSid : '';
  const bodySid = typeof body.AccountSid === 'string' ? body.AccountSid : '';
  if (configuredSid && bodySid && bodySid !== configuredSid) return null;
  const accountSid = configuredSid || bodySid;
  const messageSid = typeof body.MessageSid === 'string' ? body.MessageSid : '';
  if (!TWILIO_SID_RE.test(accountSid) || !TWILIO_SID_RE.test(messageSid)) return null;
  return { accountSid, messageSid };
}

/**
 * Validate an inbound Twilio MMS URL and reconstruct a canonical https://api.twilio.com URL
 * pinned to configured/expected SIDs without userinfo, custom ports, query params, or path traversal.
 */
function resolveAllowedTwilioMediaUrl(url, body = {}) {
  const parsed = parseSafeTwilioBaseUrl(url);
  const sids = parsed ? resolveValidatedTwilioSids(body) : null;
  if (!parsed || !sids) return null;

  const expectedPrefix = `/2010-04-01/Accounts/${sids.accountSid}/Messages/${sids.messageSid}/Media/`;
  if (!parsed.pathname.startsWith(expectedPrefix)) return null;

  const mediaSegment = parsed.pathname.slice(expectedPrefix.length);
  if (!mediaSegment || mediaSegment === '.' || mediaSegment === '..' || mediaSegment.includes('/')) return null;
  if (!TWILIO_MEDIA_SEGMENT_RE.test(mediaSegment)) return null;

  return `${TWILIO_API_ORIGIN}/2010-04-01/Accounts/${encodeURIComponent(sids.accountSid)}/Messages/${encodeURIComponent(sids.messageSid)}/Media/${encodeURIComponent(mediaSegment)}`;
}

function isAllowedTwilioMediaUrl(url, body = {}) {
  return Boolean(resolveAllowedTwilioMediaUrl(url, body));
}

async function uploadTwilioMedia(body = {}) {
  const inbound = extractTwilioMedia(body);
  if (!inbound.length || !config.s3?.bucket) return inbound;
  if (!config.twilio?.accountSid || !config.twilio?.authToken) return inbound;

  const auth = Buffer
    .from(`${config.twilio.accountSid}:${config.twilio.authToken}`)
    .toString('base64');

  const uploaded = [];
  for (const item of inbound) {
    try {
      const safeUrl = resolveAllowedTwilioMediaUrl(item.providerUrl, body);
      if (!safeUrl) {
        logger.warn('[sms-media] Rejected unexpected inbound Twilio media URL');
        uploaded.push({ ...item, providerUrl: null, rejected: true });
        continue;
      }
      const response = await fetch(safeUrl, {
        headers: { Authorization: `Basic ${auth}` },
      });
      if (!response.ok) throw new Error(`Twilio media fetch failed (${response.status})`);
      const contentType = response.headers.get('content-type') || item.contentType || 'application/octet-stream';
      const bytes = Buffer.from(await response.arrayBuffer());
      // Re-delivery after an inbox failure reuses the same object instead of
      // leaving an unreferenced random-key upload on every attempt.
      const identity = JSON.stringify([body.AccountSid || config.twilio.accountSid, body.MessageSid, item.index]);
      const key = `${PREFIX}inbound/${crypto.createHash('sha256').update(identity).digest('hex')}`;
      await s3.send(new PutObjectCommand({
        Bucket: config.s3.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
      }));
      uploaded.push({
        ...item,
        key,
        contentType,
        size: bytes.length,
      });
    } catch (err) {
      logger.error(`[sms-media] Failed to persist inbound media: ${err.message}`);
      uploaded.push(item);
    }
  }
  return uploaded;
}

function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

async function signMediaForClient(value) {
  const media = parseStoredMedia(value);
  if (!media.length) return [];
  return Promise.all(media.map(async (item) => {
    if (item.key && config.s3?.bucket && isSignableStoredMediaKey(item.key)) {
      try {
        const url = await getSignedUrl(
          s3,
          new GetObjectCommand({ Bucket: config.s3.bucket, Key: item.key }),
          { expiresIn: URL_TTL_SECONDS },
        );
        return { ...item, url };
      } catch (err) {
        logger.error(`[sms-media] Failed to sign media ${item.key}: ${err.message}`);
      }
    }
    const fallbackUrl = isSafeHttpsUrl(item.url)
      ? item.url
      : (isSafeHttpsUrl(item.providerUrl) ? item.providerUrl : null);
    return { ...item, url: fallbackUrl };
  }));
}

function mediaFromOutboundAttachments(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  return attachments.slice(0, 10)
    .filter((a) => isValidAttachmentToken(a))
    .map((a, index) => ({
      direction: 'outbound',
      key: a.key,
      url: null,
      fileName: a.fileName || null,
      contentType: a.mimeType || a.contentType || null,
      size: Number(a.size) || 0,
      index,
    }));
}

const MAX_OUTBOUND_ATTACHMENTS = 10;

async function resolveVerifiedOutboundAttachments(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) {
    return { media: [], mediaUrls: [] };
  }
  if (attachments.length > MAX_OUTBOUND_ATTACHMENTS) {
    return { error: `Too many attachments (maximum ${MAX_OUTBOUND_ATTACHMENTS} per message)`, status: 400 };
  }
  if (attachments.some((a) => !isValidAttachmentToken(a))) {
    return { error: 'Invalid or unverified media attachment', status: 400 };
  }
  if (!config.s3?.bucket) {
    return { error: 'S3 not configured', status: 500 };
  }
  const media = [];
  const mediaUrls = [];
  for (let index = 0; index < attachments.length; index += 1) {
    const a = attachments[index];
    const signedUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: config.s3.bucket, Key: a.key }),
      { expiresIn: 24 * 60 * 60 },
    );
    mediaUrls.push(signedUrl);
    media.push({
      direction: 'outbound',
      key: a.key,
      url: null,
      fileName: a.fileName || null,
      contentType: a.mimeType || a.contentType || null,
      size: Number(a.size) || 0,
      index,
    });
  }
  return { media, mediaUrls };
}

// Twilio caps a single MMS at 5MB total across all media (not per file), so a
// batch of otherwise-valid sub-5MB images can still be rejected at send.
const MAX_TOTAL_MEDIA_BYTES = 5 * 1024 * 1024;

/**
 * The photos of a staff text, from the request body every staff send route
 * takes (mediaAttachments from POST /attach). Answers { error, status }, or the
 * verified media plus the metadata sendCustomerMessage needs to deliver it.
 */
async function resolveStaffTextMedia({ mediaUrls, mediaAttachments } = {}) {
  const rawAttachments = Array.isArray(mediaAttachments) ? mediaAttachments : [];
  const hasRawMediaUrls = Array.isArray(mediaUrls) && mediaUrls.some((u) => typeof u === 'string' && u.trim());
  if (hasRawMediaUrls && rawAttachments.length === 0) {
    return { status: 400, error: 'Raw mediaUrls are not supported; upload attachments via /attach' };
  }
  const resolved = await resolveVerifiedOutboundAttachments(rawAttachments);
  if (resolved.error) return { status: resolved.status || 400, error: resolved.error };
  const { media, mediaUrls: verifiedUrls } = resolved;
  const totalBytes = media.reduce((sum, m) => sum + m.size, 0);
  if (totalBytes > MAX_TOTAL_MEDIA_BYTES) {
    return { status: 413, error: `Attachments total ${(totalBytes / 1024 / 1024).toFixed(1)}MB, over Twilio's 5MB per-message limit` };
  }
  return {
    media,
    metadata: {
      mediaUrls: verifiedUrls.length ? verifiedUrls : undefined,
      allowMediaUrls: verifiedUrls.length > 0,
      media,
    },
  };
}

module.exports = {
  extractTwilioMedia,
  uploadTwilioMedia,
  signMediaForClient,
  mediaFromOutboundAttachments,
  resolveVerifiedOutboundAttachments,
  resolveStaffTextMedia,
  createAttachmentToken,
  isValidAttachmentToken,
  isSafeHttpsUrl,
  parseStoredMedia,
  isSignableStoredMediaKey,
  // Exposed for tests/review and to document the SSRF guard.
  isAllowedTwilioMediaUrl,
  resolveAllowedTwilioMediaUrl,
};
