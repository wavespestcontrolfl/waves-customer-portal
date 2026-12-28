/**
 * The Social page's one list of posts: what did not go out, what is next, what
 * went out. Also what happens to a scheduled post that posted nowhere: it is
 * parked with its reason and rings one bell, and Fix edits that same row (its
 * image, video and Google locations stay) and puts it back on the schedule.
 */
const db = require('../models/db');
const logger = require('./logger');
const { parseETDateTime } = require('../utils/datetime-et');

const PARKED = ['failed', 'compliance_rejected'];
const WAITING = ['pending', 'dry_run', 'publishing'];
const JUDGE_PREFIX = 'Compliance judge';
const AFFILIATE_CODE = 'AFFILIATE_LINK_IN_UNAPPROVED_CHANNEL';
const RECENT_FAILURE_DAYS = 14;
const POSTED_PAGE = 30;
const LIST_MAX = 100;
// Blog and newsletter shares keep the article's own title; every other post is
// named by the first line people read, since its stored title can be a file name.
const TITLED_SOURCES = ['rss', 'blog_scheduled', 'newsletter'];
const NO_RESULT_REASON = 'It stopped partway. Check the sites before posting again';

function refuse(statusCode, message) {
  return Object.assign(new Error(message), { isOperational: true, statusCode });
}

// A jsonb column: node-pg parses it, a string is tolerated.
function parsed(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function resultsOf(post) {
  const stored = parsed(post.platforms_posted);
  // A scheduled post saved with no sites goes to the publisher's own default ones.
  const list = Array.isArray(stored) && stored.length ? stored : (post.scheduled_for && require('./social-media').DEFAULT_PUBLISH_PLATFORMS) || [];
  return list.map((entry) => (typeof entry === 'string' ? { platform: entry } : entry)).filter(Boolean);
}

const sitesOf = (entries) => [...new Set(entries.map((entry) => entry.platform).filter((site) => site && site !== 'all'))];

const postedResults = (post) => resultsOf(post).filter((entry) => entry.success === true);

// Never offer a site the post is already on: a second copy would go up there.
// Nor one that refused the link's own title or description: a new caption cannot change those.
const openSites = (post) => {
  const done = sitesOf(resultsOf(post).filter((entry) => entry.success === true || entry.linkCard === true));
  return sitesOf(resultsOf(post)).filter((site) => !done.includes(site));
};

// publishToAll refuses the whole post for its link, whatever the captions say.
const linkRefused = (post) => require('./content/content-guardrails').containsAffiliateMaterial(post.source_url);

// Only a scheduled post parks here. A failed Autopilot draft has its own
// guarded approval and no scheduled time, so it can never be sent from here.
const parkedPosts = () => db('social_media_posts').whereIn('publish_status', PARKED).whereNotNull('scheduled_for');

function headlineOf(post) {
  const copy = Object.values(parsed(post.custom_content) || parsed(post.published_content) || {}).find((text) => typeof text === 'string');
  const words = TITLED_SOURCES.includes(post.source_type) ? post.title : (copy || post.description || post.title);
  return String(words || '').trim().split('\n')[0].slice(0, 160);
}

function plainReason(text) {
  if (text === AFFILIATE_CODE) return 'Its link is an affiliate link';
  if (/^[A-Z_]+ not set$|\([A-Z_]+\)$/.test(text)) return 'That site is not set up';
  return text.replace(/^(Compliance judge|Validation): /, '').trim();
}

// Why a post is not on a site, one line per different reason.
function reasonsOf(entries) {
  const reasons = entries.filter((entry) => entry.success !== true)
    .map((entry) => plainReason(String(entry.error || (typeof entry.skipped === 'string' ? entry.skipped : ''))));
  return [...new Set(reasons.filter(Boolean))];
}

// Tried and turned down, or skipped. A site only asked for so far is neither.
const missed = (entry) => entry.success !== true && (entry.success === false || Boolean(entry.skipped));

function present(post) {
  const posted = sitesOf(postedResults(post));
  // A posted row leaves out a site the office has switched off: it was never going there.
  const entries = resultsOf(post).filter((entry) => !(posted.length && entry.skipped === 'Disabled'));
  const parked = PARKED.includes(post.publish_status) && !!post.scheduled_for;
  return {
    id: post.id,
    title: headlineOf(post),
    at: post.scheduled_for || post.published_at || post.created_at,
    sites: sitesOf(entries),
    // Google is four profiles. The ones it missed, when it is up on another.
    failedPlaces: posted.includes('gbp') ? entries.filter((entry) => entry.platform === 'gbp' && missed(entry) && entry.location).map((entry) => entry.location) : [],
    failedSites: posted.length ? sitesOf(entries.filter(missed)) : [],
    reasons: reasonsOf(entries),
    sending: post.publish_status === 'publishing',
    canFix: parked,
    captions: parked ? captionsOf(post) : undefined,
  };
}

// The copy each site will get; none = Fix cannot help, only dismiss. A row with no stored copy is written by AI at
// post time, so Fix starts from its description.
function captionsOf(post) {
  if (linkRefused(post)) return {};
  const stored = parsed(post.custom_content) || {};
  return Object.fromEntries(openSites(post).map((site) => [site, typeof stored[site] === 'string' ? stored[site] : (post.description || post.title || '')]));
}

// Next on the page, soonest first.
const waitingPosts = () => db('social_media_posts').whereIn('publish_status', WAITING).whereNotNull('scheduled_for').orderBy('scheduled_for').limit(LIST_MAX);

async function listPosts({ offset = 0 } = {}) {
  const recent = new Date(Date.now() - RECENT_FAILURE_DAYS * 86400000);
  const [notPosted, next, posted] = await Promise.all([
    db('social_media_posts')
      .where((q) => q.whereIn('publish_status', PARKED).whereNotNull('scheduled_for'))
      // A failed share that was never scheduled has no Fix; it ages out.
      .orWhere((q) => q.where('status', 'failed').whereNull('publish_status').where('created_at', '>', recent))
      .orderBy('created_at', 'desc').limit(LIST_MAX),
    waitingPosts(),
    db('social_media_posts').where('status', 'published')
      .orderByRaw('COALESCE(published_at, created_at) DESC, id').offset(offset).limit(POSTED_PAGE + 1),
  ]);
  return {
    notPosted: notPosted.map((post) => {
      const row = present(post);
      return { ...row, reasons: row.reasons.length ? row.reasons : [NO_RESULT_REASON] };
    }),
    next: next.map(present),
    posted: posted.slice(0, POSTED_PAGE).map((post) => ({ ...present(post), at: post.published_at || post.created_at })),
    more: posted.length > POSTED_PAGE,
  };
}

const bellKey = (id) => `social-post:${id}`;

async function ringNotPosted(post, reasons) {
  const { fitAction } = require('./admin-alert-names');
  const { raiseAdminAlert, breaksAlertRules, cutAtWord } = require('./admin-alert-compose');
  const why = reasons[0] ? `It did not go out: ${reasons[0]}` : '';
  const title = headlineOf(post);
  await raiseAdminAlert('social_compliance_rejected', {
    area: 'Content',
    action: breaksAlertRules(title) ? 'fix a social post' : fitAction('Content', title, [(name) => `fix post: ${name}`]),
    why: !why || breaksAlertRules(why) ? 'It did not go out on any site.' : cutAtWord(why, 110),
    severity: 'needs-you',
    link: '/admin/social-media',
    subject: { type: 'check', id: post.id },
    doneWhen: 'post_rescheduled',
    who: 'person',
  }, { dedupeKey: bellKey(post.id), dedupeOpenOnly: true, bellDefault: true, detail: [title, ...reasons].join('\n') });
}

async function closeBell(id, resolution) {
  try {
    await require('./admin-alert-episodes').closeAdminAlertKeys(db, [bellKey(id)], 'post_rescheduled', { resolution });
  } catch (err) {
    logger.error(`[social-post-queue] closing the bell failed: ${err.message}`);
  }
}

/**
 * The scheduler's outcome for a post that went out nowhere. Paused after the
 * claim: nothing was tried, so it waits for the next run. Anything else parks.
 */
async function parkUnposted(post, result) {
  const entries = Array.isArray(result?.platforms) ? result.platforms : [];
  const claimed = () => db('social_media_posts').where({ id: post.id, publish_status: 'publishing' });
  const refusedWhole = entries.find((entry) => entry.platform === 'all');
  if (/^Automation is/.test(String(refusedWhole?.skipped))) {
    await claimed().update({ publish_status: 'pending', status: 'scheduled' });
    return 'waiting';
  }
  // Sites it reached before this try: it is posted, and this try's answers stay on the row.
  const before = postedResults(post);
  // publishToAll saved each site's own answer on the row. A refusal of the whole
  // post was not saved: keep the sites asked for, each with that reason.
  const refusal = refusedWhole && openSites(post).map((platform) => ({ platform, skipped: refusedWhole.skipped }));
  const saved = refusal ? { platforms_posted: JSON.stringify([...before, ...refusal]) } : {};
  if (before.length) {
    await claimed().update({ publish_status: 'published', status: 'published', published_at: new Date(), ...saved });
    return 'published';
  }
  const status = entries.some((entry) => String(entry.error || '').startsWith(JUDGE_PREFIX)) ? 'compliance_rejected' : 'failed';
  await claimed().update({ publish_status: status, status, ...saved });
  logger.warn(`[social-post-queue] social ${post.id} posted nowhere: ${status}`);
  try {
    await ringNotPosted(post, reasonsOf(entries));
  } catch (err) {
    logger.error(`[social-post-queue] bell failed: ${err.message}`);
  }
  return status;
}

// { site: caption } for the sites to post to: a subset of the post's own sites,
// so its image or video is already known to suit them.
function checkedCaptions(post, captions) {
  if (linkRefused(post)) throw refuse(400, 'Its link is an affiliate link, so it cannot be posted');
  const own = openSites(post);
  const chosen = Object.entries(captions && typeof captions === 'object' && !Array.isArray(captions) ? captions : {});
  if (!chosen.length) throw refuse(400, 'Pick at least one site');
  if (chosen.some(([site, text]) => !own.includes(site) || typeof text !== 'string' || !text.trim())) throw refuse(400, 'Each site needs a caption');
  const copy = Object.fromEntries(chosen.map(([site, text]) => [site, text.trim()]));
  const { error } = require('./social-series-intake').validateCopy(copy);
  if (error) throw refuse(400, error.detail);
  return copy;
}

/** Fix: new copy, sites and time on the same row. No time = the next run (within 15 minutes). */
async function fixPost(id, { captions, scheduledFor } = {}) {
  const at = scheduledFor ? parseETDateTime(scheduledFor) : new Date();
  if (Number.isNaN(at.getTime())) throw refuse(400, 'Pick a date and time');
  const post = await parkedPosts().where({ id }).first();
  if (!post) throw refuse(409, 'This post changed. Reload and try again');
  const copy = checkedCaptions(post, captions);
  // The status in the WHERE is the claim: a second tap, or a dismiss, loses.
  const saved = await parkedPosts().where({ id }).update({
    custom_content: JSON.stringify(copy),
    platforms_posted: JSON.stringify([...postedResults(post), ...Object.keys(copy)]),
    status: 'scheduled',
    publish_status: 'pending',
    scheduled_for: at,
  });
  if (!saved) throw refuse(409, 'This post changed. Reload and try again');
  await closeBell(id, 'Fixed and back on the schedule');
}

/** Not going to post it: off the list, the row and its reason stay stored. One already on a site is posted. */
async function dismissPost(id) {
  const post = await parkedPosts().where({ id }).first();
  const gone = post && await parkedPosts().where({ id }).update(postedResults(post).length
    ? { status: 'published', publish_status: 'published', published_at: post.published_at || post.scheduled_for }
    : { status: 'draft', publish_status: null, scheduled_for: null });
  if (!gone) throw refuse(409, 'This post changed. Reload and try again');
  await closeBell(id, 'Left unposted');
}

module.exports = { waitingPosts, present, headlineOf, postedResults, listPosts, parkUnposted, fixPost, dismissPost };
