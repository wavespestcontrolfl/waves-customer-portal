'use strict';

// Personalized people-and-pets keep-off lines for service report emails and
// lawn watering texts (owner 2026-12-20): reads structured home pet records
// only (visitAtCustomerHome), keeps "people" first, and falls back
// names (1-3) -> count+species -> generic on any copy/compliance violation.

const { parsePets, cleanName } = require('./pet-name-line');
const { VISIT_HOME_COLUMNS, visitAtCustomerHome } = require('./stamped-address');
const { customerCopyViolations } = require('./service-report/technician-report-copy');

const MAX_NAMED_PETS = 3;
const MAX_PET_COUNT = 50;
const GSM7_NAME_RE = /^[A-Za-z0-9 '.-]+$/;

const DOG_TYPES = new Set(['dog', 'dogs', 'puppy']);
const CAT_TYPES = new Set(['cat', 'cats', 'kitten']);
const NON_ROAMING_TYPES = new Set(['fish pond', 'fish_pond', 'pond', 'koi', 'fish', 'beehives', 'beehive', 'bees']);
const GENERIC_KEEP_OFF = 'people and pets';

function normalizeKind(rawType) {
  const t = String(rawType || '').trim().toLowerCase();
  if (NON_ROAMING_TYPES.has(t)) return 'non_roaming';
  if (DOG_TYPES.has(t)) return 'dog';
  if (CAT_TYPES.has(t)) return 'cat';
  if (t === '' || t === 'other') return 'pet';
  return 'specialty';
}

function petIncludedForScope(kind, where, scope) {
  if (!kind || kind === 'non_roaming') return false;
  // Dogs marked "Indoor" still go outside onto the lawn/yard, so dogs apply to
  // outside keep-off; indoor-only cats and untyped indoor-only pets do not.
  if (scope === 'outside') return kind === 'dog' || where !== 'indoor';
  if (scope === 'inside') return where !== 'outdoor';
  return true;
}

function extractEligiblePets(petsStructured, scope) {
  const rows = parsePets(petsStructured);
  let structuredCount = 0;
  let hasSpecialtyAnimal = false;
  const eligible = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    structuredCount += 1;
    const kind = normalizeKind(row.type || row.species);
    const where = String(row.indoor || '').trim().toLowerCase();
    if (!petIncludedForScope(kind, where, scope)) continue;
    if (kind === 'specialty') { hasSpecialtyAnimal = true; continue; }
    eligible.push({ kind, rawName: row.name });
  }
  return { structuredCount, eligible, hasSpecialtyAnimal };
}

function cleanPetNames(eligible, asciiOnly) {
  if (!eligible.length || eligible.length > MAX_NAMED_PETS) return null;
  const names = [];
  const seen = new Set();
  for (const pet of eligible) {
    const cleaned = cleanName(pet.rawName);
    if (!cleaned) return null;
    if (asciiOnly && !GSM7_NAME_RE.test(cleaned)) return null;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    names.push(cleaned);
  }
  return names;
}

function formatNamedWho(names) {
  if (names.length === 1) return `people and ${names[0]}`;
  return `people, ${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

function formatCountWho(eligible, petCount, hasStructuredRows) {
  if (eligible.length > 0) {
    const dogs = eligible.filter((p) => p.kind === 'dog').length;
    const cats = eligible.filter((p) => p.kind === 'cat').length;
    if (dogs === eligible.length) return dogs === 1 ? 'people and your dog' : `people and your ${dogs} dogs`;
    if (cats === eligible.length) return cats === 1 ? 'people and your cat' : `people and your ${cats} cats`;
    return eligible.length === 1 ? 'people and your pet' : `people and your ${eligible.length} pets`;
  }
  if (!hasStructuredRows) {
    const count = Number(petCount);
    if (Number.isInteger(count) && count >= 1 && count <= MAX_PET_COUNT) {
      return count === 1 ? 'people and your pet' : `people and your ${count} pets`;
    }
  }
  return GENERIC_KEEP_OFF;
}

function resolvePetKeepOffSubjects(petProfile, { scope = 'outside', asciiOnly = false } = {}) {
  if (!petProfile || typeof petProfile !== 'object') {
    return { primary: GENERIC_KEEP_OFF, countFallback: GENERIC_KEEP_OFF, generic: GENERIC_KEEP_OFF };
  }
  const { structuredCount, eligible, hasSpecialtyAnimal } = extractEligiblePets(petProfile.pets_structured ?? petProfile.petsStructured, scope);
  if (hasSpecialtyAnimal) {
    return { primary: GENERIC_KEEP_OFF, countFallback: GENERIC_KEEP_OFF, generic: GENERIC_KEEP_OFF };
  }
  const rawCount = Number(petProfile.pet_count ?? petProfile.petCount);
  if (structuredCount > 0 && Number.isInteger(rawCount) && rawCount > structuredCount) {
    const countFallback = rawCount <= MAX_PET_COUNT ? `people and your ${rawCount} pets` : GENERIC_KEEP_OFF;
    return { primary: countFallback, countFallback, generic: GENERIC_KEEP_OFF };
  }
  const countFallback = formatCountWho(eligible, rawCount, structuredCount > 0);
  const names = cleanPetNames(eligible, asciiOnly);
  return { primary: names ? formatNamedWho(names) : countFallback, countFallback, generic: GENERIC_KEEP_OFF };
}

function safePersonalizedLine(buildLine, candidates) {
  for (const who of candidates) {
    const line = buildLine(who);
    if (line && customerCopyViolations(line).length === 0) return line;
  }
  return '';
}

// Personalizes an existing report petAdvisory string and always screens via customerCopyViolations.
function personalizePetAdvisory(advisoryText, petProfile, { scope = 'outside' } = {}) {
  const raw = String(advisoryText || '').trim();
  if (!raw) return '';
  const { primary, countFallback, generic } = resolvePetKeepOffSubjects(petProfile, { scope, asciiOnly: false });
  const applyWho = (who) => {
    if (who === generic) return raw;
    if (/\bpeople and pets\b/i.test(raw)) return raw.replace(/\bpeople and pets\b/i, who);
    if (/\bkeep pets\b/i.test(raw)) return raw.replace(/\bkeep pets\b/i, `Keep ${who}`);
    return raw;
  };
  return safePersonalizedLine(applyWho, [primary, countFallback, generic]);
}

// GSM-7 lawn keep-off variants { primary, countFallback, generic } for SMS trimming.
function lawnKeepOffLines(reentryRule, petProfile) {
  const ending = reentryRule === 'dry'
    ? "off the lawn until it's dry."
    : (reentryRule === 'watered_in_and_dry' ? "off the lawn until it's watered in and dry." : null);
  if (!ending) return null;
  const build = (who) => `Keep ${who} ${ending}`;
  const generic = build(GENERIC_KEEP_OFF);
  if (!petProfile) return { primary: generic, countFallback: generic, generic };
  const { primary: pWho, countFallback: cWho } = resolvePetKeepOffSubjects(petProfile, { scope: 'outside', asciiOnly: true });
  const countFallback = safePersonalizedLine(build, [cWho, GENERIC_KEEP_OFF]);
  const primary = safePersonalizedLine(build, [pWho, cWho, GENERIC_KEEP_OFF]);
  return { primary, countFallback, generic };
}

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

async function loadVisitHomeRow(knex, scheduledServiceId, visit) {
  const hasServiceLine = hasOwn(visit, 'service_address_line1');
  if (hasServiceLine && (!visit.service_address_line1 || hasOwn(visit, 'address_line1'))) {
    return visit;
  }
  if (!scheduledServiceId) return null;
  return knex('scheduled_services as ss')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .where('ss.id', scheduledServiceId)
    .first(...VISIT_HOME_COLUMNS);
}

// Loads structured home pets only when the visit is at the customer's home (fail-closed).
async function loadHomePetProfile(knex, opts = {}) {
  const { customerId, scheduledServiceId = null, visit = null } = opts;
  if (!customerId || typeof knex !== 'function') return null;
  try {
    const homeRow = await loadVisitHomeRow(knex, scheduledServiceId, visit);
    if (!homeRow || !visitAtCustomerHome(homeRow)) return null;
    const prefs = await knex('property_preferences')
      .where({ customer_id: customerId })
      .first('pets_structured', 'pet_count');
    return prefs || null;
  } catch {
    return null;
  }
}

module.exports = {
  resolvePetKeepOffSubjects,
  personalizePetAdvisory,
  lawnKeepOffLines,
  loadHomePetProfile,
  GENERIC_KEEP_OFF,
};
