/**
 * How many posts went out on each platform, week by week (Sunday to Saturday,
 * Eastern), for Social Analytics. A week with none is a zero, never a gap.
 * One post counts once per platform, so a Google Business post sent to every
 * location is still one. Only posts the portal sent are known here.
 */
const { platformEntryOutcome } = require('./social-media');
const { etDateString } = require('../utils/datetime-et');

const WEEKS = 12;

function shiftDays(day, days) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function weekOf(when) {
  const day = etDateString(new Date(when));
  return shiftDays(day, -new Date(`${day}T12:00:00Z`).getUTCDay());
}

// Older rows store plain channel names, which take the post's own status.
function platformsReached(post) {
  const stored = post.platforms_posted || [];
  const entries = typeof stored === 'string' ? JSON.parse(stored) : stored;
  if (!Array.isArray(entries)) return new Set();
  const published = post.status === 'published';
  return new Set(entries
    .map((entry) => (typeof entry === 'string' ? { platform: entry } : entry || {}))
    .filter((entry) => entry.platform && (platformEntryOutcome(entry) || (published && 'success')) === 'success')
    .map((entry) => entry.platform));
}

function weeklyPosts(posts, youtubeUploads = [], now = new Date()) {
  const thisWeek = weekOf(now);
  const weeks = new Map(Array.from({ length: WEEKS }, (_, i) => {
    const week = shiftDays(thisWeek, (i + 1 - WEEKS) * 7);
    return [week, { week, posts: 0, platforms: {} }];
  }));
  const count = (when, platforms) => {
    const bucket = weeks.get(weekOf(when));
    if (!bucket || platforms.size === 0) return;
    bucket.posts += 1;
    for (const platform of platforms) bucket.platforms[platform] = (bucket.platforms[platform] || 0) + 1;
  };
  for (const post of posts) count(post.published_at || post.created_at, platformsReached(post));
  for (const uploadedAt of youtubeUploads) count(uploadedAt, new Set(['youtube']));
  return [...weeks.values()];
}

module.exports = { weeklyPosts, WEEKS };
