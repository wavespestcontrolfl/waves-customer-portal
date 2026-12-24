/**
 * Intelligence Bar — put a post on the company's social pages
 * server/services/intelligence-bar/social-post-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to publishing, owner login only). Publish on the Social page, through the same function
 * (social-media.js publishToAll): one text, with an optional link, on the pages the operator named.
 *
 * Its own confirm card, owner login only, never owner-direct, platform path only, dark behind GATE_IB_SOCIAL_POST; the
 * social switches, the pause and the content checks apply as they do on the screen. Text and link only: a picture or a video,
 * and so Instagram, stays on the Social page, because a card cannot show a picture that is made after the tap.
 *
 *   unconfirmed -> a PREVIEW: nothing is posted. `_version` pins the text, the link, its title and every page.
 *   confirmed   -> re-derives the preview and refuses with preview_changed on any drift, then posts once.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { WAVES_LOCATIONS } = require('../../config/locations');

const PLACES = { facebook: 'Facebook', linkedin: 'LinkedIn', google: 'Google', x: 'X' };
const KEYS = { facebook: 'facebook', linkedin: 'linkedin', google: 'gbp', x: 'twitter' };
const SOCIAL_POST_TOOLS = [
  {
    name: 'post_to_social',
    description: `Put a post on the company's public social pages right now: Facebook, LinkedIn, Google or X. Text and an optional link, no picture. Instagram needs a picture, so it is posted from the Social page. The first call posts nothing; the owner approves the exact words on the confirmation card. Owner login only.
Pass the text exactly as the operator dictated or approved it. If they did not say which pages, ask; never pick. On Google it goes on every city profile unless they name some.
Use for: "post on Facebook that we're closed Monday", "put this on LinkedIn and Google".`,
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: 3000, description: 'The post, word for word' },
        places: { type: 'array', items: { type: 'string', enum: Object.keys(PLACES) }, description: 'The pages the operator named' },
        google_profiles: { type: 'array', items: { type: 'string', enum: WAVES_LOCATIONS.map((loc) => loc.id) }, description: 'Only these Google city profiles. Leave out for all of them' },
        link: { type: 'string', maxLength: 500, description: 'A web address to attach, starting with https://' },
        link_title: { type: 'string', maxLength: 200, description: 'The title LinkedIn shows on the link. Needed only for LinkedIn with a link' },
      },
      required: ['text', 'places'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const social = () => require('../social-media');
const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// The pages in a fixed order, or null: one this tool does not post to is never dropped in silence.
function namedPlaces(asked) {
  const places = Object.keys(PLACES).filter((place) => Array.isArray(asked) && asked.includes(place));
  return places.length && places.length === new Set(asked).size ? places : null;
}

// The operator's words, checked for shape only.
function readInput(input) {
  const text = String(input.text || '').trim();
  if (!text) return refusal('Ask what the post should say.', 'no_text');
  const places = namedPlaces(input.places);
  if (!places) return refusal('Ask which pages: Facebook, LinkedIn, Google or X. Instagram needs a picture, so it is posted from the Social page.', 'choose_places');
  const link = String(input.link || '').trim() || null;
  if (link && !/^https:\/\/[^\s/]+\.[^\s]+$/i.test(link)) return refusal('The link has to be a full web address starting with https://.', 'bad_link');
  const linkTitle = oneLine(input.link_title) || null;
  if (link && places.includes('linkedin') && !linkTitle) return refusal('LinkedIn shows a title on the link. Ask what it should say.', 'no_link_title');
  const profiles = googleProfiles(input, places);
  if (places.includes('google') && !profiles.length) return refusal('Ask which Google city profiles.', 'choose_places', { profiles: WAVES_LOCATIONS.map((loc) => loc.name) });
  return { text, places, link, linkTitle, profiles };
}

function googleProfiles(input, places) {
  if (!places.includes('google')) return [];
  const named = Array.isArray(input.google_profiles) && input.google_profiles.length ? input.google_profiles : null;
  return WAVES_LOCATIONS.filter((loc) => !named || named.includes(loc.id));
}

// X counts some letters and emoji double and shortens a text over its limit: that would not be the text on the card.
function xWouldShorten(text, link) {
  const twitter = require('../twitter');
  const { weightedTweetLength, TWEET_LIMIT } = twitter._test;
  return link ? twitter.composeTweet(text, link) !== `${text}\n\n${link}` : weightedTweetLength(text) > TWEET_LIMIT;
}

// Where Google's button goes, per profile: publishing swaps a link that is not a page of ours for that city.
const googleButtons = ({ text, link, profiles }) => profiles.map((loc) => social().resolveGbpCtaUrl(loc.id, link, text));

// The same checks publishing runs, before the card: a text one page would refuse is fixed first, not posted on the others.
async function firstProblem({ text, places, link, linkTitle, profiles }) {
  const { sanitizeShareContent, validateContent, assertSocialPublishingReady } = social();
  const clean = sanitizeShareContent({ title: linkTitle || text, description: '', customContent: { all: text }, link });
  if (clean.refused || clean.customContent?.all !== text) return refusal('Affiliate links can only be on the website, so this was not posted.', 'affiliate_link');
  if (places.includes('x') && xWouldShorten(text, link)) return refusal('This text is too long for X, which would cut it. Make it shorter.', 'text_refused');
  for (const place of places) {
    const { issues } = validateContent(text, KEYS[place]);
    const onLink = link && place === 'linkedin' ? validateContent(linkTitle, 'linkedin').issues : [];
    const [issue] = [...issues, ...onLink];
    if (issue) return refusal(`${PLACES[place]} would refuse this text: ${issue}`, 'text_refused');
    for (const id of place === 'google' ? profiles.map((loc) => loc.id) : [undefined]) {
      const { ready, reason } = await assertSocialPublishingReady(KEYS[place], id);
      if (!ready) return refusal(`${PLACES[place]} can’t be posted to right now: ${reason}`, 'not_ready');
    }
  }
  return null;
}

async function postedBefore(link) {
  const row = link && await db('social_media_posts').where({ source_url: social().normalizeUrl(link), status: 'published' })
    .orderByRaw('COALESCE(published_at, created_at) DESC').first('published_at', 'created_at');
  return row ? require('../../utils/datetime-et').etDateString(new Date(row.published_at || row.created_at)) : null;
}

async function buildPlan(input) {
  const post = readInput(input);
  if (post.error) return post;
  if (social().SOCIAL_FLAGS.dryRun) return refusal('Social posting is in test mode, so nothing would be posted.', 'test_mode');
  const problem = await firstProblem(post);
  if (problem) return problem;
  const { text, places, link, linkTitle, profiles } = post;
  const before = await postedBefore(link);
  const buttons = googleButtons(post);
  const linked = places.filter((place) => place !== 'google').map((place) => PLACES[place]);
  const names = places.map((place) => (place === 'google' ? `Google (${profiles.map((loc) => loc.name).join(', ')})` : PLACES[place]));
  return {
    preview: true,
    tool: 'post_to_social',
    places: names.join(', '),
    lines: [
      `Post this publicly right now on ${names.join(', ')}`,
      `The post: ${text}`,
      link && linked.length > 0 && `With the link ${link} on ${linked.join(', ')}`,
      link && places.includes('linkedin') && `LinkedIn shows the link as: ${linkTitle}`,
      ...profiles.map((loc, i) => `The “Learn more” button on Google (${loc.name}) opens ${buttons[i].split('?')[0]}`),
      'No picture',
      before && `This link was already posted on ${before}`,
    ].filter(Boolean),
    _version: { text, places, link, title: linkTitle, profiles: profiles.map((loc) => loc.id), buttons },
    note: 'PREVIEW ONLY: nothing was posted.',
  };
}

const placeName = (entry) => {
  const place = Object.keys(KEYS).find((key) => KEYS[key] === entry.platform);
  const city = WAVES_LOCATIONS.find((loc) => loc.id === entry.location)?.name;
  return `${PLACES[place] || entry.platform}${city ? ` (${city})` : ''}`;
};

// What each page answered. One that failed while posting may still have taken it, so it is never called "not posted".
function report(entries) {
  const { platformEntryOutcome } = social();
  const by = (outcome) => entries.filter((entry) => platformEntryOutcome(entry) === outcome);
  const posted = by('success').map(placeName);
  const refused = by('skipped').map((entry) => `${placeName(entry)}: ${typeof entry.skipped === 'string' ? entry.skipped : entry.error || 'skipped'}`);
  const unclear = by('failed').map(placeName);
  const facts = { posted, ...(refused.length ? { not_posted: refused } : {}), ...(unclear.length ? { unclear } : {}) };
  if (posted.length && posted.length === entries.length) return { success: true, ...facts };
  const look = unclear.length ? `Look at ${unclear.join(', ')} before trying there again.` : '';
  if (posted.length) return { partial: true, ...facts, note: `Only some pages took it. ${look}`.trim() };
  if (unclear.length) return { outcome_unknown: true, code: 'execution_interrupted', ...facts, error: `No page confirmed the post. ${look}` };
  return { failed: true, code: 'refused', ...facts, error: `Nothing was posted. ${refused.join('; ')}` };
}

async function post({ text, places, link, title, profiles }) {
  const { platforms } = await social().publishToAll({
    title: title || oneLine(text).slice(0, 100),
    description: '',
    link,
    source: 'manual',
    customContent: Object.fromEntries(places.map((place) => [KEYS[place], text])),
    channels: places.map((place) => KEYS[place]),
    gbpLocationIds: profiles,
  });
  return report(platforms);
}

const cardLines = (preview) => (preview?.preview === true ? preview.lines.map((text) => ({ kind: 'operational', text })) : []);

async function commit(input) {
  const pinned = input._verified_social_post_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was posted: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The post changed after the card was shown, so nothing was posted. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  try {
    return await post(pinned);
  } catch (err) {
    logger.error(`[intelligence-bar:social-post] outcome unknown (${err.code || err.name || 'error'})`);
    return { outcome_unknown: true, code: 'execution_interrupted', error: 'This may or may not have been posted. Look at the pages before trying again.' };
  }
}

async function executeSocialPostTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'post_to_social') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Posting from the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibSocialPostLive()) return refusal('Posting to social from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:social-post] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_done', error: 'The post could not be checked, so nothing was posted.' }
      : { error: 'Could not prepare the post. Try again.' };
  }
}

module.exports = { SOCIAL_POST_TOOLS, executeSocialPostTool, cardLines };
