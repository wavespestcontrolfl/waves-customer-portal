const fs = require('fs');
const path = require('path');
const dns = require('dns');
const https = require('https');
const net = require('net');
const { estimateProductDocsLive } = require('../config/feature-gates');
const { inferEstimateServiceLines, SERVICE_LINE_LABELS } = require('./estimate-service-lines');
const { matchServiceProtocol } = require('./protocol-matcher');
const protocols = require('../config/protocols.json');

const MAX_PRODUCT_DOCS = 4;
const MAX_SINGLE_DOC_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_DOC_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;
const FETCH_TIMEOUT_MS = 10000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_LABEL_PATH_RE = /^\/labels\/([A-Za-z0-9._-]+\.pdf)$/;
const DOC_TYPES = new Set(['label', 'sds']);
const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain']);

const DEFAULT_LOCAL_LABELS_DIRS = [
  path.resolve(__dirname, '../../client/public/labels'),
  path.resolve(__dirname, '../../client/dist/labels'),
];

const V4_BLOCKED_CIDRS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].map(([base, bits]) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return { base: (ipv4ToInt(base) & mask) >>> 0, mask };
});

function ipv4ToInt(ip) {
  const octets = String(ip || '').split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3]) >>> 0;
}

function isGlobalIPv4(ip) {
  const num = ipv4ToInt(ip);
  if (num === null) return false;
  return !V4_BLOCKED_CIDRS.some(({ base, mask }) => ((num & mask) >>> 0) === base);
}

function expandIPv6(ip) {
  const clean = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!clean || clean.includes('.')) return null;
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 2 ? fill < 0 : left.length !== 8) return null;
  const parts = [...left, ...Array(fill).fill('0'), ...right];
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 16));
}

function isSpecialIPv62001(h) {
  if (h[0] !== 0x2001) return false;
  if (h[1] === 0x0000 || h[1] === 0x0db8) return true; // Teredo (2001::/32), Documentation (2001:db8::/32)
  if (h[1] === 0x0002 && h[2] === 0x0000) return true; // Benchmarking (2001:2::/48)
  return h[1] >= 0x0010 && h[1] <= 0x002f; // ORCHID / ORCHIDv2
}

function isGlobalIPv6(ip) {
  const h = expandIPv6(ip);
  if (!h || (h[0] & 0xe000) !== 0x2000) return false;
  if (h[0] === 0x2002) return false; // 6to4 (2002::/16)
  return !isSpecialIPv62001(h);
}

function isPrivateIp(ip) {
  const clean = String(ip || '').replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return !isGlobalIPv4(clean);
  if (version === 6) return !isGlobalIPv6(clean);
  return true;
}

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]);

function isPdfBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= PDF_MAGIC.length && PDF_MAGIC.equals(buf.subarray(0, PDF_MAGIC.length));
}

function parseEstimateJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeToken(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function addHintName(hints, rawName) {
  const norm = normalizeToken(rawName);
  if (norm && norm.length >= 3) hints.productNames.add(norm);
}

function collectPreSlabProductHints(data, hints) {
  const candidates = [
    data.preSlab?.product,
    data.preSlab?.productName,
    data.inputs?.preSlabProduct,
    data.engineResult?.preSlab?.product,
    data.engineResult?.preSlab?.productName,
  ];
  for (const item of candidates) {
    if (typeof item === 'string') addHintName(hints, item);
    if (item && typeof item === 'object') addHintName(hints, item.name || item.label);
  }
}

function collectLineItemHints(data, hints) {
  const lists = [
    data.engineResult?.lineItems,
    data.result?.lineItems,
    data.result?.oneTime?.items,
    data.result?.oneTime?.specItems,
    data.engineResult?.oneTime?.items,
    data.engineResult?.oneTime?.specItems,
    data.proposal?.lineItems,
    data.lineItems,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      for (const field of [item.product, item.productName, item.productLabel, item.productKey, item.chemical]) {
        addHintName(hints, field);
      }
    }
  }
}

function collectProtocolHintsForLine(lineLabel, hints) {
  try {
    const match = matchServiceProtocol(protocols, lineLabel);
    const visit = match?.matchedVisit;
    if (!visit) return;
    const defaults = Array.isArray(visit.completionDefaultProducts) ? visit.completionDefaultProducts : [];
    for (const prod of defaults) {
      addHintName(hints, typeof prod === 'string' ? prod : prod?.name);
    }
    const visitProducts = Array.isArray(visit.products) ? visit.products : [];
    for (const prod of visitProducts) {
      addHintName(hints, typeof prod === 'string' ? prod : prod?.name);
    }
  } catch {
    // Suggestion matching is strictly best-effort; never fail catalog listing.
  }
}

const SERVICE_KEY_TO_CATEGORIES = {
  pest: ['insecticide', 'bait', 'pest', 'general_pest'],
  commercial_pest: ['insecticide', 'bait', 'pest', 'general_pest'],
  lawn: ['herbicide', 'fertilizer', 'fungicide', 'insecticide', 'turf', 'lawn'],
  commercial_lawn: ['herbicide', 'fertilizer', 'fungicide', 'insecticide', 'turf', 'lawn'],
  tree_shrub: ['fertilizer', 'insecticide', 'fungicide', 'tree_shrub', 'ornamental'],
  bed_weed_control: ['herbicide'],
  commercial_tree_shrub: ['fertilizer', 'insecticide', 'fungicide', 'tree_shrub', 'ornamental'],
  palm_injection: ['fertilizer', 'insecticide', 'fungicide', 'tree_shrub'],
  mosquito: ['insecticide', 'mosquito'],
  commercial_mosquito: ['insecticide', 'mosquito'],
  termite: ['termiticide', 'termite'],
  commercial_termite_bait: ['termiticide', 'termite', 'bait'],
  rodent: ['rodenticide', 'rodent', 'bait'],
  commercial_rodent_bait: ['rodenticide', 'rodent', 'bait'],
};

const LABEL_CATEGORY_KEYWORDS = [
  ['termite', 'termite'],
  ['pre slab', 'termite'],
  ['lawn', 'lawn'],
  ['turf', 'lawn'],
  ['tree', 'tree_shrub'],
  ['shrub', 'tree_shrub'],
  ['mosquito', 'mosquito'],
  ['rodent', 'rodent'],
  ['pest', 'pest'],
];

function collectLabelCategories(labels, hints) {
  for (const label of labels) {
    const normLabel = normalizeToken(label);
    for (const [needle, key] of LABEL_CATEGORY_KEYWORDS) {
      if (!normLabel.includes(needle)) continue;
      for (const cat of SERVICE_KEY_TO_CATEGORIES[key] || []) hints.categories.add(cat);
    }
  }
}

function inferredServiceInfo(estimate) {
  let lines = [];
  try {
    lines = inferEstimateServiceLines(estimate) || [];
  } catch {
    lines = [];
  }
  const labels = [];
  const keys = [];
  for (const entry of lines) {
    if (typeof entry === 'string' && entry) labels.push(entry);
    else if (entry && typeof entry === 'object') {
      const label = entry.summaryLabel || entry.label || SERVICE_LINE_LABELS[entry.key];
      if (label) labels.push(label);
      if (entry.key && entry.key !== 'unknown') keys.push(entry.key);
    }
  }
  return { labels, keys };
}

function collectEstimateHints(estimate) {
  const hints = { productNames: new Set(), categories: new Set() };
  if (!estimate || typeof estimate !== 'object') return hints;
  const data = parseEstimateJson(estimate.estimate_data);
  collectPreSlabProductHints(data, hints);
  collectLineItemHints(data, hints);
  const inferred = inferredServiceInfo(estimate);
  const labels = new Set([...inferred.labels, estimate.service_interest].filter(Boolean));
  for (const label of labels) collectProtocolHintsForLine(String(label), hints);
  const keys = [...inferred.keys, ...(Array.isArray(estimate.serviceKeys) ? estimate.serviceKeys : [])];
  for (const key of keys) {
    for (const cat of SERVICE_KEY_TO_CATEGORIES[key] || []) hints.categories.add(cat);
  }
  collectLabelCategories(labels, hints);
  return hints;
}

function isProductSuggested(row, hints) {
  const normProduct = normalizeToken(row?.name);
  if (!normProduct) return false;
  for (const hinted of hints.productNames) {
    if (normProduct.includes(hinted) || hinted.includes(normProduct)) return true;
  }
  const normCategory = normalizeToken(row?.category).replace(/\s+/g, '_');
  return Boolean(normCategory && hints.categories.has(normCategory));
}

function isSupportedDocSource(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return false;
  if (LOCAL_LABEL_PATH_RE.test(value)) return true;
  return validateRemoteUrl(value).ok;
}

function validateRemoteUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, error: 'Document URL is not a valid URL.' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'Document URL must use HTTPS.' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Document URL must not embed credentials.' };
  }
  if (url.port && url.port !== '443') {
    return { ok: false, error: 'Document URL uses an unsupported port.' };
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    return { ok: false, error: 'Document host is not allowed.' };
  }
  if (net.isIP(hostname) && isPrivateIp(hostname)) {
    return { ok: false, error: 'Private IP literal is not allowed.' };
  }
  return { ok: true, url, hostname };
}

async function listCatalogProductDocs(db, estimate) {
  if (!estimateProductDocsLive()) {
    return { enabled: false, maxDocs: MAX_PRODUCT_DOCS, products: [] };
  }
  const rows = await db('products_catalog')
    .where({ active: true })
    .where((q) => {
      q.whereNotNull('label_url').orWhereNotNull('sds_url');
    })
    .orderBy('name', 'asc')
    .select('id', 'name', 'category', 'active_ingredient', 'epa_reg_number', 'label_url', 'sds_url');

  const hints = collectEstimateHints(estimate);
  const products = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const hasLabel = isSupportedDocSource(row.label_url);
    const hasSds = isSupportedDocSource(row.sds_url);
    if (!hasLabel && !hasSds) continue;
    products.push({
      id: row.id,
      name: row.name,
      category: row.category || null,
      activeIngredient: row.active_ingredient || null,
      epaRegNumber: row.epa_reg_number || null,
      hasLabel,
      hasSds,
      suggested: isProductSuggested(row, hints),
    });
  }
  products.sort((a, b) => Number(b.suggested) - Number(a.suggested) || String(a.name).localeCompare(String(b.name)));
  return { enabled: true, maxDocs: MAX_PRODUCT_DOCS, products };
}

function invalidSelection(error) {
  return { ok: false, code: 'INVALID_PRODUCT_DOCS', error };
}

function parseSelectionShapes(rawSelection) {
  if (rawSelection == null) return { ok: true, entries: [] };
  if (!Array.isArray(rawSelection)) return invalidSelection('productDocs must be an array.');
  if (rawSelection.length === 0) return { ok: true, entries: [] };
  if (rawSelection.length > MAX_PRODUCT_DOCS) {
    return invalidSelection(`Select at most ${MAX_PRODUCT_DOCS} product documents per email.`);
  }
  const seen = new Set();
  const entries = [];
  for (const item of rawSelection) {
    if (!item || typeof item !== 'object') return invalidSelection('Each productDocs item must be an object.');
    const productId = String(item.productId || '').trim();
    const docType = String(item.docType || '').trim().toLowerCase();
    if (!UUID_RE.test(productId)) return invalidSelection('Each selected product must have a valid productId.');
    if (!DOC_TYPES.has(docType)) return invalidSelection('Each selected document type must be label or sds.');
    const key = `${productId.toLowerCase()}:${docType}`;
    if (seen.has(key)) return invalidSelection('Duplicate product document selection.');
    seen.add(key);
    entries.push({ productId, docType });
  }
  return { ok: true, entries };
}

async function validateProductDocsSelection(db, rawSelection) {
  const parsed = parseSelectionShapes(rawSelection);
  if (!parsed.ok) return parsed;
  if (parsed.entries.length === 0) return { ok: true, items: [] };

  const productIds = Array.from(new Set(parsed.entries.map((entry) => entry.productId)));
  const rows = await db('products_catalog')
    .whereIn('id', productIds)
    .where({ active: true })
    .select('id', 'name', 'label_url', 'sds_url');

  const byId = new Map((Array.isArray(rows) ? rows : []).map((row) => [String(row.id).toLowerCase(), row]));
  const items = [];
  for (const entry of parsed.entries) {
    const row = byId.get(entry.productId.toLowerCase());
    if (!row) return invalidSelection(`Selected product ${entry.productId} is unavailable or inactive.`);
    const url = String(entry.docType === 'sds' ? (row.sds_url || '') : (row.label_url || '')).trim();
    if (!url) {
      return invalidSelection(`${row.name} does not have an attached ${entry.docType.toUpperCase()} document.`);
    }
    if (!isSupportedDocSource(url)) {
      return invalidSelection(`${row.name} ${entry.docType.toUpperCase()} uses an unsupported URL.`);
    }
    items.push({ productId: row.id, docType: entry.docType, name: row.name, url });
  }
  return { ok: true, items };
}

async function resolveAndPinHost(hostname, lookupImpl, deadlineMs) {
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error(`Blocked private IP literal (${hostname}).`);
    return { address: hostname, family: net.isIP(hostname) };
  }
  const remainingMs = typeof deadlineMs === 'number' ? deadlineMs - Date.now() : FETCH_TIMEOUT_MS;
  if (remainingMs <= 0) throw new Error('Product document fetch exceeded total timeout deadline.');
  const lookupFn = lookupImpl || ((host, opts) => dns.promises.lookup(host, opts));
  let timer;
  const raw = await Promise.race([
    Promise.resolve(lookupFn(hostname, { all: true })),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Product document fetch exceeded total timeout deadline.')), remainingMs);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
  const results = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (!results.length || results.some((r) => !r?.address || isPrivateIp(r.address))) {
    throw new Error(`Host resolved to a private or empty address (${hostname}).`);
  }
  const first = results[0];
  return { address: first.address, family: first.family || net.isIP(first.address) || 4 };
}

function requestRemoteOnce(urlObj, hostname, pinned, { requestImpl, maxBytes, deadlineMs }) {
  const reqFn = requestImpl || https.request;
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return Promise.reject(new Error('Product document fetch exceeded total timeout deadline.'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes = null;
    const finish = (cb) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      cb();
    };
    const fail = (err) => finish(() => reject(err));
    const req = reqFn(urlObj, {
      method: 'GET',
      agent: false,
      timeout: remainingMs,
      servername: hostname,
      headers: {
        Accept: 'application/pdf,*/*;q=0.8',
        'User-Agent': 'WavesPestControl-EstimateDocs/1.0',
      },
      lookup: (_host, opts, cb) => (opts && opts.all
        ? cb(null, [{ address: pinned.address, family: pinned.family }])
        : cb(null, pinned.address, pinned.family)),
    }, (res) => {
      activeRes = res;
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400) {
        const location = res.headers?.location || null;
        res.destroy();
        finish(() => resolve({ statusCode: status, redirectLocation: location, buffer: null }));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bufChunk.length;
        if (total > maxBytes) {
          res.destroy();
          req.destroy();
          fail(new Error('Product document exceeded maximum allowed PDF size.'));
          return;
        }
        chunks.push(bufChunk);
      });
      res.on('end', () => finish(() => resolve({ statusCode: status, redirectLocation: null, buffer: Buffer.concat(chunks) })));
      res.on('error', fail);
    });
    const deadlineTimer = setTimeout(() => {
      const err = new Error('Product document fetch exceeded total timeout deadline.');
      if (activeRes) activeRes.destroy();
      req.destroy(err);
      fail(err);
    }, remainingMs);
    if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
    req.on('timeout', () => req.destroy(new Error('Product document fetch timed out.')));
    req.on('error', fail);
    req.end();
  });
}

async function fetchRemotePdf(rawUrl, { requestImpl, lookupImpl, maxBytes = MAX_SINGLE_DOC_BYTES, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const deadlineMs = Date.now() + timeoutMs;
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    if (Date.now() >= deadlineMs) throw new Error('Product document fetch exceeded total timeout deadline.');
    const check = validateRemoteUrl(currentUrl);
    if (!check.ok) throw new Error(check.error);
    const pinned = await resolveAndPinHost(check.hostname, lookupImpl, deadlineMs);
    const response = await requestRemoteOnce(check.url, check.hostname, pinned, { requestImpl, maxBytes, deadlineMs });
    if (response.redirectLocation) {
      if (hop === MAX_REDIRECT_HOPS) throw new Error('Product document exceeded maximum redirect hops.');
      currentUrl = new URL(response.redirectLocation, check.url).toString();
      continue;
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`Product document request returned HTTP ${response.statusCode}.`);
    }
    if (!isPdfBuffer(response.buffer)) {
      throw new Error('Downloaded product document is not a valid PDF file.');
    }
    return response.buffer;
  }
  throw new Error('Product document exceeded maximum redirect hops.');
}

function readLocalLabelPdf(localPath, localLabelsDirs = DEFAULT_LOCAL_LABELS_DIRS) {
  const match = LOCAL_LABEL_PATH_RE.exec(String(localPath || '').trim());
  if (!match) throw new Error('Invalid local label path.');
  const filename = match[1];
  for (const dir of Array.isArray(localLabelsDirs) ? localLabelsDirs : DEFAULT_LOCAL_LABELS_DIRS) {
    let dirReal;
    try {
      dirReal = fs.realpathSync(dir);
    } catch {
      continue;
    }
    const candidate = path.resolve(dirReal, filename);
    if (!fs.existsSync(candidate)) continue;
    const fileReal = fs.realpathSync(candidate);
    if (!fileReal.startsWith(`${dirReal}${path.sep}`)) {
      throw new Error('Local label path escapes allowed directory.');
    }
    const stat = fs.statSync(fileReal);
    if (stat.size > MAX_SINGLE_DOC_BYTES) {
      throw new Error('Local label PDF exceeds maximum single-document size.');
    }
    const buffer = fs.readFileSync(fileReal);
    if (!isPdfBuffer(buffer)) {
      throw new Error('Local label file is not a valid PDF.');
    }
    return buffer;
  }
  throw new Error(`Local label file not found: ${filename}`);
}

/** One catalog document's PDF bytes: our own file, or the maker's over HTTPS with private addresses refused. Throws when it cannot. */
async function readProductDocument(url, { localLabelsDirs, ...options } = {}) {
  return LOCAL_LABEL_PATH_RE.test(url) ? readLocalLabelPdf(url, localLabelsDirs) : fetchRemotePdf(url, options);
}

function sanitizeDocFilename(productName, docType, usedFilenames) {
  const slug = String(productName || '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'Product';
  const suffix = docType === 'sds' ? 'SDS' : 'Label';
  let candidate = `${slug}-${suffix}.pdf`;
  let counter = 2;
  while (usedFilenames.has(candidate.toLowerCase())) {
    candidate = `${slug}-${suffix}-${counter}.pdf`;
    counter += 1;
  }
  usedFilenames.add(candidate.toLowerCase());
  return candidate;
}

async function fetchProductDocAttachments(db, selection, { requestImpl, lookupImpl, localLabelsDirs } = {}) {
  const validated = await validateProductDocsSelection(db, selection);
  if (!validated.ok) throw new Error(validated.error);
  if (!validated.items.length) return { attachments: [], summary: [] };

  const usedFilenames = new Set();
  const attachments = [];
  const summary = [];
  let cumulativeBytes = 0;

  for (const item of validated.items) {
    const remainingBudget = MAX_TOTAL_DOC_BYTES - cumulativeBytes;
    const maxBytes = Math.min(MAX_SINGLE_DOC_BYTES, remainingBudget);
    if (maxBytes <= 0) {
      throw new Error('Selected product documents exceed the 15 MB email size limit.');
    }
    const buffer = await readProductDocument(item.url, { requestImpl, lookupImpl, localLabelsDirs, maxBytes });

    if (buffer.length > MAX_SINGLE_DOC_BYTES || cumulativeBytes + buffer.length > MAX_TOTAL_DOC_BYTES) {
      throw new Error('Selected product documents exceed email attachment size limits.');
    }
    cumulativeBytes += buffer.length;
    const filename = sanitizeDocFilename(item.name, item.docType, usedFilenames);
    attachments.push({
      filename,
      content: buffer.toString('base64'),
      type: 'application/pdf',
      disposition: 'attachment',
    });
    summary.push({
      productId: item.productId,
      name: item.name,
      docType: item.docType,
      filename,
      bytes: buffer.length,
    });
  }
  return { attachments, summary };
}

module.exports = {
  MAX_PRODUCT_DOCS,
  MAX_SINGLE_DOC_BYTES,
  MAX_TOTAL_DOC_BYTES,
  MAX_REDIRECT_HOPS,
  FETCH_TIMEOUT_MS,
  listCatalogProductDocs,
  parseSelectionShapes,
  validateProductDocsSelection,
  fetchProductDocAttachments,
  readProductDocument,
  _private: {
    isGlobalIPv4,
    isGlobalIPv6,
    isPrivateIp,
    isPdfBuffer,
    validateRemoteUrl,
    isSupportedDocSource,
    resolveAndPinHost,
    fetchRemotePdf,
    readLocalLabelPdf,
    sanitizeDocFilename,
    collectEstimateHints,
    isProductSuggested,
  },
};
