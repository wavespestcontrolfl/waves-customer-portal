/**
 * Intelligence Bar — put a blog post on the website
 * server/services/intelligence-bar/blog-publish-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to publishing, owner login only). The two steps of the Blog page's Publishing panel,
 * through the same functions:
 *   open_blog_preview   "Publish to Astro (preview)", Retry and "Publish Update (preview)": opens the preview. Nothing goes live.
 *   publish_blog_post   "Approve & Go Live": puts that preview on the public website.
 *
 * Each is its own confirm card, owner login only, never owner-direct, platform path only, dark behind GATE_IB_BLOG_PUBLISH.
 * Writing, editing, scheduling and taking a post off the website stay on the Blog page.
 *
 *   unconfirmed -> a PREVIEW: nothing is changed. `_version` pins the post, its text and its publishing state; going live
 *                  also pins the exact commit the preview is on.
 *   confirmed   -> re-derives the preview and refuses with preview_changed on any drift, then runs the step once.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');

const POST = { post: { type: 'string', maxLength: 255, description: 'The title of the post, or part of it, as the operator said it' } };
const BLOG_PUBLISH_TOOLS = [
  {
    name: 'open_blog_preview',
    description: `Open the website preview of a blog post: the first of two steps to publish it. Nothing goes live. Also makes the preview of an update to a post that is already live, and tries again after a failed one. It can take a few minutes. publish_blog_post is the second step. The first call changes nothing; the owner approves on the confirmation card. Owner login only.
If it answers with a list of posts, ask which one; never pick.
Use for: "publish the ant post", "make a preview of the termite article", "update the live post".`,
    input_schema: { type: 'object', properties: { ...POST }, required: ['post'] },
    _sideEffects: true,
  },
  {
    name: 'publish_blog_post',
    description: `Put a blog post's open preview live on the public website: the second step, after open_blog_preview. Without an open preview it says where the post stands and changes nothing. The owner approves on the confirmation card. Owner login only.
If it answers with a list of posts, ask which one; never pick.
Use for: "make the ant post live", "approve the blog preview".`,
    input_schema: { type: 'object', properties: { ...POST }, required: ['post'] },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const CHANGED = () => refusal('The post changed after the card was shown, so nothing was done. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
const publisher = () => require('../content-astro/astro-publisher');
const LISTED = 8;
const LIVE = ['live', 'merged'];

// The one post the words name: a full title first, else the words inside a title. More than one is a question.
async function findPost(input) {
  const said = String(input.post || '').trim();
  if (!said) return refusal('Ask which blog post.', 'choose_post');
  const like = `%${said.replace(/[\\%_]/g, '\\$&')}%`;
  const rows = await db('blog_posts').whereRaw('title ILIKE ?', [like]).orderBy('updated_at', 'desc').orderBy('id');
  const full = rows.filter((row) => row.title.trim().toLowerCase() === said.toLowerCase());
  const found = full.length ? full : rows;
  if (!found.length) return refusal(`No blog post has “${said}” in its title.`, 'post_not_found');
  if (found.length === 1) return { post: found[0] };
  return refusal(`${found.length} blog posts match. Ask which one.`, 'choose_post', {
    posts: found.slice(0, LISTED).map((row) => ({ title: row.title, city: row.city, state: row.astro_status || 'draft' })),
  });
}

const words = (text) => String(text || '').split(/\s+/).filter(Boolean).length;
// Every saved field the preview is built from; the publisher's own stamps are left out.
const STAMPS = new Set(['updated_at', 'publish_claimed_at', 'astro_preview_url', 'astro_publish_error', 'seo_score', 'optimization_suggestions']);
const fingerprint = (post) => crypto.createHash('sha256')
  .update(JSON.stringify(Object.entries(post).filter(([key]) => !STAMPS.has(key)).sort(([a], [b]) => (a < b ? -1 : 1))))
  .digest('hex');

const card = (tool, post, lines, version) => ({
  preview: true,
  tool,
  title: post.title,
  lines: lines.filter(Boolean),
  _version: { post: post.id, text: fingerprint(post), ...version },
  note: 'PREVIEW ONLY: nothing was changed.',
});

// ── open_blog_preview ──────────────────────────────────────────
const IN_FLIGHT = {
  pr_open: (post) => refusal(`“${post.title}” already has an open preview${post.astro_preview_url ? `: ${post.astro_preview_url}` : ''}. Use publish_blog_post to put it live.`, 'preview_open'),
  unpublish_pending: (post) => refusal(`“${post.title}” is being taken off the website. Finish that on the Blog page first.`, 'removal_pending'),
};

async function buildPreviewPlan(input) {
  const { post, ...none } = await findPost(input);
  if (!post) return none;
  if (IN_FLIGHT[post.astro_status]) return IN_FLIGHT[post.astro_status](post);
  if (!words(post.content)) return refusal(`“${post.title}” has no text yet. Write it on the Blog page first.`, 'no_text');
  const live = LIVE.includes(post.astro_status);
  return card('open_blog_preview', post, [
    `Open the website preview of ${live ? 'an update to ' : ''}“${post.title}”. Nothing goes live`,
    `The text as saved on the Blog page, ${words(post.content).toLocaleString('en-US')} words`,
    post.featured_image_url ? null : 'It has no main picture, so one is made with AI',
    live ? 'The page that is live now stays as it is' : null,
  ], {});
}

async function commitPreview(version) {
  // Once the lease is held the editor can no longer save: what is read here is what the preview is made from.
  const recheck = async () => {
    const post = await db('blog_posts').where({ id: version.post }).first();
    if (!post || fingerprint(post) !== version.text) throw Object.assign(new Error('post changed'), { code: 'preview_changed' });
  };
  const outcome = await require('../../routes/admin-content-v2').openBlogPreview(version.post, { recheck });
  if (outcome.status !== 200) return { failed: true, code: 'refused', error: `No preview was opened: ${outcome.body.error}` };
  return {
    success: true,
    preview_url: outcome.body.preview_url || null,
    note: 'The preview is being built and reviewed, which takes a few minutes. Nothing is live. After looking at it, publish_blog_post puts it live.',
  };
}

// A failed preview never reaches the public website, so what is left to say is why.
function previewFailed(err) {
  if (err.code === 'preview_changed') return CHANGED();
  const { isBlogAuthorError } = require('../../routes/admin-content-v2');
  const why = isBlogAuthorError(err) || err.code === 'BLOG_PR_RETIRE_PENDING' ? err.message : 'the Blog page shows why';
  return { failed: true, code: err.code || 'preview_failed', error: `The preview did not open, and nothing went live: ${why}` };
}

// ── publish_blog_post ──────────────────────────────────────────
const NO_PREVIEW = {
  unpublish_pending: IN_FLIGHT.unpublish_pending,
  live: (post) => refusal(`“${post.title}” is already live${post.astro_live_url ? `: ${post.astro_live_url}` : ''}. Use open_blog_preview for an update.`, 'already_live'),
  merged: (post) => refusal(`“${post.title}” was already approved, and the website is building it.`, 'already_approved'),
  build_failed: (post) => refusal(`The preview of “${post.title}” failed to build. Use open_blog_preview to try again.`, 'preview_failed'),
};
const readPr = (number) => require('../content-astro/github-client').getPr(number);

async function buildPublishPlan(input) {
  const { post, ...none } = await findPost(input);
  if (!post) return none;
  if (post.astro_status !== 'pr_open' || !post.astro_pr_number) {
    return NO_PREVIEW[post.astro_status]?.(post) || refusal(`“${post.title}” has no preview yet. Use open_blog_preview first.`, 'no_preview');
  }
  const pr = await readPr(post.astro_pr_number);
  if (pr?.state !== 'open' || !pr.head?.sha) return refusal(`The preview of “${post.title}” is no longer open. Look at the post on the Blog page.`, 'preview_closed');
  const shares = await require('../content-astro/pages-poll').sharesWhenLive(post);
  return card('publish_blog_post', post, [
    `Put “${post.title}” live on the public website`,
    post.astro_preview_url && `The preview: ${post.astro_preview_url}`,
    'It goes live as the preview shows it. Edits saved after the preview was opened are not in it',
    shares && 'Once it is live, the portal also shares it on your social pages by itself',
  ], { pr: post.astro_pr_number, head: pr.head.sha });
}

async function commitPublish(version) {
  const result = await publisher().mergeAstro(version.post, { expectHeadSha: version.head });
  return { success: true, live_url: result.live_url || null, note: 'Approved. The website is building the page now; it is live when the Blog page says Live.' };
}

const WAITING = {
  CODEX_REVIEW_REQUIRED: 'the automatic review of this preview has not passed. The Blog page shows where it stands',
  TOPIC_MERGE_LOCK_BUSY: 'another post is being published right now. Try again in a minute',
};
// The error alone does not say whether the site took it: ask, and say so when nobody can tell.
async function publishFailed(err, version) {
  const pr = await readPr(version.pr).catch(() => null);
  if (pr?.merged) return { success: true, note: 'The website took it, but the portal had trouble recording that. Check the Blog page.' };
  if (pr?.state && (err.code || (err.status >= 400 && err.status < 500))) {
    return { failed: true, code: err.code || 'refused', error: `It did not go live: ${WAITING[err.code] || (err.status ? 'the website refused it' : err.message)}.` };
  }
  return { outcome_unknown: true, code: 'execution_interrupted', error: 'This may or may not have gone live. Look at the Blog page before trying again.' };
}

const TOOLS = {
  open_blog_preview: { build: buildPreviewPlan, commit: commitPreview, failed: previewFailed },
  publish_blog_post: { build: buildPublishPlan, commit: commitPublish, failed: publishFailed },
};

const cardLines = (preview) => (preview?.preview === true ? preview.lines.map((text) => ({ kind: 'operational', text })) : []);

async function commit(tool, input) {
  const pinned = input._verified_blog_publish_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await tool.build(input);
  if (plan.error) return refusal(`Nothing was done: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return CHANGED();
  }
  try {
    return await tool.commit(pinned);
  } catch (err) {
    logger.error(`[intelligence-bar:blog-publish] step failed (${err.code || err.name || 'error'})`);
    return tool.failed(err, pinned);
  }
}

async function executeBlogPublishTool(toolName, input = {}, actionContext = {}) {
  const tool = TOOLS[toolName];
  if (!tool) return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Publishing in the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibBlogPublishLive()) return refusal('Publishing blog posts in the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(tool, input) : await tool.build(input);
  } catch (err) {
    logger.error(`[intelligence-bar:blog-publish] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_done', error: 'The post could not be checked, so nothing was done.' }
      : { error: 'Could not read the blog post. Try again.' };
  }
}

module.exports = { BLOG_PUBLISH_TOOLS, executeBlogPublishTool, cardLines };
