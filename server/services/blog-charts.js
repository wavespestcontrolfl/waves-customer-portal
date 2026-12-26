/**
 * The charts of the Impact tab in Blog, for one period of Eastern days. Read-only.
 * Clicks are Google search clicks on the posts we have published, on any of our sites. Google sends a day's clicks two or
 * three days late, so the last week or month is still running until its last day has come in. How a post did is
 * the verdict stored for its latest change, for the posts published or changed in the period.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { normalizeUrl } = require('../utils/normalize-url');
const { chartWindow } = require('./chart-window');

const VERDICTS = ['improved', 'neutral', 'regressed'];
const TOP_POSTS = 5;

const postTitles = async () => new Map((await db('blog_posts').whereNotNull('astro_live_url').select('title', 'astro_live_url'))
  .map((post) => [normalizeUrl(post.astro_live_url), post.title]));
const clicksByDay = (first, last) => db('gsc_pages').whereBetween('date', [first, last]).where('clicks', '>', 0)
  .groupBy('page_url', 'date').select('page_url', db.raw("to_char(date, 'YYYY-MM-DD') as day"), db.raw('SUM(clicks)::int as clicks'));
const measured = (from, before) => db('content_optimization_impact').where('deployed_at', '>=', from).where('deployed_at', '<', before)
  .orderBy('deployed_at').select('page_url', 'verdict', db.raw('(checked_14d_at IS NOT NULL OR checked_21d_at IS NOT NULL) as checked'));

const total = (rows) => rows.reduce((all, row) => all + row.clicks, 0);

function topPosts(rows) {
  const posts = new Map();
  for (const { post: url, title, clicks } of rows) posts.set(url, { url, title, clicks: (posts.get(url)?.clicks || 0) + clicks });
  return [...posts.values()].sort((a, b) => b.clicks - a.clicks).slice(0, TOP_POSTS);
}

function verdictCounts(changes, titles) {
  const latest = new Map(changes.map((change) => [normalizeUrl(change.page_url), change]));
  const posts = [...latest].filter(([url]) => titles.has(url)).map(([, change]) => change);
  const count = (verdict) => posts.filter((post) => post.checked && post.verdict === verdict).length;
  return { posts: posts.length, ...Object.fromEntries(VERDICTS.map((verdict) => [verdict, count(verdict)])) };
}

async function blogCharts(period, now = new Date()) {
  const { unit, unfinished, buckets, from, before } = chartWindow(period, now);
  const last = buckets.at(-1).end;
  const [titles, clicks, newest, changes] = await Promise.all([
    postTitles(), clicksByDay(buckets[0].start, last), db('gsc_pages').select(db.raw("to_char(MAX(date), 'YYYY-MM-DD') as day")).first(), measured(from, before),
  ]);
  const onPosts = clicks.map((row) => ({ ...row, post: normalizeUrl(row.page_url) })).filter((row) => titles.has(row.post))
    .map((row) => ({ ...row, title: titles.get(row.post) }));
  return {
    period, unit, unfinished: unfinished || (last === etDateString(now) && (newest.day || '') < last),
    buckets: buckets.map((bucket) => ({ ...bucket, clicks: total(onPosts.filter(({ day }) => day >= bucket.start && day <= bucket.end)) })),
    after: verdictCounts(changes, titles),
    posts: topPosts(onPosts),
  };
}

module.exports = { blogCharts };
