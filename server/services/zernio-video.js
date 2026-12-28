'use strict';
/**
 * One video on X or TikTok, through Zernio (API v2; twitter.js still posts blog shares through v1).
 *
 * Zernio takes a post first and publishes it after, so this waits for the site's own answer. An error with
 * `uploadStarted: false` means the site does not have the video; any other error means nobody knows.
 */
const { randomUUID } = require('node:crypto');
const logger = require('./logger');

const API = 'https://api.zernio.com/v2';
const NAMES = { twitter: 'X', tiktok: 'TikTok' };
const WAIT_MS = 3 * 60 * 1000;
const LOOK_EVERY_MS = 5000;

// TikTok asks a business to say that a video is about its own brand.
const OPTIONS = {
  tiktok: {
    privacyLevel: 'PUBLIC_TO_EVERYONE', allowComment: true, allowDuet: true, allowStitch: true, contentPreviewConfirmed: true, expressConsentGiven: true,
    commercialContentType: 'brand_organic',
  },
};

const notPosted = (message) => Object.assign(new Error(message), { uploadStarted: false });

async function zernio(path, { method = 'GET', body, headers } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.ZERNIO_API_KEY}`, 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.ok) return res.json();
  const { error } = await res.json().catch(() => ({}));
  throw Object.assign(new Error(`Zernio ${method} ${res.status}: ${error?.message || 'no reason given'}`), {
    status: res.status, code: error?.code, existingPostId: error?.details?.existingPostId,
  });
}

// The one connected account. Two is a stop: a video must never go to the wrong one.
async function accountFor(platform) {
  // Zernio filters by status only within one profile, so disconnected accounts come back too.
  const { data } = await zernio(`/accounts?platform=${platform}`);
  const pinned = platform === 'twitter' && process.env.ZERNIO_TWITTER_ACCOUNT_ID;
  const accounts = data.filter((account) => account.status === 'connected' && (!pinned || account.id === pinned));
  if (accounts.length !== 1) throw new Error(`${accounts.length} ${NAMES[platform]} accounts are connected in Zernio`);
  return accounts[0].id;
}

const legOf = (post, platform) => post.platforms.find((leg) => leg.platform === platform);

// Zernio refuses the same words and video twice in a day. That post is ours: send its failed site again.
async function takeUp(postId, platform) {
  const leg = legOf(await zernio(`/posts/${postId}`), platform);
  if (leg?.status === 'failed') await zernio(`/posts/${postId}/retries`, { method: 'POST' });
  return postId;
}

async function send(platform, accountId, { text, url }) {
  try {
    const post = await zernio('/posts', {
      method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() },
      body: { content: text, mediaItems: [{ type: 'video', url }], platforms: [{ platform, accountId, platformOptions: OPTIONS[platform] }], publishNow: true },
    });
    return post.id;
  } catch (err) {
    if (err.code !== 'duplicate_content' || !err.existingPostId) throw err;
    return takeUp(err.existingPostId, platform);
  }
}

// What the site did with it, or undefined while it is still at work.
function outcome(leg, platform) {
  if (leg?.status === 'published') return leg;
  if (leg?.status !== 'failed') return undefined;
  const reason = leg.error?.message || 'no reason given';
  if (/\bmay\b.*\blive\b/i.test(reason)) throw new Error(`Zernio does not know whether ${NAMES[platform]} has the video`);
  throw notPosted(`${NAMES[platform]} did not take the video: ${reason}`);
}

async function answerOf(postId, platform) {
  for (const end = Date.now() + WAIT_MS; Date.now() < end;) {
    await new Promise((resolve) => { setTimeout(resolve, LOOK_EVERY_MS); });
    const post = await zernio(`/posts/${postId}`).catch((err) => logger.warn(`[zernio-video] could not read post ${postId}: ${err.message}`));
    const leg = post && outcome(legOf(post, platform), platform);
    if (leg) return leg;
  }
  throw new Error(`${NAMES[platform]} had not answered after ${WAIT_MS / 60_000} minutes`);
}

async function postVideo({ platform, text, url }) {
  const accountId = await accountFor(platform).catch((err) => { throw notPosted(err.message); });
  const postId = await send(platform, accountId, { text, url });
  const leg = await answerOf(postId, platform);
  return { platform, postId: leg.platformPostId || postId, success: true, mediaType: 'video' };
}

module.exports = { postVideo };
