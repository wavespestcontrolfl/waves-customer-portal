'use strict';
// Posting social videos (GATE_SOCIAL_VIDEOS), and the office's side of them: what is waiting, and Post, Retry and Reject.
//
// A finished video posts by itself to every open site once its visit is completed (owner 2026-12-27). A site is asked at most once for each ask: its row in
// social_video_posts is claimed first, and an ask whose outcome we never learned becomes `unsure`, never a silent
// second post. A video stays `posting` until it is on every site picked, or the office is done with it.
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const db = require('../../models/db');
const config = require('../../config');
const logger = require('../logger');
const social = require('../social-media');
const youtube = require('../youtube-api');
const twitter = require('../twitter');
const linkedin = require('../linkedin');
const google = require('../google-business');
const zernio = require('../zernio-video');
const { resolveServiceLocation } = require('../../config/locations');
const { stampedDivergesSql } = require('../stamped-address');
const { stopPoint } = require('../scheduling/day-stop-points');
const { isYouTubeAutoPostLive, socialVideosLive } = require('../../config/feature-gates');
const { judgeSocialCopy } = require('../social-compliance-judge');
const { ClipError } = require('./clips');
const { runEdits } = require('./edit');

// A link is signed as of the last half hour, so it stays the same for the list's refreshes (a new one restarts a video
// being watched) and works for at least another half hour.
const LINK_SECONDS = 60 * 60;
const HALF_HOUR = 30 * 60 * 1000;
// Longer than any site takes: an ask still open after this died with its server.
const STALE = '15 minutes';

async function filmAt(url) {
  const film = await fetch(url).then((reply) => (reply.ok ? reply.arrayBuffer() : null)).catch(() => null);
  if (!film) throw Object.assign(new Error('the video could not be read from storage'), { uploadStarted: false });
  return Buffer.from(film);
}

const titleOf = ({ headline, caption }) => headline || caption.slice(0, 90);

async function toYouTube(ask) {
  const postId = await youtube.uploadSocialVideo({ title: titleOf(ask), description: ask.caption, buffer: await filmAt(ask.url) });
  return { platform: 'youtube', postId, success: true };
}

// With the profile's videos: Google shows no caption there.
async function toGoogle({ url, office }) {
  const { name } = await google.addVideo(office.googleLocationResourceName, url, office.id);
  return { platform: 'gbp', postId: name, success: true, location: office.id };
}

const SITES = {
  instagram: ({ caption, url }) => social.postToInstagramReel(caption, url),
  facebook: ({ caption, url }) => social.postToFacebookVideo(caption, null, url),
  youtube: toYouTube,
  tiktok: ({ caption, url }) => zernio.postVideo({ platform: 'tiktok', text: caption, url }),
  twitter: ({ caption, url }) => zernio.postVideo({ platform: 'twitter', text: twitter.videoText(caption), url }),
  linkedin: async (ask) => linkedin.createVideoPost({ text: ask.caption, title: titleOf(ask), buffer: await filmAt(ask.url) }),
  gbp: toGoogle,
};

// Google takes no longer video.
const GOOGLE_SECONDS = 30;
const CAN_TAKE = {
  youtube: () => isYouTubeAutoPostLive() && youtube.isYouTubeConfigured(),
  gbp: ({ seconds, office }) => seconds > 0 && seconds <= GOOGLE_SECONDS && Boolean(office.googleLocationResourceName),
};

// Answers where a video may go. None while posting is paused, switched off or in dry run, as for every other post.
// Each site is asked whether it is ready once, however many videos wait.
function siteFinder() {
  const asked = new Map();
  const isReady = (site, officeId) => {
    const key = `${site} ${officeId}`;
    if (!asked.has(key)) asked.set(key, social.assertSocialPublishingReady(site, officeId));
    return asked.get(key);
  };
  return async (video) => {
    if (social.SOCIAL_FLAGS.dryRun) return [];
    const sites = Object.keys(SITES).filter((site) => !CAN_TAKE[site] || CAN_TAKE[site](video));
    const ready = await Promise.all(sites.map((site) => isReady(site, site === 'gbp' ? video.office.id : undefined)));
    return sites.filter((_, i) => ready[i].ready);
  };
}

// Each video's length and the office nearest its visit, which decide on Google: { id: { seconds, office } }.
// Where the visit was, as for a drive estimate: its own address, then its property's, then the customer's.
async function placesOf(ids, knex) {
  const home = (column) => knex.raw(`CASE WHEN NOT ${stampedDivergesSql('visit', 'c')} THEN c.${column} END as customer_${column}`);
  const rows = await knex('social_videos as video').leftJoin('scheduled_services as visit', 'visit.id', 'video.scheduled_service_id')
    .leftJoin('customers as c', 'c.id', 'visit.customer_id').leftJoin('customer_properties as p', 'p.id', 'visit.property_id')
    .whereIn('video.id', ids)
    .select('video.id', 'video.seconds', 'visit.lat', 'visit.lng', 'p.latitude as property_latitude', 'p.longitude as property_longitude', home('latitude'), home('longitude'),
      knex.raw("COALESCE(NULLIF(visit.service_address_city, ''), NULLIF(p.city, ''), c.city) as city"), knex.raw("COALESCE(NULLIF(visit.service_address_zip, ''), NULLIF(p.zip, ''), c.zip) as zip"));
  return Object.fromEntries(rows.map((row) => {
    const { lat: latitude, lng: longitude } = stopPoint(row) || {};
    return [row.id, { seconds: Number(row.seconds), office: resolveServiceLocation({ city: row.city, zip: row.zip, latitude, longitude }) }];
  }));
}
const placeOf = async (id, knex) => (await placesOf([id], knex))[id] || { office: resolveServiceLocation() };

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } : undefined,
});
const linkTo = (key) => (key ? getSignedUrl(s3, new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }), {
  expiresIn: LINK_SECONDS, signingDate: new Date(Math.floor(Date.now() / HALF_HOUR) * HALF_HOUR),
}) : null);

const markLost = (knex) => knex('social_video_posts').where({ status: 'posting' })
  .whereRaw('updated_at < now() - ?::interval', [STALE]).update({ status: 'unsure', updated_at: knex.fn.now() });

// A video on every site asked is done.
const closeDone = (knex) => knex('social_videos').where({ status: 'posting' })
  .whereNotExists(knex('social_video_posts').where('social_video_id', knex.ref('social_videos.id')).whereNot({ status: 'posted' }).select('id'))
  .update({ status: 'posted', updated_at: knex.fn.now() });

async function waiting(knex = db) {
  await markLost(knex);
  await closeDone(knex);
  // A clip whose edit died with its server is taken up again when the office looks.
  runEdits(knex);
  const rows = await knex('social_videos as video').leftJoin('technicians as tech', 'tech.id', 'video.technician_id')
    .where((q) => q.whereIn('video.status', ['held', 'ready', 'failed', 'posting'])
      .orWhere((blur) => blur.whereIn('video.status', ['queued', 'editing']).whereRaw("video.blurs <> '[]'::jsonb")))
    .orderBy('video.created_at')
    .select('video.id', 'video.status', 'video.caption', 'video.problems', 'video.video_key', 'video.poster_key', 'tech.name as technician');
  const posts = await knex('social_video_posts').whereIn('social_video_id', rows.map((row) => row.id)).select('social_video_id', 'platform', 'status');
  const places = await placesOf(rows.map((row) => row.id), knex);
  const openSites = siteFinder();
  const videos = await Promise.all(rows.map(async ({ video_key: video, poster_key: poster, ...row }) => ({
    ...row,
    video: await linkTo(video),
    poster: await linkTo(poster),
    posts: posts.filter((post) => post.social_video_id === row.id).map(({ platform, status }) => ({ platform, status })),
    platforms: await openSites(places[row.id]),
  })));
  return { videos };
}

// Why these words may not be posted, or nothing.
async function wordsProblem(words, platforms) {
  const { issues } = social.validateContent(words, platforms.includes('facebook') ? 'facebook' : 'instagram');
  if (issues.length) return issues[0];
  const verdict = await judgeSocialCopy(words);
  return verdict.ok && !verdict.compliant ? verdict.violations[0] || 'This caption makes a claim.' : null;
}

async function checkAsk(id, { platforms, caption }, knex) {
  const open = await siteFinder()(await placeOf(id, knex));
  if (!Array.isArray(platforms) || !platforms.length || !platforms.every((site) => open.includes(site))) throw new ClipError(400, 'Pick where to post.');
  if (typeof caption !== 'string' || !caption.trim()) throw new ClipError(400, 'Write a caption.');
  const problem = await wordsProblem(caption, platforms);
  if (problem) throw new ClipError(400, problem);
}

// The sites this ask may post to, claimed. A site that has the video, or is being asked now, is refused.
// `from` is what the video may be now: only a person may ask again for one that is posting.
const claim = (id, { platforms, caption, from = ['ready', 'posting'] }, knex) => knex.transaction(async (trx) => {
  const video = await trx('social_videos').where({ id }).whereIn('status', from).forUpdate().first('id', 'video_key', 'headline');
  if (!video) throw new ClipError(409, 'This video is not ready to post.');
  const rows = await trx('social_video_posts').insert([...new Set(platforms)].map((platform) => ({ social_video_id: id, platform })))
    .onConflict(['social_video_id', 'platform']).merge({ status: 'posting', updated_at: trx.fn.now() })
    .whereIn('social_video_posts.status', ['failed', 'unsure']).returning(['id', 'platform']);
  if (rows.length !== new Set(platforms).size) throw new ClipError(409, 'This video is already posted there.');
  await trx('social_videos').where({ id }).update({ status: 'posting', caption: caption.trim(), updated_at: trx.fn.now() });
  return { video, rows };
});

// The site answered and said no (a 4xx), or Instagram never got as far as publishing. Anything else may have posted.
// YouTube, LinkedIn and Zernio say themselves whether anything was sent.
const saidNo = ({ message, uploadStarted, googleStatus }) => uploadStarted === false || (googleStatus >= 400 && googleStatus < 500) || /\b4\d\d:/.test(message) || /^Instagram (Reel container|status|media)/.test(message);

// One history entry a video, saved with the site's answer: a server that stops can not leave one without the other.
async function addToHistory({ video, caption, answer }, trx) {
  const entry = { source_type: 'social_video', source_guid: `social-video:${video.id}` };
  const site = JSON.stringify([answer]);
  const added = await trx('social_media_posts').where(entry).update({ platforms_posted: trx.raw('platforms_posted || ?::jsonb', [site]) });
  if (added) return;
  await trx('social_media_posts').insert({
    ...entry, title: video.headline || 'Social video', description: caption, platforms_posted: site, status: 'published', published_at: trx.fn.now(),
  });
}

async function askSite({ id, platform }, { video, url, caption, office }, knex) {
  let answer;
  let change;
  try {
    answer = await SITES[platform]({ caption, url, office, headline: video.headline });
    change = { status: 'posted', post_id: answer.postId };
  } catch (err) {
    logger.error(`[social-videos] ${platform} post failed: ${err.message}`);
    change = { status: saidNo(err) ? 'failed' : 'unsure' };
  }
  await knex.transaction(async (trx) => {
    // The video first, as claim and reject lock it: two sites answering together take turns.
    await trx('social_videos').where({ id: video.id }).forUpdate().first('id');
    await trx('social_video_posts').where({ id }).update({ ...change, updated_at: trx.fn.now() });
    if (answer) await addToHistory({ video, caption, answer }, trx);
  });
}

// Answers once the sites are claimed; `sent` settles when every site has answered (Instagram takes a minute or two).
async function start(id, ask, knex) {
  const { video, rows } = await claim(id, ask, knex);
  const caption = ask.caption.trim();
  const sent = (async () => {
    const [url, { office }] = await Promise.all([linkTo(video.video_key), placeOf(id, knex)]);
    await Promise.all(rows.map((row) => askSite(row, { video, url, caption, office }, knex)));
    await closeDone(knex);
  })().catch((err) => logger.error(`[social-videos] posting ${id} did not finish: ${err.message}`));
  return { sent };
}

async function post(id, ask, knex = db) {
  await checkAsk(id, ask, knex);
  return start(id, ask, knex);
}

// Posts each finished video, once, and takes up clips whose edit died with its server. Waits for the visit to be
// completed: until then the technician can still take the clip off. Words that may not be posted stay with the office.
async function postFinished(knex = db) {
  if (!socialVideosLive()) return;
  await markLost(knex);
  await closeDone(knex);
  runEdits(knex);
  const videos = await knex('social_videos as video').join('scheduled_services as visit', 'visit.id', 'video.scheduled_service_id')
    .where({ 'video.status': 'ready', 'visit.status': 'completed' }).whereRaw("video.problems = '[]'::jsonb")
    .orderBy('video.created_at').select('video.id', 'video.headline', 'video.caption');
  for (const { id, headline, caption } of videos) {
    // Read again for each video: posting may be paused while an earlier one goes up.
    const platforms = await siteFinder()(await placeOf(id, knex));
    // A long video may fit no open site while the next one does.
    if (!platforms.length) continue;
    // The headline is drawn on the video and is its title on YouTube.
    const problem = await wordsProblem(`${headline}\n${caption}`, platforms);
    if (problem) {
      await knex('social_videos').where({ id, status: 'ready' }).update({ problems: JSON.stringify([{ text: problem }]), updated_at: knex.fn.now() });
      continue;
    }
    try {
      await (await start(id, { platforms, caption, from: ['ready'] }, knex)).sent;
    } catch (err) {
      // Taken off or posted by a person meanwhile.
      if (!(err instanceof ClipError)) throw err;
    }
  }
}

// A video that was not made goes through again. A held one does not: what was found in it stands.
async function retry(id, knex = db) {
  const again = await knex('social_videos').where({ id, status: 'failed' })
    .update({ status: 'queued', attempts: 0, problems: '[]', updated_at: knex.fn.now() });
  if (!again) throw new ClipError(409, 'This video is not waiting.');
  runEdits(knex);
}

// Off the office's list. One that is already on a site is done, not rejected: its visit keeps its clip.
const reject = (id, knex = db) => knex.transaction(async (trx) => {
  const video = await trx('social_videos').where({ id }).whereIn('status', ['held', 'ready', 'failed', 'posting']).forUpdate().first('id');
  const posts = await trx('social_video_posts').where({ social_video_id: id }).pluck('status');
  if (!video || posts.includes('posting')) throw new ClipError(409, 'This video is posting.');
  const up = posts.some((status) => status !== 'failed');
  await trx('social_videos').where({ id }).update({ status: up ? 'posted' : 'rejected', updated_at: trx.fn.now() });
});

module.exports = { waiting, post, postFinished, retry, reject };
