/**
 * Intelligence Bar — take a waiting social post off the schedule
 * server/services/intelligence-bar/social-unschedule-tools.js
 *
 * Owner "Yes." 2026-12-28. Unschedule on the Social page, through the same function
 * (content-scheduler.js unscheduleSocialPost), over the page's own Next list (social-post-queue.js waitingPosts).
 *
 * Its own confirm card, owner login only, never owner-direct, platform path only.
 *
 *   unconfirmed -> a PREVIEW: nothing is changed. `_version` pins the post, its words, its time and its sites.
 *   confirmed   -> re-derives the preview and refuses with preview_changed on any drift, then takes it off once.
 */
const logger = require('../logger');
const { formatETDayDate, formatETTime } = require('../../utils/datetime-et');

const SITES = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn', gbp: 'Google', twitter: 'X', youtube: 'YouTube' };
const SOCIAL_UNSCHEDULE_TOOLS = [
  {
    name: 'unschedule_social_post',
    description: `Stop ONE scheduled social media post, so it does not go out: Unschedule on the Social page. For Facebook, Instagram, LinkedIn, Google and X posts that are still waiting. The first call changes nothing; the owner approves on the confirmation card. Owner login only.
It can not take down a post that is already up, and it does not pause posting.
If it answers with a list, ask which one, by its words and time, then pass its post_id; never pick.
Use for: "unschedule the chimney post", "cancel Wednesday's Google post", "don't post that one".`,
    input_schema: { type: 'object', properties: {
      post: { type: 'string', maxLength: 255, description: 'The post’s name or its first line, or part of either' },
      post_id: { type: 'string', maxLength: 64, description: 'From this tool’s own list, for the one the operator chose' },
    } },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const when = (at) => `${formatETDayDate(at)} at ${formatETTime(at)}`;
const sitesOf = (post) => post.sites.map((site) => SITES[site] || site).join(', ');

async function findWaiting(input) {
  const { waitingPosts, present } = require('../social-post-queue');
  const waiting = (await waitingPosts()).map((row) => ({ row, name: String(row.title || ''), ...present(row) }));
  if (!waiting.length) return refusal('No social post is scheduled, so there is nothing to stop.', 'none_scheduled');
  const said = String(input.post || '').trim().toLowerCase();
  const found = waiting.filter((post) => (input.post_id ? post.id === input.post_id : [post.name, post.title].some((words) => words.toLowerCase().includes(said))));
  if (found.length === 1) return { post: found[0] };
  const posts = (found.length ? found : waiting).map((post) => ({ post_id: post.id, name: post.name, first_line: post.title, scheduled: when(post.at), sites: sitesOf(post) }));
  return refusal(found.length ? 'More than one scheduled post fits. Ask which one.' : 'That post is not scheduled. These are.', 'choose_post', { posts });
}

async function buildPlan(input) {
  const { post, ...none } = await findWaiting(input);
  if (!post) return none;
  if (post.sending) return refusal('Too late: it is posting right now.', 'already_posting');
  return {
    preview: true,
    tool: 'unschedule_social_post',
    post: post.title,
    scheduled: when(post.at),
    lines: [
      `Stop this post, scheduled for ${when(post.at)}${post.sites.length ? ` on ${sitesOf(post)}` : ''}. It does not go out`,
      `The post: ${post.title}`,
      post.name && post.name !== post.title && `Its name: ${post.name}`,
      'It leaves the Social page. To post it after all, make it again',
    ].filter(Boolean),
    _version: { post: post.id, name: post.name, title: post.title, at: new Date(post.at).toISOString(), sites: post.sites },
    row: post.row,
    note: 'PREVIEW ONLY: nothing was changed.',
  };
}

const cardLines = (preview) => (preview?.preview === true ? preview.lines.map((text) => ({ kind: 'operational', text })) : []);

async function takeOff(row) {
  try {
    await require('../content-scheduler').unscheduleSocialPost(row);
    return { success: true, note: 'Unscheduled. It does not go out.' };
  } catch (err) {
    if (err.statusCode === 409) return { failed: true, code: 'already_posting', error: 'Too late: posting already started, so it was not stopped.' };
    logger.error(`[intelligence-bar:social-unschedule] outcome unknown (${err.code || err.name || 'error'})`);
    return { outcome_unknown: true, code: 'execution_interrupted', error: 'It may or may not be stopped. Look at Next on the Social page right away.' };
  }
}

async function commit(input) {
  const pinned = input._verified_social_unschedule_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was stopped: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The post changed after the card was shown, so it was not stopped. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  return takeOff(plan.row);
}

async function preview(input) {
  const { row: _row, ...plan } = await buildPlan(input);
  return plan;
}

async function executeSocialUnscheduleTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'unschedule_social_post') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Stopping a post from the bar is limited to the owner account.', 'permission_denied');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input) : await preview(input);
  } catch (err) {
    logger.error(`[intelligence-bar:social-unschedule] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_done', error: 'The post could not be checked, so it was not stopped. Use Unschedule on the Social page.' }
      : { error: 'Could not read the scheduled posts. Try again.' };
  }
}

module.exports = { SOCIAL_UNSCHEDULE_TOOLS, executeSocialUnscheduleTool, cardLines };
