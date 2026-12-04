/**
 * astro-corpus-loader.js — reads the Astro site's markdown/MDX content corpus
 * (from a local ASTRO_REPO_DIR checkout or from GitHub) and exposes hub-page
 * indexability/canonical checks shared by topic-targeting, citability backfill,
 * and autonomous-runner dedup.
 */

const fs = require('fs');
const path = require('path');
const GitHubClient = require('../content-astro/github-client');
const fm = require('../content-astro/frontmatter');

const ALLOWED_SITE_HOSTS = new Set(['www.wavespestcontrol.com', 'wavespestcontrol.com']);

function expandTemplatedSiteUrl(value) {
  return String(value || '').replace(/\{\{\s*siteUrl\s*\}\}/gi, 'https://www.wavespestcontrol.com');
}

function normalizeInternalUrl(value, { allowExternal = false } = {}) {
  const raw = expandTemplatedSiteUrl(String(value || '').trim());
  if (!raw || /[\u0000-\u001F\\]/.test(raw)) return null;

  let pathname;
  if (/^https?:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (!allowExternal && !ALLOWED_SITE_HOSTS.has(host)) return null;
    pathname = parsed.pathname;
  } else if (raw.startsWith('/') && !raw.startsWith('//')) {
    pathname = raw.replace(/[?#].*$/, '');
  } else {
    return null;
  }

  const clean = pathname
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
  if (!clean || !clean.startsWith('/')) return null;
  if (!/^\/[a-z0-9/_~.%+-]+$/.test(clean)) return null;
  return `${clean}/`;
}

function urlsEquivalent(a, b) {
  const left = normalizeInternalUrl(a);
  const right = normalizeInternalUrl(b);
  return Boolean(left && right && left === right);
}

/**
 * Pages whose frontmatter `domains` array names any non-hub spoke host render
 * on that spoke build rather than exclusively on the hub.
 */
function sourceRendersOffHub(frontmatterData = {}) {
  const domains = Array.isArray(frontmatterData.domains) ? frontmatterData.domains : [];
  return domains.some((entry) => {
    const host = String(entry || '').trim().toLowerCase().replace(/^www\./, '');
    return Boolean(host) && !ALLOWED_SITE_HOSTS.has(host);
  });
}

/**
 * Hub-rendered pages whose canonical points at an off-hub/spoke domain.
 */
function canonicalPointsOffHub(frontmatterData = {}) {
  for (const value of [frontmatterData.canonical, frontmatterData.canonical_url]) {
    const raw = String(value || '').trim();
    if (!/^https?:\/\//i.test(raw)) continue;
    try {
      if (!ALLOWED_SITE_HOSTS.has(new URL(raw).hostname.toLowerCase())) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function robotsNoindex(frontmatter = {}) {
  return String(frontmatter.robots || frontmatter.indexing || '').toLowerCase().includes('noindex')
    || frontmatter.noindex === true;
}

function eligibleLinkSource(page) {
  const data = fm.parse(String(page?.body || '')).data || {};
  return !sourceRendersOffHub(data) && !canonicalPointsOffHub(data) && !robotsNoindex(data);
}

/**
 * True when a frontmatter canonical names a DIFFERENT hub path than pageUrl.
 * Run after canonicalPointsOffHub().
 */
function sourceCanonicalMismatch(frontmatterData = {}, pageUrl) {
  if (!pageUrl) return false;
  const values = [frontmatterData.canonical, frontmatterData.canonical_url]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  if (!values.length) return false;
  for (const value of values) {
    if (normalizeInternalUrl(value)) return !urlsEquivalent(value, pageUrl);
  }
  return true;
}

function walkMarkdownFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkMarkdownFiles(full));
    } else if (entry.isFile() && /\.mdx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractFrontmatterSlug(body) {
  const m = String(body || '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  const slugLine = m[1].match(/^\s*slug\s*:\s*(.+?)\s*$/m);
  if (!slugLine) return null;
  let slug = slugLine[1].trim();
  if (slug.startsWith('"') || slug.startsWith("'")) {
    const q = slug[0];
    const end = slug.indexOf(q, 1);
    if (end !== -1) slug = slug.slice(1, end).trim();
  } else {
    slug = slug.replace(/\s+#.*$/, '').trim();
  }
  if (!slug) return null;
  if (!slug.startsWith('/')) slug = `/${slug}`;
  if (!slug.endsWith('/')) slug += '/';
  return slug;
}

function deriveUrlFromFile(collection, file, body = '') {
  const slug = extractFrontmatterSlug(body);
  if (slug) return slug;
  const base = file.replace(/\.mdx?$/, '');
  if (collection === 'blog') return `/blog/${base}/`;
  return `/${base}/`;
}

function deriveUrlFromSourceFile(file, body = '') {
  const normalized = String(file || '').split(path.sep).join('/');
  const m = normalized.match(/(?:^|\/)src\/content\/(blog|services|locations)\/(.+\.mdx?)$/);
  if (!m) return '';
  return deriveUrlFromFile(m[1], m[2], body);
}

async function listMarkdownFilesFromGitHub(root, ref = null) {
  const out = [];
  const entries = await GitHubClient.listDir(root, ref);
  for (const entry of entries || []) {
    if (entry.type === 'dir') {
      out.push(...await listMarkdownFilesFromGitHub(entry.path, ref));
    } else if (entry.type === 'file' && /\.mdx?$/.test(entry.name || entry.path || '')) {
      out.push({ path: entry.path });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function loadAstroCorpus(astroRoot, { collections = ['blog', 'services', 'locations'] } = {}) {
  const out = [];
  for (const c of collections) {
    const dir = path.join(astroRoot, 'src', 'content', c);
    if (!fs.existsSync(dir)) continue;
    for (const full of walkMarkdownFiles(dir)) {
      const file = path.relative(dir, full).split(path.sep).join('/');
      const body = fs.readFileSync(full, 'utf8');
      out.push({
        file: path.relative(astroRoot, full).split(path.sep).join('/'),
        body,
        url: deriveUrlFromFile(c, file, body),
      });
    }
  }
  return out;
}

async function loadAstroCorpusFromGitHub({ collections = ['blog', 'services', 'locations'], ref = null } = {}) {
  const out = [];
  for (const collection of collections) {
    const root = `src/content/${collection}`;
    const files = await listMarkdownFilesFromGitHub(root, ref);
    for (const file of files) {
      const loaded = await GitHubClient.getFile(file.path, ref);
      if (!loaded?.content) continue;
      out.push({
        file: loaded.path || file.path,
        body: loaded.content,
        url: deriveUrlFromSourceFile(loaded.path || file.path, loaded.content),
      });
    }
  }
  return out;
}

module.exports = {
  loadAstroCorpus,
  loadAstroCorpusFromGitHub,
  sourceRendersOffHub,
  canonicalPointsOffHub,
  robotsNoindex,
  eligibleLinkSource,
  sourceCanonicalMismatch,
  _internals: {
    ALLOWED_SITE_HOSTS,
    expandTemplatedSiteUrl,
    normalizeInternalUrl,
    urlsEquivalent,
    sourceRendersOffHub,
    canonicalPointsOffHub,
    robotsNoindex,
    eligibleLinkSource,
    sourceCanonicalMismatch,
    walkMarkdownFiles,
    extractFrontmatterSlug,
    deriveUrlFromFile,
    deriveUrlFromSourceFile,
    listMarkdownFilesFromGitHub,
  },
};
