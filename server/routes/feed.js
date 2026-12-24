const express = require('express');
const router = express.Router();
const xml2js = require('xml2js');
const rateLimit = require('express-rate-limit');
const { authenticate } = require('../middleware/auth');
const logger = require('../services/logger');
const WATERING_COPY = require('../../shared/watering-copy.json');
const { getPublishedPosts } = require('../services/newsletter-feed');
const localNewsStore = require('../services/local-news-store');
const { etParts, etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { getForecast } = require('../services/pest-forecast/forecast');
const { LOCATIONS, BY_SLUG, resolveZip } = require('../services/pest-forecast/locations');
const { resolvedScopePayload } = require('../services/account-properties');
const { sessionRecordScope, CONTACT_PROPERTY_SCOPE_ECHO } = require('../services/contact-session-projection');
const { isContactIdentity } = require('../services/contact-capabilities');
const { buildYardCard } = require('../services/portal-yard-card');

router.use(authenticate);

// Fetching upstream RSS/JSON is expensive and reaches third parties; cap
// per-customer traffic so a compromised token can't hammer the upstreams.
const feedLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customerId || req.ip,
  message: { error: 'Too many feed requests. Please wait a bit.' },
});
router.use(feedLimiter);

const cache = {};
const CACHE_TTL = 30 * 60 * 1000; // 30 minutes

// Only allow links/images from trusted sources. javascript:/data:/file: and
// arbitrary third-party domains are rejected, closing the open-redirect and
// CSS-injection holes that malformed upstream feeds could exploit.
const ALLOWED_LINK_HOSTS = new Set([
  'wavespestcontrol.com', 'www.wavespestcontrol.com',
  'beehiiv.com', 'www.beehiiv.com', 'rss.beehiiv.com', 'mag.beehiiv.com',
  'blogs.ifas.ufl.edu', 'ifas.ufl.edu', 'www.ifas.ufl.edu',
  'mysuncoast.com', 'www.mysuncoast.com',
  'weather.gov', 'api.weather.gov',
  // Local newspapers (Venice → Palmetto corridor + Tampa Bay) + their image
  // CDNs. heraldtribune.com covers rssfeeds.heraldtribune.com via the
  // subdomain rule; gannett-cdn.com hosts Herald-Tribune article images.
  // bradenton.com and tampabay.com serve their own images through their
  // on-domain Arc resizers. townnews.com covers the
  // bloximages.*.vip.townnews.com CDN the Gondolier's BLOX CMS serves
  // photos from.
  'heraldtribune.com', 'www.heraldtribune.com', 'gannett-cdn.com',
  'bradenton.com', 'www.bradenton.com',
  'venicegondolier.com', 'www.venicegondolier.com',
  'yoursun.com', 'www.yoursun.com',
  'townnews.com',
  'tampabay.com', 'www.tampabay.com',
]);

function hostAllowed(host) {
  if (!host) return false;
  const h = host.toLowerCase();
  if (ALLOWED_LINK_HOSTS.has(h)) return true;
  // Allow immediate subdomains of known publishers (e.g. *.beehiiv.com, *.ifas.ufl.edu).
  for (const allowed of ALLOWED_LINK_HOSTS) {
    if (h.endsWith('.' + allowed)) return true;
  }
  return false;
}

function safeLink(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!hostAllowed(u.hostname)) return null;
    return u.toString();
  } catch { return null; }
}

function safeImage(url) {
  // Images render in CSS `background: url(...)` on the client, so we must
  // reject anything that isn't a plain http(s) URL to a trusted host.
  const link = safeLink(url);
  if (!link) return null;
  // Belt-and-suspenders: refuse characters that could break out of url(...)
  if (/[\s"'<>\\)]/.test(link)) return null;
  return link;
}

async function fetchWithCache(key, url) {
  const now = Date.now();
  if (cache[key] && (now - cache[key].ts) < CACHE_TTL) return cache[key].data;

  try {
    // /local fans out to several upstreams in one Promise.all — a hanging
    // publisher must time out rather than stall the whole endpoint.
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      logger.warn(`[feed] Upstream ${key} returned ${res.status}`);
      return null;
    }
    const text = await res.text();
    const parsed = await xml2js.parseStringPromise(text, { explicitArray: false });
    cache[key] = { data: parsed, ts: now };
    return parsed;
  } catch (err) {
    logger.warn(`[feed] Failed to fetch/parse ${key}: ${err.message}`);
    return null;
  }
}

const HTML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…',
  mdash: '—', ndash: '–', copy: '©', reg: '®', trade: '™',
};

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => HTML_ENTITIES[name.toLowerCase()] ?? m);
}

function stripHtml(html) {
  if (!html) return '';
  return decodeEntities(String(html).replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractImage(item) {
  // Try media:content, media:thumbnail, enclosure, or content:encoded img
  let candidate = null;
  if (item['media:content']?.$?.url) candidate = item['media:content'].$.url;
  else if (item['media:thumbnail']?.$?.url) candidate = item['media:thumbnail'].$.url;
  else if (item.enclosure?.$?.url && item.enclosure.$.type?.startsWith('image')) candidate = item.enclosure.$.url;
  else {
    const content = item['content:encoded'] || item.description || '';
    const imgMatch = content.match(/<img[^>]+src=["']([^"']+)["']/);
    if (imgMatch) candidate = imgMatch[1];
  }
  return safeImage(candidate);
}

function parseItems(channel) {
  if (!channel) return [];
  const items = Array.isArray(channel.item) ? channel.item : channel.item ? [channel.item] : [];
  return items;
}

// The Astro hub's feed.xml carries no media:content/media:thumbnail/enclosure
// and its <description> has no inline <img>, so extractImage() misses on every
// blog item and the portal rendered icon placeholders instead of post heroes.
// The blog layout stamps each post's hero as og:image on the live page — the
// same source social-media.js resolves blog-share heroes from — so fill the
// gap from there. The UF/IFAS and local-news feeds get the same fallback for
// their image-less items. Results (including misses) are cached per link, so
// a feed refresh costs at most one page fetch per post every 30 minutes.
// Callers only pass links that already passed safeLink (trusted hosts only).
const ogImageCache = {};

// Follow redirects manually so every hop stays on the safeLink allowlist —
// a trusted publisher must not be able to bounce the server to an arbitrary
// (or internal) host via a redirect. Off-allowlist hops resolve to null.
const MAX_OG_REDIRECTS = 5;
async function fetchTrustedHtml(startUrl) {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_OG_REDIRECTS; hop++) {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      const next = location ? safeLink(new URL(location, url).toString()) : null;
      if (!next) return null;
      url = next;
      continue;
    }
    if (!res.ok) return null;
    return res.text();
  }
  return null;
}

async function resolveOgImage(link) {
  if (!link) return null;
  const now = Date.now();
  const hit = ogImageCache[link];
  if (hit && (now - hit.ts) < CACHE_TTL) return hit.image;
  let image = null;
  try {
    const html = await fetchTrustedHtml(link);
    if (html) {
      const match = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
      if (match) image = safeImage(new URL(match[1], link).toString());
    }
  } catch (err) {
    logger.warn(`[feed] og:image fetch failed for ${link}: ${err.message}`);
  }
  ogImageCache[link] = { image, ts: now };
  return image;
}

// =========================================================================
// Keyword filter for relevance
// =========================================================================
const RELEVANT_KEYWORDS = /\b(lawn|turf|grass|pest|mosquito|termite|ant|roach|spider|weed|fungus|fertiliz|irrigat|landscape|garden|palm|tree|shrub|insect|rodent|flea|tick|chinch|mole cricket|fire ant|whitefly|scale|mildew|herbicide|pesticide|ipm|sod|thatch|aerat|drought|florida.friendly|red tide|hurricane|storm|flood|water restrict)/i;

const EXCLUDE_KEYWORDS = /\b(4-h|youth|cooking|nutrition|career|volunteer|obituar|crime|arrest|murder|robbery|theft|political|election|vote|basketball|football|soccer|baseball|golf tournament)/i;

// =========================================================================
// GET /api/feed/blog — Waves blog
// =========================================================================
// Home keeps the compact six-post response. Learn can explicitly request the
// expanded list; the full RSS document is cached above and sliced only after
// lookup, so either request order returns the correct response size.
const BLOG_FEED_DEFAULT_LIMIT = 6;
const BLOG_FEED_EXPANDED_LIMIT = 24;
router.get('/blog', async (req, res, next) => {
  try {
    // The hub is Astro on Cloudflare Pages — its RSS lives at /feed.xml.
    // The old WordPress-style /feed/ path redirects to the homepage (HTML),
    // which parsed to zero items and left the Learn tab's blog card empty.
    const data = await fetchWithCache('blog', 'https://www.wavespestcontrol.com/feed.xml');
    const items = parseItems(data?.rss?.channel);
    const limit = req.query.limit === String(BLOG_FEED_EXPANDED_LIMIT)
      ? BLOG_FEED_EXPANDED_LIMIT
      : BLOG_FEED_DEFAULT_LIMIT;

    const posts = await Promise.all(items.slice(0, limit).map(async item => {
      const link = safeLink(item.link) || '';
      return {
        title: item.title || '',
        link,
        pubDate: item.pubDate || '',
        description: stripHtml(item.description || '').slice(0, 200),
        // Hub RSS items carry no image fields — fall back to the live page's
        // og:image (safeLink already restricts fetches to trusted hosts).
        image: extractImage(item) || await resolveOgImage(link),
        category: Array.isArray(item.category) ? item.category[0] : (item.category || 'Blog'),
        source: 'blog',
        sourceName: 'Waves Blog',
      };
    }));

    res.json({ posts });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /api/feed/newsletter — sent campaigns from newsletter_sends
// (Beehiiv-imported historical posts + in-house pipeline sends, unified)
// =========================================================================
router.get('/newsletter', async (req, res, next) => {
  try {
    const posts = await getPublishedPosts({ limit: 6 });
    res.json({ posts });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /api/feed/experts — UF/IFAS Extension
// =========================================================================
router.get('/experts', async (req, res, next) => {
  try {
    const [sarasota, manatee] = await Promise.all([
      fetchWithCache('ifas_sarasota', 'https://blogs.ifas.ufl.edu/sarasotaco/feed/'),
      fetchWithCache('ifas_manatee', 'https://blogs.ifas.ufl.edu/manateeco/feed/'),
    ]);

    const allItems = [
      ...parseItems(sarasota?.rss?.channel).map(i => ({ ...i, _source: 'UF/IFAS Sarasota' })),
      ...parseItems(manatee?.rss?.channel).map(i => ({ ...i, _source: 'UF/IFAS Manatee' })),
    ];

    // Filter for relevant content
    const relevant = allItems.filter(item => {
      const text = `${item.title || ''} ${stripHtml(item.description || '')}`;
      return RELEVANT_KEYWORDS.test(text) && !EXCLUDE_KEYWORDS.test(text);
    });

    // Sort by date desc
    relevant.sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0));

    const posts = await Promise.all(relevant.slice(0, 4).map(async item => {
      const link = safeLink(item.link) || '';
      return {
        title: item.title || '',
        link,
        pubDate: item.pubDate || '',
        description: stripHtml(item.description || '').slice(0, 180),
        image: extractImage(item) || await resolveOgImage(link),
        source: 'ifas',
        sourceName: item._source,
      };
    }));

    res.json({ posts });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /api/feed/local — Local SWFL news (filtered)
// =========================================================================
// Every major outlet from the Venice → Palmetto corridor up through Tampa
// Bay (the Tampa Bay Times is the daily for both Tampa and St. Pete),
// merged into one stream. Each fetch degrades independently: a moved/dead
// feed URL logs a `[feed] Upstream <key> ...` warning and contributes zero
// items — it never breaks the endpoint. Feed URLs follow each publisher's
// platform conventions (FeedBlitz for Gannett's Herald-Tribune, the rssfeed
// widget for McClatchy's Bradenton Herald, BLOX search RSS for the
// Gondolier, Arc XP outbound feeds for the Times); if one goes quiet
// permanently, check the warn logs and swap the URL here.
const LOCAL_NEWS_SOURCES = [
  { key: 'mysuncoast', name: 'MySuncoast', url: 'https://www.mysuncoast.com/news/local/rss/' },
  { key: 'heraldtribune', name: 'Herald-Tribune', url: 'https://rssfeeds.heraldtribune.com/sarasota/topstories' },
  { key: 'bradenton_herald', name: 'Bradenton Herald', url: 'https://www.bradenton.com/news/local/?widgetName=rssfeed&widgetContentId=712015&getXmlFeed=true' },
  { key: 'venice_gondolier', name: 'Venice Gondolier', url: 'https://www.venicegondolier.com/search/?f=rss&t=article&l=25&s=start_time&sd=desc' },
  { key: 'tampabay_times', name: 'Tampa Bay Times', url: 'https://www.tampabay.com/arc/outboundfeeds/rss/?outputType=xml' },
];

router.get('/local', async (req, res, next) => {
  try {
    const feeds = await Promise.all(
      LOCAL_NEWS_SOURCES.map(src => fetchWithCache(src.key, src.url))
    );

    const items = feeds.flatMap((data, i) =>
      parseItems(data?.rss?.channel).map(item => ({ ...item, _source: LOCAL_NEWS_SOURCES[i].name }))
    );

    const relevant = items.filter(item => {
      const text = `${item.title || ''} ${stripHtml(item.description || '')}`;
      return RELEVANT_KEYWORDS.test(text) && !EXCLUDE_KEYWORDS.test(text);
    });

    // Normalize to candidate records. Items without a trusted link can't be
    // banked (link is the dedupe key) and the client hides linkless cards
    // anyway, so drop them here.
    const candidates = [];
    const seenLinks = new Set();
    for (const item of relevant) {
      const link = safeLink(item.link);
      if (!link || seenLinks.has(link)) continue;
      seenLinks.add(link);
      const parsed = new Date(item.pubDate || Date.now());
      candidates.push({
        title: item.title || '',
        link,
        // Unparseable pubDate → treat as "seen now" rather than epoch, so
        // the story neither fake-tops the card nor instantly prunes.
        pubDate: Number.isNaN(parsed.getTime()) ? new Date() : parsed,
        description: stripHtml(item.description || '').slice(0, 150),
        image: extractImage(item),
        sourceName: item._source,
      });
    }
    // Feeds arrive per-source in their own order; interleave newest-first.
    candidates.sort((a, b) => b.pubDate - a.pubDate);

    // Bank new arrivals, then serve the newest stories ever seen — feeds
    // only carry each publisher's latest items, so without the bank the
    // card drains back to empty as stories rotate out. og:image resolves
    // once, at ingest, and only for genuinely new links.
    let posts = null;
    try {
      const fresh = new Set(await localNewsStore.newLinks(candidates.map(c => c.link)));
      const arrivals = candidates.filter(c => fresh.has(c.link)).slice(0, 12);
      await Promise.all(arrivals.map(async item => {
        item.image = item.image || await resolveOgImage(item.link);
      }));
      await localNewsStore.insertItems(arrivals);
      // Banked rows were validated at ingest, but the allowlist can change
      // after rows are stored — re-validate on the way out so a delisted
      // publisher's rows stop rendering immediately. Read the whole bank
      // (≤ KEEP_ROWS small rows): a delisted publisher may own all of the
      // newest rows, and a short buffer would drain the card in exactly
      // the event this filter exists for.
      const rows = await localNewsStore.latestItems(localNewsStore.KEEP_ROWS);
      posts = rows
        .map(row => {
          const link = safeLink(row.link);
          if (!link) return null;
          return {
            title: row.title,
            link,
            pubDate: new Date(row.pub_date).toUTCString(),
            description: row.description || '',
            image: safeImage(row.image),
            source: 'local',
            sourceName: row.source_name,
          };
        })
        .filter(Boolean)
        .slice(0, 5);
    } catch (err) {
      // Table missing / DB unreachable: degrade to serving this fetch's
      // items directly (the pre-bank behavior) — never a 500.
      logger.warn(`[feed] local news store unavailable: ${err.message}`);
    }

    if (!posts) {
      posts = await Promise.all(candidates.slice(0, 5).map(async c => ({
        title: c.title,
        link: c.link,
        pubDate: c.pubDate.toUTCString(),
        description: c.description,
        image: c.image || await resolveOgImage(c.link),
        source: 'local',
        sourceName: c.sourceName,
      })));
    }

    res.json({ posts });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /api/feed/alerts — Seasonal alerts + RSS urgent items
// =========================================================================
router.get('/alerts', async (req, res, next) => {
  try {
    const month = new Date().getMonth();

    const SEASONAL_ALERTS = {
      0: [{ type: 'seasonal', icon: '🌿', title: 'Winter Weed Season', desc: 'Dollar weed and clover are active. Your tech is watching for them.' }],
      1: [{ type: 'urgent', icon: '🐜', title: 'Termite Swarm Season Begins', desc: 'If you see flying insects near windows, call us immediately.' }],
      2: [
        { type: 'urgent', icon: '🐜', title: 'Peak Termite Swarm Month', desc: 'Peak swarm month in Manatee & Sarasota counties.' },
        { type: 'seasonal', icon: '🌱', title: 'Spring Green-Up Starting', desc: 'St. Augustine is waking up. Great time to start a lawn program.' },
      ],
      3: [
        { type: 'seasonal', icon: '🦟', title: 'Mosquito Season Ramping Up', desc: 'April through October is active season. Chinch bug activity begins in St. Augustine.' },
      ],
      4: [
        { type: 'urgent', icon: '🌧️', title: 'Rainy Season Approaching', desc: 'Expect increased mosquito pressure and fungus risk.' },
      ],
      5: [{ type: 'urgent', icon: '⚠️', title: 'Fertilizer Blackout Started', desc: 'Manatee and Sarasota counties restrict nitrogen June 1 – Sept 30. Your lawn program adjusts automatically.' }],
      6: [{ type: 'info', icon: '☀️', title: 'Peak Summer', desc: 'Rainy season is here. Mosquito and pest pressure are at their highest.' }],
      7: [{ type: 'info', icon: '☀️', title: 'August Heat', desc: 'Peak pest activity. Keep irrigation running early AM only.' }],
      8: [{ type: 'seasonal', icon: '🌀', title: 'Hurricane Season Active', desc: 'Monitor storms and keep your property clear of debris.' }],
      9: [{ type: 'seasonal', icon: '🍂', title: 'Fall Recovery Season', desc: 'Best time to assess lawn health after summer stress.' }],
      10: [{ type: 'seasonal', icon: '🏠', title: 'Pre-Winter Prep', desc: 'Termite awareness for holiday home sales season.' }],
      11: [{ type: 'info', icon: '🌿', title: 'Winter Weed Prevention Active', desc: 'Lawn growth slows but doesn\'t stop in SWFL.' }],
    };

    const alerts = (SEASONAL_ALERTS[month] || []).map(a => ({
      ...a, date: new Date().toISOString(),
    }));

    res.json({ alerts });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /api/feed/monthly-tip — SWFL homeowner tip
// =========================================================================
router.get('/monthly-tip', async (req, res, next) => {
  const month = new Date().getMonth();
  const TIPS = {
    0: { title: 'January Lawn Check', tip: `Even though growth slows in winter, keep mowing at 4 inches. Taller grass shades out winter weeds. And don't forget about watering completely — in the cool season, water only when the grass shows ${WATERING_COPY.wiltSigns}, on your allowed watering days.` },
    1: { title: 'Pre-Spring Prep', tip: "February is your last chance for pre-emergent before spring weeds explode. If you're on our lawn program, we've got this covered. Also a great time to sharpen your mower blades." },
    2: { title: 'Spring Is Here', tip: `Growth picks up in March. Water when the grass shows ${WATERING_COPY.wiltSigns} — ½ to ¾ inch each time, on your allowed watering days, in the early morning. Evening watering keeps the blades wet longer, and fungus needs wet blades to start.` },
    3: { title: 'Spring Irrigation Check', tip: "Walk your zones this weekend. Look for heads spraying the sidewalk, dry spots, and that one zone that turns your yard into a swamp. Your tech can flag issues during your next visit." },
    4: { title: 'Hurricane Prep Starts Now', tip: "Hurricane prep starts now, not in August. Trim dead palm fronds, clear your yard of anything that becomes a projectile, and make sure your drainage isn't blocked." },
    5: { title: 'Fertilizer Blackout Season', tip: "Fertilizer blackout season started June 1 in Sarasota and Manatee counties. No nitrogen until October 1. Don't worry — your Waves lawn program switches to micronutrients, iron, and targeted weed control." },
    6: { title: 'Summer Survival Mode', tip: "Your lawn is stressed. Water deeply but less frequently. Mow high (4+ inches). Don't panic about brown spots — summer dormancy is normal for St. Augustine during extreme heat." },
    7: { title: 'Late Summer Fungus Watch', tip: "Large patch fungus starts showing up when night temps drop below 75°F. Watch for circular brown patches. If you spot one, text us a photo — early treatment is key." },
    8: { title: 'Post-Storm Checklist', tip: "After any tropical system: check for standing water (mosquito breeding), inspect bait stations, photograph any tree/landscape damage. We'll do a full property check on your next visit." },
    9: { title: 'Fall Recovery Time', tip: "October is the best month to start a lawn program in SWFL. Summer stress is fading, growth is steady, and pre-emergent goes down before winter weeds arrive. If you know a neighbor thinking about it, now's the time." },
    10: { title: 'Holiday Hosting Prep', tip: "Guests coming for Thanksgiving? Book a one-time pest treatment now if you're not on a quarterly plan. Nobody wants to explain the palmetto bug to the in-laws." },
    11: { title: 'Year-End Lawn Review', tip: "December is a great time to walk your property with fresh eyes. Note any bare spots, drainage issues, or areas that struggled this year. Share them with your tech — they'll build it into your spring plan." },
  };

  const tip = TIPS[month] || TIPS[0];
  res.json({ ...tip, month: new Date().toLocaleString('en-US', { month: 'long', timeZone: 'America/New_York' }) });
});

// =========================================================================
// GET /api/feed/faq — Static FAQ data
// =========================================================================
router.get('/faq', async (req, res) => {
  res.json({ categories: FAQ_DATA });
});

const FAQ_DATA = [
  {
    category: 'Pest Control', icon: '🐜',
    questions: [
      { q: 'Is it safe for my pets after you spray?', a: 'Keep pets and kids off treated areas until everything is completely dry — drying time depends on the products and the weather that day, and your technician will tell you what to expect for your visit. We use targeted, EPA-registered products applied by licensed technicians. If you have concerns about a specific product, just ask your tech.' },
      { q: 'How long should I stay off the lawn after treatment?', a: 'Stay off until the treatment is completely dry. Drying time varies with the product and the weather, so your technician will let you know what to expect — and we\'ll always tell you if a specific treatment needs longer.' },
      { q: 'Do I need to be home when you come?', a: 'Nope. Most of our services are exterior-only. If we need interior access, we\'ll coordinate with you ahead of time. Just make sure gates are unlocked and pets are secured.' },
      { q: 'What if I see bugs between visits?', a: 'Text us a photo! Some activity between quarterly treatments is normal — especially after heavy rain. If it\'s unusual, we\'ll come back at no extra charge. That\'s the Waves guarantee.' },
      { q: 'What\'s the difference between German and American roaches?', a: 'German roaches are small (half inch), light brown, and live INSIDE — kitchens and bathrooms. They\'re a sanitation issue. American roaches (palmetto bugs) are big, dark, and mostly outdoor creatures that wander inside. Different bugs, different treatments.' },
      { q: 'Are your products safe for kids?', a: 'We use targeted applications in specific areas — we\'re not blanketing your yard. All our products are EPA-registered and applied according to label directions by licensed professionals, and we\'ll tell you when treated areas are completely dry and ready to use again. Ask your tech about anything specific.' },
    ],
  },
  {
    category: 'Lawn Care', icon: '🌱',
    questions: [
      { q: 'Why does my St. Augustine have brown patches?', a: 'Usually one of three things: large patch fungus (circular patches, cool/wet weather), chinch bugs (sunny edges, hot/dry weather), or drought stress. Text us a photo and we can usually diagnose it from that.' },
      { q: 'How much should I water my lawn in summer?', a: `Water when the grass shows ${WATERING_COPY.wiltSigns} — then put down ½ to ¾ inch on an allowed watering day, early in the morning. In the rainy season that is often no sprinkler water at all.` },
      { q: 'What\'s thatch and why does it matter?', a: 'Thatch is the layer of dead grass between the soil and the green blades. Under half an inch is fine. Over that, water and nutrients can\'t reach the roots, and pests love hiding in it. We measure it at every lawn visit.' },
      { q: 'Why can\'t you fertilize in summer?', a: 'Sarasota and Manatee counties ban nitrogen fertilizer from June 1 to September 30 to protect waterways. Your Waves lawn program automatically switches to iron, micronutrients, and targeted weed control during these months.' },
      { q: 'When will I see results from the lawn program?', a: 'Most customers see noticeable improvement in 60-90 days. Full transformation takes 6-12 months depending on starting condition. We track your progress with lawn health scores so you can see the numbers improve.' },
      { q: 'Should I mow before or after your visit?', a: 'Either works, but if you can wait 24-48 hours after we treat, that gives products time to absorb. Don\'t stress about it though — our products are designed to work with normal mowing schedules.' },
    ],
  },
  {
    category: 'Mosquitoes', icon: '🦟',
    questions: [
      { q: 'How long does the mosquito barrier last?', a: 'Our barrier treatment lasts 21-30 days depending on weather. Heavy rain can reduce effectiveness, which is why monthly treatments during peak season (April-October) are key.' },
      { q: 'Will the treatment kill butterflies and bees?', a: 'We apply to resting areas where mosquitoes hide — undersides of leaves, fence lines, shrub beds. We avoid blooming flowers. The products we use are targeted and break down quickly in sunlight.' },
      { q: 'What can I do between treatments to reduce mosquitoes?', a: 'Empty any standing water weekly — saucers, bird baths, gutters, that random bucket. Mosquitoes can breed in a bottle cap of water. Also keep your grass mowed — tall grass harbors mosquitoes.' },
    ],
  },
  {
    category: 'Termites', icon: '🐜',
    questions: [
      { q: 'How do I know if I have termites?', a: 'Look for: mud tubes on your foundation, hollow-sounding wood, discarded wings near windows, or tiny pellets (drywood frass). If you see any of these, call us immediately — early detection saves thousands.' },
      { q: 'What are those flying bugs near my windows in spring?', a: 'Probably termite swarmers. They come out February through May in SWFL, usually after rain. They\'re attracted to light. Wings fall off quickly. If you see them, we need to inspect your property.' },
      { q: 'How often should bait stations be checked?', a: 'On our yearly plan we check every station we can reach once a year, with a quick look during your regular pest visits if you have them. If your plan is quarterly, we check every three months. While termites are feeding, we come back in 60 to 90 days. We use Trelona stations.' },
      { q: 'Do I need a WDO inspection to sell my house?', a: 'In Florida, the buyer\'s lender almost always requires a WDO (Wood Destroying Organism) inspection. We can do this — it\'s a separate service from ongoing monitoring. Reports are good for one year.' },
    ],
  },
  {
    category: 'Billing & Service', icon: '💳',
    questions: [
      { q: 'How does WaveGuard bundling save me money?', a: 'The more services you bundle, the bigger the discount: Bronze (1 service) = no discount, Silver (2 services) = 10% off, Gold (3) = 15% off, Platinum (4+) = 20% off everything. The discount applies to ALL your recurring services, not just the new one.' },
      { q: 'Can I pause my service?', a: 'Yes — life happens. Text us and we can pause for up to 60 days. Just know that pest and lawn issues don\'t pause, so you may need a restart treatment when you come back.' },
      { q: 'What\'s your cancellation policy?', a: 'No contracts, no cancellation fees. We earn your business every month. If you want to cancel, just text us. We\'ll ask why (feedback helps us improve), but we won\'t make it difficult.' },
    ],
  },
];

// =========================================================================
// GET /api/feed/weather — Local weather + pest pressure
// =========================================================================
router.get('/weather', async (req, res, next) => {
  try {
    const place = resolveWeatherLocation(req.property, req.customer);
    const cacheKey = `weather:${place.slug}`;
    const now = Date.now();
    if (cache[cacheKey] && (now - cache[cacheKey].ts) < CACHE_TTL) {
      return res.json(cache[cacheKey].data);
    }

    // The website forecast for the same place owns the mosquito number, so
    // the portal tile and the public widget can never disagree.
    const mosquitoPromise = loadMosquitoPressure(place);

    const periods = (await fetchNwsPeriods(place).catch(() => null)) || (await fetchOpenMeteoPeriods(place));
    if (!periods) return res.json(buildFallbackWeather(place, await mosquitoPromise));

    // Pick by isDaytime, not by index: after dark periods[0] is tonight and
    // periods[1] is tomorrow's daytime, whose high must not read as "Tonight".
    const current = periods[0] || {};
    const nowIsDay = current.isDaytime !== false;
    const tonight = nowIsDay ? (periods.find((p) => p.isDaytime === false) || {}) : current;

    const temp = current.temperature || 85;
    const humidity = current.relativeHumidity?.value || 70;
    const wind = current.windSpeed || '5 mph';
    const shortForecast = current.shortForecast || 'Partly Cloudy';
    // nightLow: the Open-Meteo backup's overnight minimum, kept apart from its
    // current reading (an NWS night period's temperature already is the low).
    const nightTemp = tonight.nightLow || tonight.temperature || 72;

    const result = {
      location: place.label,
      temp, nightTemp, humidity, wind,
      forecast: shortForecast,
      detailedForecast: current.detailedForecast || '',
      isDaytime: nowIsDay,
      pestPressure: {
        mosquito: (await mosquitoPromise) || seasonalMosquito(),
        fungus: calcFungusPressure(temp, humidity, nightTemp),
        chinch: calcChinchPressure(temp, humidity),
      },
      irrigationRecommendation: calcIrrigation(temp, shortForecast, humidity),
      updatedAt: new Date().toISOString(),
    };

    cache[cacheKey] = { data: result, ts: now };
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// GET /api/feed/yard — "Your yard this month" card (always on)
// =========================================================================
// The place is resolved exactly as /weather resolves it, so the card's city,
// its weather box and its household-pest list always name the same location.
// Not cached here: it is per-customer (plan, grass, last visit).
function sanitizeYardCardForRequest(card, req) {
  if (!isContactIdentity(req) || !card?.lastLawnVisit) return card;
  return { ...card, lastLawnVisit: { ...card.lastLawnVisit, reportUrl: null } };
}

router.get('/yard', async (req, res, next) => {
  try {
    const place = resolveWeatherLocation(req.property, req.customer);
    // A failed scope lookup is an error, never an unscoped read: the client
    // falls back to the Local Conditions card rather than show another
    // property's visit or grass under this property's heading.
    const scope = await sessionRecordScope(req);
    const card = sanitizeYardCardForRequest(await buildYardCard({ customerId: req.customerId, place, scope }), req);
    // Echo the house this read resolved to (fallbacks included), like every
    // other property-scoped portal read, so the client can withhold the card
    // when it differs from the house the tab shows (scopeEchoMismatch).
    res.json({
      available: true,
      ...card,
      propertyScope: isContactIdentity(req) ? CONTACT_PROPERTY_SCOPE_ECHO : resolvedScopePayload(scope),
    });
  } catch (err) { next(err); }
});

// The curated forecast location the logged-in customer's weather is read for.
// Selected property first (multi-property accounts), then the customer row:
// city name against the curated list, then the zip prefix. Nothing resolving
// falls back to Lakewood Ranch, and the response says so via `location`.
const WEATHER_FALLBACK_LOCATION = BY_SLUG.get('lakewood-ranch-fl');

function normalizeCity(city) {
  return String(city || '').trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ');
}

function resolveWeatherLocation(...sources) {
  for (const src of sources) {
    if (!src) continue;
    const city = normalizeCity(src.city);
    if (city) {
      const byCity = LOCATIONS.find((l) => normalizeCity(l.label.replace(/, FL$/, '')) === city);
      if (byCity) return byCity;
    }
    const byZip = resolveZip(src.zip);
    if (byZip) return byZip;
  }
  return WEATHER_FALLBACK_LOCATION;
}

// One deadline for the whole NWS read (both requests and their bodies): a
// connection that stalls must end, or the Open-Meteo backup never runs.
const NWS_DEADLINE_MS = 5000;
async function fetchNwsPeriods(place) {
  const signal = AbortSignal.timeout(NWS_DEADLINE_MS);
  const headers = { 'User-Agent': 'WavesCustomerPortal/1.0 (waves@wavespestcontrol.com)' };
  const pointRes = await fetch(`https://api.weather.gov/points/${place.lat},${place.lng}`, { headers, signal });
  if (!pointRes.ok) return null;
  const forecastUrl = (await pointRes.json()).properties?.forecast;
  if (!forecastUrl) return null;
  const forecastRes = await fetch(forecastUrl, { headers, signal });
  if (!forecastRes.ok) return null;
  // An empty or missing list is no answer: null sends the route to the backup.
  const periods = (await forecastRes.json()).properties?.periods;
  return Array.isArray(periods) && periods.length ? periods : null;
}

// NWS backup (owner 2026-10-08): current conditions from the shared
// property-forecast client, shaped as the two NWS periods the tile reads
// (now, and tonight's low), so a customer sees real numbers through an NWS
// outage, not the seasonal defaults. Null when Open-Meteo cannot answer.
async function fetchOpenMeteoPeriods(place) {
  const { fetchPropertyForecast, weatherCodeLabel } = require('../services/service-report/application-conditions');
  const etHour = (at) => etParts(new Date(at)).hour;
  const isNight = (at) => etHour(at) >= 18 || etHour(at) < 6;
  // After dark the window starts at the 6 PM that began this night, so the
  // low also counts the night hours already past (a 2 AM minimum read at
  // 5 AM). By day it starts now and reaches tonight.
  const nowDate = new Date(Date.now());
  const nightStart = parseETDateTime(`${etDateString(etHour(nowDate) < 6 ? addETDays(nowDate, -1) : nowDate)}T18:00`);
  const from = isNight(nowDate) ? nightStart : undefined;
  const forecast = await fetchPropertyForecast({ latitude: place.lat, longitude: place.lng, from }).catch(() => null);
  const now = forecast?.status === 'ok' ? forecast.current : null;
  if (!now || !Number.isFinite(now.temperature_f)) return null;
  // Tonight = the first unbroken run of night hours (6 PM-6 AM ET) from now.
  // The window is 24 h, so after dark it also reaches tomorrow evening:
  // those hours belong to the next night.
  const nightTemps = [];
  let inNight = false;
  for (const h of forecast.hourly) {
    if (isNight(h.at)) {
      inNight = true;
      if (Number.isFinite(h.temperature_f)) nightTemps.push(h.temperature_f);
    } else if (inNight) break;
  }
  const round = (v) => (Number.isFinite(v) ? Math.round(v) : undefined);
  const nightLow = nightTemps.length ? Math.round(Math.min(...nightTemps)) : undefined;
  return [
    {
      isDaytime: !isNight(now.at),
      // After dark this period is also "tonight": its low must not be the
      // current reading.
      nightLow,
      temperature: round(now.temperature_f),
      relativeHumidity: { value: round(now.humidity_pct) },
      windSpeed: Number.isFinite(now.wind_mph) ? `${Math.round(now.wind_mph)} mph` : undefined,
      shortForecast: weatherCodeLabel(now.weather_code) || undefined,
      detailedForecast: '',
    },
    { isDaytime: false, temperature: nightLow },
  ];
}

const PRESSURE_COLORS = { HIGH: '#E53935', MODERATE: '#FF9800', LOW: '#4CAF50' };

// The pest-forecast model's 5 levels onto the tile's 3.
function portalPressureLevel(level) {
  if (level === 'high') return 'HIGH';
  if (level === 'elevated' || level === 'moderate') return 'MODERATE';
  return 'LOW';
}

// Mosquito pressure from the same service as GET /api/public/pest-forecast.
// null when that forecast is unavailable (callers show a seasonal read).
async function loadMosquitoPressure(place) {
  try {
    const forecast = await getForecast({ location: place.slug });
    const m = (forecast.pests || []).find((p) => p.key === 'mosquitoes');
    if (!m) return null;
    const level = portalPressureLevel(m.level);
    return { level, color: PRESSURE_COLORS[level], advice: m.note, score10: m.score10, forecastLevel: m.level };
  } catch (err) {
    logger.warn(`[feed] mosquito forecast unavailable for ${place.slug}: ${err.message}`);
    return null;
  }
}

function seasonalMosquito() {
  const month = new Date().getMonth();
  return month >= 5 && month <= 9
    ? { level: 'HIGH', color: '#E53935', advice: 'Peak mosquito season' }
    : { level: 'MODERATE', color: '#FF9800', advice: 'Moderate activity' };
}

function calcFungusPressure(temp, humidity, nightTemp) {
  let score = 0;
  if (temp >= 65 && temp <= 80) score += 2;
  if (nightTemp >= 60 && nightTemp <= 75) score += 2;
  if (humidity >= 75) score += 3; else if (humidity >= 60) score += 1;
  if (score >= 5) return { level: 'HIGH', color: '#E53935', advice: 'High fungus risk — avoid evening irrigation, watch for brown patches' };
  if (score >= 3) return { level: 'MODERATE', color: '#FF9800', advice: 'Moderate fungus risk — water only in early morning' };
  return { level: 'LOW', color: '#4CAF50', advice: 'Low fungus pressure — conditions are favorable for healthy turf' };
}

function calcChinchPressure(temp, humidity) {
  let score = 0;
  if (temp >= 90) score += 3; else if (temp >= 80) score += 2;
  if (humidity < 60) score += 2;
  if (score >= 4) return { level: 'HIGH', color: '#E53935', advice: 'Peak chinch bug season — watch sunny spots for yellowing edges' };
  if (score >= 2) return { level: 'MODERATE', color: '#FF9800', advice: 'Monitor sunny lawn edges for early chinch bug signs' };
  return { level: 'LOW', color: '#4CAF50', advice: 'Low chinch bug risk this period' };
}

// No current client reads irrigationRecommendation (the Local Conditions tile is gone, owner 2026-10-09). The field
// stays in the response for portal pages and app sessions still running the older bundle, which would print
// 0 inches without it. Remove it, with this function, in a later release.
function calcIrrigation(temp, forecast, humidity) {
  if (/rain|storm|shower/i.test(forecast)) return { inches: '0.00', note: 'Rain expected — skip irrigation today' };
  if (temp >= 90 && humidity < 60) return { inches: '0.75', note: 'Hot and dry — water deeply in early morning' };
  if (temp >= 85) return { inches: '0.50', note: 'Warm day — standard watering, early morning only' };
  if (temp >= 75) return { inches: '0.35', note: 'Mild conditions — light watering if needed' };
  return { inches: '0.25', note: 'Cool day — reduce irrigation to prevent overwatering' };
}

function buildFallbackWeather(place = WEATHER_FALLBACK_LOCATION, mosquito = null) {
  const month = new Date().getMonth();
  const isSummer = month >= 5 && month <= 9;
  return {
    location: place.label, temp: isSummer ? 89 : 78, nightTemp: isSummer ? 75 : 62,
    humidity: isSummer ? 80 : 60, wind: '8 mph',
    forecast: isSummer ? 'Scattered Thunderstorms' : 'Partly Sunny',
    detailedForecast: '', isDaytime: true,
    pestPressure: {
      mosquito: mosquito || seasonalMosquito(),
      fungus: { level: 'MODERATE', color: '#FF9800', advice: 'Monitor for large patch' },
      chinch: isSummer ? { level: 'HIGH', color: '#E53935', advice: 'Watch sunny spots' } : { level: 'LOW', color: '#4CAF50', advice: 'Low risk' },
    },
    irrigationRecommendation: isSummer ? { inches: '0.50', note: 'Standard summer watering' } : { inches: '0.35', note: 'Mild conditions' },
    updatedAt: new Date().toISOString(),
  };
}

module.exports = router;
