/**
 * Waves Vision "Snap-to-ID" service for field technicians.
 *
 * Identifies a single field photo (pest, weed/lawn/plant, chemical label, or
 * gate keypad/access code) via the cross-provider vision policy
 * (`TEXT_POLICIES.techSnapId`: Gemini vision primary, Claude VISION fallback),
 * grounded in Waves' live `server/config/protocols.json`.
 *
 * Stateless by design: never stores photos to DB or S3, never reads or writes
 * customer records, and never sends customer messages.
 */
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('./llm/call');
const { evaluateEpaJugMatch } = require('./epa-jug-guard');

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
// 4 MB decoded is at most ceil(4 MB / 3) * 4 = 5,592,408 base64 chars.
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_NOTE_CHARS = 300;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const ALLOWED_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ALLOWED_CATEGORIES = new Set(['pest', 'weed_lawn', 'label', 'gate_code', 'unknown']);
const ALLOWED_CONFIDENCES = new Set(['high', 'medium', 'low']);

const PROTOCOL_KEYS = Object.freeze([
  'pest',
  'cockroach',
  'rodent',
  'termite',
  'mosquito',
  'flea',
  'bed_bug',
  'bee_wasp',
  'lawn',
  'tree_shrub',
  'palm_injection',
]);
const PROTOCOL_KEY_SET = new Set(PROTOCOL_KEYS);
const LAWN_GRASS_KEYS = Object.freeze(['st_augustine', 'bermuda', 'zoysia', 'bahia']);
const LAWN_GRASS_SET = new Set(LAWN_GRASS_KEYS);

const LABEL_REMINDER = 'Check the physical product label for exact rates, labeled sites, and PPE before mixing or applying.';

const SNAP_ID_MODE_LIST = Object.freeze([
  Object.freeze({
    id: 'auto',
    label: 'Auto',
    description: 'Auto-detect pest, weed/lawn, chemical label, or gate code',
  }),
  Object.freeze({
    id: 'pest',
    label: 'Pest',
    description: 'Pest, insect, rodent, or termite sign identification',
  }),
  Object.freeze({
    id: 'weed_lawn',
    label: 'Weed / Lawn',
    description: 'Weed, turf disease, or tree/shrub issue',
  }),
  Object.freeze({
    id: 'label',
    label: 'Label',
    description: 'Chemical / product label or EPA registration reader',
  }),
  Object.freeze({
    id: 'epa_jug',
    label: 'Check Jug',
    description: 'Check chemical jug EPA number against yard turf and service protocol before mixing',
  }),
  Object.freeze({
    id: 'gate_code',
    label: 'Gate Code',
    description: 'Gate keypad, lockbox, or access sign reader (read-only)',
  }),
]);

const SNAP_ID_MODES = Object.freeze(
  Object.fromEntries(SNAP_ID_MODE_LIST.map((m) => [m.id, m])),
);

const MODE_GUIDANCE = Object.freeze({
  auto: 'Auto-detect whether this photo shows a pest/rodent/termite sign, a weed/turf/tree/shrub issue, a chemical/product label, or a gate keypad/lockbox/access sign. Pick the matching category.',
  pest: 'Focus on identifying the pest, insect, spider, rodent sign, or termite/WDO sign. Set category to "pest" unless the photo clearly shows something else.',
  weed_lawn: 'Focus on identifying the turf weed, lawn disease/insect damage, grass type, or tree/shrub/palm issue in Southwest Florida. Set category to "weed_lawn" unless clearly unrelated.',
  label: 'Read the visible chemical or product label carefully. Put the product name, EPA Registration Number, active ingredient(s), signal word, and any clearly printed mix rates into extractedText. Never guess illegible text. Set category to "label".',
  epa_jug: 'Read the physical chemical jug label before mixing. Put the exact product name, EPA Registration Number, active ingredient(s), and turf/site restrictions into extractedText. Never invent rates or numbers. Set category to "label".',
  gate_code: 'Read only the visible gate keypad numbers, lockbox digits, or posted access sign text into extractedText for one-tap copy. Set category to "gate_code" and protocolKey to null. Never invent digits.',
});

let cachedProtocols = null;
let cachedDigest = null;

function loadProtocols() {
  if (!cachedProtocols) {
    cachedProtocols = require('../config/protocols.json');
  }
  return cachedProtocols;
}

function checkMagicBytes(buf, mediaType) {
  if (mediaType === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mediaType === 'image/png') {
    return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
  }
  if (mediaType === 'image/webp') {
    return buf.length >= 12
      && buf.toString('latin1', 0, 4) === 'RIFF'
      && buf.toString('latin1', 8, 12) === 'WEBP';
  }
  return false;
}

function validateSnapImage(image) {
  if (!image || typeof image !== 'object') {
    return { ok: false, error: 'Attach a JPEG, PNG, or WebP photo.' };
  }
  const mediaType = typeof image.mediaType === 'string' ? image.mediaType.trim().toLowerCase() : '';
  if (!ALLOWED_MEDIA_TYPES.has(mediaType)) {
    return { ok: false, error: 'Unsupported photo format. Use JPEG, PNG, or WebP.' };
  }
  const raw = typeof image.data === 'string' ? image.data.trim() : '';
  if (!raw || raw.length > MAX_BASE64_CHARS || raw.length % 4 !== 0 || !BASE64_RE.test(raw)) {
    return { ok: false, error: 'Invalid photo encoding or photo exceeds 4 MB.' };
  }
  const buf = Buffer.from(raw, 'base64');
  if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
    return { ok: false, error: 'Photo must be between 1 byte and 4 MB.' };
  }
  if (!checkMagicBytes(buf, mediaType)) {
    return { ok: false, error: 'Photo bytes do not match the declared image format.' };
  }
  return { ok: true, image: { data: raw, mediaType, byteLength: buf.length } };
}

function normalizeMode(rawMode) {
  const mode = rawMode == null || rawMode === '' ? 'auto' : String(rawMode).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SNAP_ID_MODES, mode) ? mode : null;
}

function normalizeNote(rawNote) {
  if (rawNote == null || rawNote === '') return { ok: true, note: '' };
  if (typeof rawNote !== 'string') return { ok: false, error: 'Note must be plain text.' };
  const note = rawNote.trim();
  if (note.length > MAX_NOTE_CHARS) {
    return { ok: false, error: `Note must be ${MAX_NOTE_CHARS} characters or fewer.` };
  }
  return { ok: true, note };
}

function formatMixRate(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.perGallon && item.perGallon.amount != null && item.perGallon.unit) {
    return `${item.perGallon.amount} ${item.perGallon.unit}/gal`;
  }
  if (typeof item.dose === 'string' && item.dose.trim()) {
    return item.dose.trim();
  }
  return null;
}

function appendUniquePart(existing, addition, maxLen = 400) {
  if (!addition) return existing || null;
  if (!existing) return addition.slice(0, maxLen);
  const norm = addition.toLowerCase();
  if (existing.toLowerCase().includes(norm)) return existing;
  return `${existing}; ${addition}`.slice(0, maxLen);
}

function formatQualifiedLimit(entry, existingWhere) {
  if (!entry.limit) return null;
  const whereLower = (entry.where || '').toLowerCase();
  const limitLower = entry.limit.toLowerCase();
  const qualifiesSite = entry.where
    && existingWhere
    && whereLower !== existingWhere.toLowerCase()
    && !limitLower.includes(whereLower)
    && !whereLower.includes(limitLower);
  return qualifiesSite ? `${entry.where} — ${entry.limit}` : entry.limit;
}

function mergeProductEntry(existing, entry, { fromLineMeta = false } = {}) {
  if (fromLineMeta && existing._fromMixRate) return;
  const prevWhere = existing.where;
  if (!existing.rate && entry.rate) existing.rate = entry.rate;
  if (!existing.sprayVolume && entry.sprayVolume) existing.sprayVolume = entry.sprayVolume;
  if (!existing.epa && entry.epa) existing.epa = entry.epa;
  if (!existing.where && entry.where) existing.where = entry.where;
  const qualifiedLimit = formatQualifiedLimit(entry, prevWhere);
  if (qualifiedLimit) {
    existing.limit = appendUniquePart(existing.limit, qualifiedLimit, 420);
  }
}

function pushUniqueProduct(list, seen, entry, opts = {}) {
  if (!entry || !entry.name) return;
  const key = entry.name.toLowerCase();
  const existing = seen.get(key);
  if (existing) {
    mergeProductEntry(existing, entry, opts);
    return;
  }
  if (list.length >= 10) return;
  const stored = opts.fromMixRate ? { ...entry, _fromMixRate: true } : entry;
  seen.set(key, stored);
  list.push(stored);
}

function collectMixRateProducts(visits, products, seen) {
  for (const visit of visits) {
    if (!Array.isArray(visit?.mixRates)) continue;
    for (const item of visit.mixRates) {
      const name = typeof item?.product === 'string' ? item.product.trim() : '';
      if (!name) continue;
      pushUniqueProduct(products, seen, {
        name,
        rate: formatMixRate(item),
        sprayVolume: typeof item.sprayVolume === 'string' && item.sprayVolume.trim() ? item.sprayVolume.trim() : null,
        where: typeof item.where === 'string' ? item.where.trim() : null,
        epa: typeof item.epa === 'string' ? item.epa.trim() : null,
        limit: typeof item.limit === 'string' ? item.limit.trim() : null,
      }, { fromMixRate: true });
    }
  }
}

function defaultProductName(raw) {
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object' && typeof raw.name === 'string') return raw.name.trim();
  return '';
}

function collectDefaultProducts(visits, products, seen) {
  for (const visit of visits) {
    if (!Array.isArray(visit?.completionDefaultProducts)) continue;
    for (const raw of visit.completionDefaultProducts) {
      const name = defaultProductName(raw);
      if (name) {
        pushUniqueProduct(products, seen, {
          name, rate: null, sprayVolume: null, where: null, epa: null, limit: null,
        });
      }
    }
  }
}

const LINE_RESTRICTION_RE = /\b(only|never|no|not|max|commercial|residential|restricted|bulletin|last resort)\b/i;

function extractLineSiteRestriction(lineText) {
  const clean = typeof lineText === 'string' ? lineText.trim() : '';
  if (!clean) return { where: null, limit: null };

  const sentences = clean.split(/(?<=\.)\s+/).map((s) => s.trim()).filter(Boolean);
  const restrictionParts = [];
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    if (i === 0) {
      const colonIdx = sentence.indexOf(':');
      const prefix = colonIdx > 0 && colonIdx <= 80 ? sentence.slice(0, colonIdx).trim() : '';
      const rest = colonIdx > 0 && colonIdx <= 80 ? sentence.slice(colonIdx + 1).trim() : sentence;
      if (prefix && LINE_RESTRICTION_RE.test(prefix)) restrictionParts.push(prefix);
      if (LINE_RESTRICTION_RE.test(rest)) restrictionParts.push(rest.replace(/\.$/, ''));
    } else if (LINE_RESTRICTION_RE.test(sentence)) {
      restrictionParts.push(sentence.replace(/\.$/, ''));
    }
  }

  return {
    where: clean.slice(0, 320),
    limit: restrictionParts.length ? restrictionParts.join('; ').slice(0, 320) : null,
  };
}

function collectLineMetaProducts(visits, products, seen) {
  for (const visit of visits) {
    if (!visit?.lineMeta || typeof visit.lineMeta !== 'object') continue;
    for (const [lineText, meta] of Object.entries(visit.lineMeta)) {
      if (!Array.isArray(meta?.catalogProductHints)) continue;
      const { where, limit } = extractLineSiteRestriction(lineText);
      for (const hint of meta.catalogProductHints) {
        const name = typeof hint === 'string' ? hint.trim() : '';
        if (name) {
          pushUniqueProduct(products, seen, {
            name, rate: null, sprayVolume: null, where, epa: null, limit,
          }, { fromLineMeta: true });
        }
      }
    }
  }
}

function cleanLawnProductLine(rawLine) {
  const withoutCost = rawLine.replace(/\(\$\d+(?:\.\d{2})?\)/g, '').trim();
  return withoutCost
    .replace(/^[★⚠]\s*/, '')
    .replace(/^(?:BLACKOUT\s*—\s*|Premium:\s*|OR\s+)/i, '')
    .replace(/^IF\s+[^:→]+[:→]\s*/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function collectLawnVisitProducts(visits, products, seen) {
  const costRe = /\(\$\d+\.\d{2}\)/;
  for (const visit of visits) {
    const rawLines = [visit?.primary, visit?.secondary]
      .filter((s) => typeof s === 'string')
      .flatMap((s) => s.split('\n'));
    for (const line of rawLines) {
      if (!costRe.test(line)) continue;
      const cleaned = cleanLawnProductLine(line);
      if (cleaned) {
        pushUniqueProduct(products, seen, {
          name: cleaned, rate: null, sprayVolume: null, where: null, epa: null, limit: null,
        });
      }
    }
  }
}

function extractApprovedProducts(entry, key) {
  const visits = Array.isArray(entry?.visits) ? entry.visits : [];
  const products = [];
  const seen = new Map();
  collectMixRateProducts(visits, products, seen);
  collectDefaultProducts(visits, products, seen);
  collectLineMetaProducts(visits, products, seen);
  if (key === 'lawn' && products.length === 0) {
    collectLawnVisitProducts(visits, products, seen);
  }
  return products.map(({ _fromMixRate, ...prod }) => prod);
}

function collectLawnSafetyRules(entry) {
  const notes = Array.isArray(entry?.notes) ? entry.notes : [];
  const warnings = notes
    .filter((n) => typeof n === 'string' && n.trim().startsWith('⚠'))
    .map((n) => n.trim());
  const siteRules = entry?.site_condition_rules && typeof entry.site_condition_rules === 'object'
    ? Object.entries(entry.site_condition_rules)
      .filter(([k, val]) => k !== 'default' && typeof val === 'string' && val.trim())
      .map(([, val]) => val.trim())
    : [];
  return [...warnings, ...siteRules];
}

function extractSafetyRules(entry, key) {
  const base = Array.isArray(entry?.safety_rules)
    ? entry.safety_rules.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
    : [];
  const extra = key === 'lawn' ? collectLawnSafetyRules(entry) : [];
  return [...base, ...extra].slice(0, 6);
}

function normalizeLawnSubkey(subkey) {
  if (typeof subkey !== 'string' || !subkey.trim()) return null;
  const slug = subkey.trim().toLowerCase().replace(/[\s.-]+/g, '_');
  if (LAWN_GRASS_SET.has(slug)) return slug;
  if (slug.includes('augustine')) return 'st_augustine';
  if (slug.includes('bermuda')) return 'bermuda';
  if (slug.includes('zoysia')) return 'zoysia';
  if (slug.includes('bahia')) return 'bahia';
  return null;
}

function lookupWavesProtocol(protocolKey, protocolSubkey = null) {
  if (typeof protocolKey !== 'string') return null;
  const key = protocolKey.trim().toLowerCase();
  if (!PROTOCOL_KEY_SET.has(key)) return null;

  const protocols = loadProtocols();
  const rootEntry = protocols?.[key];
  if (!rootEntry || typeof rootEntry !== 'object') return null;

  let subkey = null;
  if (key === 'lawn') {
    subkey = normalizeLawnSubkey(protocolSubkey);
    if (!subkey) return null;
  }
  const entry = subkey ? rootEntry[subkey] : rootEntry;
  if (!entry || typeof entry !== 'object') return null;

  const notes = Array.isArray(entry.notes)
    ? entry.notes.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim()).slice(0, 4)
    : [];

  return {
    key,
    subkey,
    title: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : key,
    notes,
    safetyRules: extractSafetyRules(entry, key),
    approvedProducts: extractApprovedProducts(entry, key),
    labelReminder: LABEL_REMINDER,
  };
}

function buildProtocolDigest() {
  if (cachedDigest) return cachedDigest;
  const protocols = loadProtocols();
  const lines = [];
  for (const key of PROTOCOL_KEYS) {
    const entry = protocols?.[key];
    if (!entry) continue;
    if (key === 'lawn') {
      lines.push(`- lawn (subkeys: ${LAWN_GRASS_KEYS.join(', ')}): SW Florida turf weeds, diseases, chinch bugs, fertility.`);
      continue;
    }
    const title = entry.name || key;
    const firstNote = Array.isArray(entry.notes) && entry.notes[0] ? String(entry.notes[0]).slice(0, 140) : '';
    lines.push(`- ${key}: ${title}${firstNote ? ` — ${firstNote}` : ''}`);
  }
  cachedDigest = lines.join('\n');
  return cachedDigest;
}

function buildPrompts(mode, note) {
  const digest = buildProtocolDigest();
  const system = [
    'You are Waves Vision, a field identification assistant for technicians at Waves Pest Control in Southwest Florida (Sarasota, Manatee, Lakewood Ranch, Parrish, Venice).',
    'Output strict JSON only matching the requested schema. No markdown fences or extra text.',
    'Rules:',
    '- Audience is a licensed field technician (not a customer). Keep answers crisp, direct, and practical.',
    '- Never invent chemical mix rates or contradict Waves protocols. Remind the tech to verify the physical product label.',
    '- Never write "pet-safe" or "EPA-approved". Keep safetyNotes warning-only.',
    '- For termites or WDO signs, set needsConfirmation: true and note in fieldGuidance that inspection confirms and never quote or promise termite treatment from a photo alone.',
    '- If the photo is blurry, dark, partial, or a look-alike species needs Adam\'s eye, set needsConfirmation: true and confidence to "low" or "medium".',
    '- For lawn photos, set protocolSubkey ONLY when the grass type (st_augustine, bermuda, zoysia, or bahia) is clearly visible; otherwise set protocolSubkey to null.',
    '- Choose protocolKey ONLY from this exact list (or null if none / gate_code / unrelated label):',
    digest,
    'JSON schema:',
    '{',
    '  "category": "pest" | "weed_lawn" | "label" | "gate_code" | "unknown",',
    '  "name": "short identified name",',
    '  "scientificName": "string or null",',
    '  "confidence": "high" | "medium" | "low",',
    '  "summary": "1-2 crisp sentences on what is visible in the photo",',
    '  "protocolKey": "exact key from list above or null",',
    '  "protocolSubkey": "optional subkey such as st_augustine/bermuda/zoysia/bahia or null",',
    '  "fieldGuidance": ["up to 4 concise practical field steps"],',
    '  "safetyNotes": ["up to 3 warning-only safety reminders"],',
    '  "extractedText": "string or null (label details, EPA reg #, active ingredient, or visible gate/lockbox code)",',
    '  "needsConfirmation": true | false',
    '}',
  ].join('\n');

  const userLines = [
    `Mode: ${mode}`,
    MODE_GUIDANCE[mode] || MODE_GUIDANCE.auto,
  ];
  if (note) {
    userLines.push(`Technician note: ${note}`);
  }
  userLines.push('Analyze the attached photo and return the JSON object.');

  return { system, user: userLines.join('\n') };
}

function validateModelPayload(result) {
  const data = result?.json;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'missing_json';
  if (typeof data.name !== 'string' || !data.name.trim()) return 'missing_name';
  return null;
}

function cleanText(val, maxLen) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function cleanStringList(list, maxItems, maxLen) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (out.length >= maxItems) break;
    const text = cleanText(item, maxLen);
    if (text) out.push(text);
  }
  return out;
}

function normalizeCategory(rawCategory, mode) {
  const cat = typeof rawCategory === 'string' ? rawCategory.trim().toLowerCase() : '';
  if (ALLOWED_CATEGORIES.has(cat)) return cat;
  if (mode !== 'auto' && ALLOWED_CATEGORIES.has(mode)) return mode;
  return 'unknown';
}

function normalizeSnapResult(raw, mode) {
  const category = normalizeCategory(raw.category, mode);
  const rawConf = typeof raw.confidence === 'string' ? raw.confidence.trim().toLowerCase() : 'low';
  const confidence = ALLOWED_CONFIDENCES.has(rawConf) ? rawConf : 'low';

  const candidateKey = category === 'gate_code' ? null : cleanText(raw.protocolKey, 40);
  const protocolKey = candidateKey && PROTOCOL_KEY_SET.has(candidateKey.toLowerCase())
    ? candidateKey.toLowerCase()
    : null;
  const rawSubkey = protocolKey ? cleanText(raw.protocolSubkey, 60) : null;
  const protocol = protocolKey ? lookupWavesProtocol(protocolKey, rawSubkey) : null;
  const lawnGrassUnconfirmed = protocolKey === 'lawn' && !protocol;
  const protocolSubkey = protocol ? protocol.subkey : null;
  const safetyNotes = cleanStringList(raw.safetyNotes, 3, 240);
  if (lawnGrassUnconfirmed && !safetyNotes.some((n) => /turfgrass|grass type/i.test(n))) {
    safetyNotes.unshift('Confirm the turfgrass type (St. Augustine, Bermuda, Zoysia, or Bahia) on site before choosing any lawn treatment.');
    if (safetyNotes.length > 3) safetyNotes.length = 3;
  }

  return {
    mode,
    category,
    name: cleanText(raw.name, 120) || 'Unidentified photo',
    scientificName: cleanText(raw.scientificName, 120),
    confidence,
    summary: cleanText(raw.summary, 500) || 'Review the photo on site before acting.',
    protocolKey,
    protocolSubkey,
    protocol,
    fieldGuidance: cleanStringList(raw.fieldGuidance, 4, 240),
    safetyNotes,
    extractedText: cleanText(raw.extractedText, 600),
    needsConfirmation: Boolean(raw.needsConfirmation) || confidence === 'low' || lawnGrassUnconfirmed,
  };
}

function attachJugGuardIfNeeded(result, mode, serviceType, grassType) {
  if (mode !== 'epa_jug' && result.category !== 'label') return;
  result.jugGuard = evaluateEpaJugMatch({
    extractedText: result.extractedText,
    productName: result.name,
    serviceType,
    grassType,
    protocols: loadProtocols(),
  });
  if (result.jugGuard.warnings.length) {
    const existing = new Set(result.safetyNotes);
    result.safetyNotes = [...result.jugGuard.warnings.filter((w) => !existing.has(w)), ...result.safetyNotes].slice(0, 6);
  }
  if (result.jugGuard.status === 'mismatch' || result.jugGuard.status === 'unverified') {
    result.needsConfirmation = true;
  }
}

async function analyzeSnapId({ image, mode: rawMode = 'auto', note: rawNote = '', serviceType = '', grassType = '' } = {}) {
  const mode = normalizeMode(rawMode);
  if (!mode) {
    return { ok: false, status: 400, error: 'Unsupported Snap-to-ID mode.' };
  }
  const noteCheck = normalizeNote(rawNote);
  if (!noteCheck.ok) {
    return { ok: false, status: 400, error: noteCheck.error };
  }
  const imgCheck = validateSnapImage(image);
  if (!imgCheck.ok) {
    return { ok: false, status: 400, error: imgCheck.error };
  }

  const { system, user } = buildPrompts(mode, noteCheck.note);
  const dispatched = await dispatchWithFallback(
    MODELS.TEXT_POLICIES.techSnapId,
    {
      system,
      text: user,
      images: [{ data: imgCheck.image.data, mimeType: imgCheck.image.mediaType }],
      jsonMode: true,
      maxTokens: 2048,
      timeoutMs: 25000,
      laneId: 'tech_snap_id',
    },
    { validate: validateModelPayload, reserveFallbackBudget: true, hardDeadline: true },
  );

  if (!dispatched || !dispatched.ok || !dispatched.json) {
    return {
      ok: false,
      status: 503,
      error: 'Photo identification is temporarily unavailable. Check the protocol card or text Adam.',
    };
  }

  const result = normalizeSnapResult(dispatched.json, mode);
  attachJugGuardIfNeeded(result, mode, serviceType, grassType);
  return {
    ok: true,
    result,
    meta: {
      provider: dispatched.provider || null,
      fallbackUsed: Boolean(dispatched.fallbackUsed),
    },
  };
}

module.exports = {
  SNAP_ID_MODES,
  SNAP_ID_MODE_LIST,
  PROTOCOL_KEYS,
  MAX_IMAGE_BYTES,
  MAX_NOTE_CHARS,
  LABEL_REMINDER,
  validateSnapImage,
  lookupWavesProtocol,
  buildProtocolDigest,
  normalizeSnapResult,
  attachJugGuardIfNeeded,
  analyzeSnapId,
};
