const { createHash } = require('node:crypto');
const { MATCH_RULES, matchServiceProtocol, monthVisit, followupVisitMatch } = require('./protocol-matcher');
const { addonProgramKey, procedureOnlySpec, noProtocolNote, isTankMixable, normalizeSprayerKey, BILLING_ONLY_KEYS: billing } = require('./job-card');
const { gearForVisit, withLawnRig } = require('./visit-gear');
const { lawnProtocols, lawnV13AnyGrassTrack } = require('./lawn-program');
const { treeShrubFieldGuide } = require('./tree-shrub-field-guide');
const { matchFieldChecklist } = require('./protocol-field-checklists');
const { stripPriceTokensFromText: clean } = require('./protocol-reader');
const { checkReviewedRateSources, reviewedRates } = require('./product-label-rates');
const { etParts, etDateString } = require('../utils/datetime-et');
const { renderRowsPdf } = require('./pdf/rows-pdf');

const { labelSections, searchAliases, referenceFor, catalogLabel, archivedReference, safeLink, documentLink } = require('./protocol-product-documents');
const { asInstruction } = require('../config/protocol-step-instructions');
const { EVERY_VISIT_SAFETY } = require('../config/every-visit-safety');
const { pickableStep } = require('./roach-kind');
const { rotationVisit } = require('./mosquito-rotation');

const columns = ['id', 'service_key', 'name', 'category'];
// These catalog identities still use the name rules on the job card. Never
// publish a new service just because its category has a fallback program.
const knownKeys = new Set([
  ...MATCH_RULES.flatMap(rule => rule.serviceKeys || []),
  'mosquito_monthly', 'mosquito_seasonal', 'mosquito_one_time', 'mosquito_barrier', 'mosquito_station_service',
  'cockroach_control', 'german_roach_initial', 'rodent_monitoring',
  'tree_shrub_program', 'tree_shrub_6week', 'tree_shrub_quarterly',
  'lawn_care_recurring', 'lawn_care_monthly', 'lawn_care_6week', 'lawn_care_quarterly', 'lawn_re_service',
  ...require('../config/one-time-lawn-names').GENERAL_LAWN_KEYS,
]);
const lines = value => (clean(value) || '').split('\n').map(s => s.trim()).filter(Boolean);

// `planned`: the lawn program and step the planner picked for a booked visit. The library itself shows the month's step.
function matchedProgram(protocols, service, key, { month, grass, visit, planned }) {
  month = month || etParts().month;
  if (key === 'lawn') {
    const tracks = lawnProtocols();
    const shared = lawnV13AnyGrassTrack();
    const programKey = shared || grass;
    if (!Object.hasOwn(tracks, programKey)) return {};
    // Every grass reads the shared program; a Bahia lawn's copy is headed Bahia and says what stays off it, so
    // its PDF link keeps the grass. A booked visit brings its own.
    const program = require('../config/grass-notes').programForGrass(grass, tracks[programKey]);
    return { programKey, program, step: monthVisit(program, month), grassKey: program === tracks[shared] ? null : grass, ...planned };
  }
  const match = matchServiceProtocol(protocols, service.name, { serviceKey: service.serviceKey, month });
  if (!match.matched || match.programKey !== key) return {};
  let step = match.matchedVisit;
  if (key === 'tree_shrub') step = monthVisit(match.program, month);
  else if (visit && String(step?.visit) !== String(visit)) step = pickableStep(match.program, service.serviceKey, visit) || rotationVisit(match.program, service.serviceKey, visit) || followupVisitMatch(match, true)?.matchedVisit;
  return { programKey: key, program: match.program, step };
}

function servicePdfLink(id, step, isMonthly, grassKey) {
  const query = new URLSearchParams({ serviceId: id, pdf: '1', visit: step.visit });
  if (isMonthly) query.set('month', step.month);
  if (grassKey) query.set('grass', grassKey);
  return '/api/admin/protocols/programs?' + query;
}

function checklistResult({ id, serviceKey, category, name }, { programKey, program, step }) {
  return { id, serviceKey, category, name, programKey, isLawn: false, isMonthly: false, available: true, checklist: true,
    procedureOnly: true, visitNumber: step.visit, month: null, visitTitle: step.visit_type,
    pdfUrl: servicePdfLink(id, step, false, null), program, step };
}

function resolveServiceProtocol(row, protocols, options = {}) {
  const { id, service_key: serviceKey, category } = row;
  const name = clean(row.name);
  const base = { id, serviceKey, category, name, available: false, checklist: false, programKey: null, pdfUrl: null,
    unavailableReason: noProtocolNote(category, serviceKey) };
  const checklist = matchFieldChecklist(serviceKey, category, options.visit);
  if (checklist) return checklistResult(base, checklist);
  if (!knownKeys.has(serviceKey)) return base;
  const [stepsKey] = procedureOnlySpec(category, serviceKey);
  const key = stepsKey || addonProgramKey(category, name, protocols, serviceKey);
  if (!key) return base;
  const isLawn = key === 'lawn';
  const isMonthly = isLawn || key === 'tree_shrub';
  const { programKey, program, step, grassKey } = matchedProgram(protocols, base, key, options);
  if (isLawn && !program) return { ...base, isLawn, isMonthly, unavailableReason: 'Select a grass type.' };
  if (!step?.primary || (options.visit && String(step.visit) !== String(options.visit))) return base;
  return { id, serviceKey, category, name, programKey, isLawn, isMonthly, available: true, checklist: false,
    procedureOnly: Boolean(stepsKey), visitNumber: step.visit, month: isMonthly ? step.month : null,
    visitTitle: clean(step.visit_type) || name,
    pdfUrl: servicePdfLink(id, step, isMonthly, grassKey), program, step };
}

// A step of a listed program that no service shows, such as a callback or a second treatment, has a row and an SOP of its own. Its id is
// the program and the step's number. The steps of the lawn and Tree & Shrub programs are months, which their services show.
const STEP_ID = /^([a-z_]+)-(\d{1,2})$/;
function programStep(protocols, id, asked) {
  const [, programKey, visit] = STEP_ID.exec(id);
  const program = programKey !== 'tree_shrub' && Object.hasOwn(protocols, programKey) && protocols[programKey];
  const step = program?.visits?.find(v => String(v.visit) === visit);
  if (!step?.primary || (asked && asked !== visit)) return null;
  const name = clean(step.visit_type) || lines(step.primary)[0];
  return { id, serviceKey: id, category: null, name, programKey, isLawn: false, isMonthly: false, available: true, checklist: false,
    procedureOnly: false, visitNumber: step.visit, month: null, visitTitle: name, pdfUrl: servicePdfLink(id, step, false, null), program, step };
}

// Pests with no service of their own (powderpost beetles, mites). Their program has no listed service, so its rows always show.
const REFERENCE_PROGRAM = ['specialty_pest', 'pest_control'];

function stepsOfNoService(protocols, services) {
  const shown = services.map(s => s.programKey + '-' + s.visitNumber);
  const categories = new Map([REFERENCE_PROGRAM, ...services.map(s => [s.programKey, s.category])].reverse()); // of a program's first service
  const steps = [...categories.keys()].flatMap(key => (protocols[key]?.visits || []).map(({ visit }) => programStep(protocols, key + '-' + visit)));
  return steps.filter(step => step && !shown.includes(step.id)).map(step => ({ ...step, category: categories.get(step.programKey) }));
}

async function listFieldServices(db, protocols, options) {
  const rows = await db('services').where({ is_active: true, is_archived: false }).select(columns)
    .orderBy(['category', 'sort_order', 'name']);
  const services = rows.filter(row => !billing.has(row.service_key)).map(row => resolveServiceProtocol(row, protocols, options));
  return [...services, ...stepsOfNoService(protocols, services)].map(({ program: _program, step: _step, ...service }) => service);
}

// Match the exact catalog identity before exposing a document. A lookup
// by registration number alone cannot establish product or formulation.
function lawnProducts(step) {
  // Only accept names explicitly spelled out by the program. No fuzzy product substitutions.
  const names = value => lines(value).map(line => line.split(' — ')[0].trim());
  const planned = new Set(names(step.primary));
  return [...new Set([...planned, ...names(step.secondary)])].map(product => ({ product, requireMatch: true, optional: !planned.has(product) }));
}

const identity = ['id', 'name', 'formulation', 'epa_reg_number'];
const documents = [...identity, 'label_url', 'sds_url', 'label_rate_review'];
// What says how a product goes down: the spreader, the sprayer or by hand.
const gearColumns = ['application_method', 'category', 'rate_unit'];
const selectable = { active: true, tech_selectable: true };

async function listFieldProducts(db) {
  const rows = await db('products_catalog').where(selectable).select([...identity, 'label_url', 'active_ingredient', 'category', 'moa_group']);
  const aliases = searchAliases(rows);
  // What else someone types for a product: its other name, what is in it, and its kind.
  const alias = p => [aliases.get(p.id), p.active_ingredient, p.category, p.moa_group].filter(Boolean).join(' · ');
  return rows.map(p => ({ id: p.id, product: clean(p.name), epa: p.epa_reg_number, formulation: p.formulation,
    ...(alias(p) && { searchAlias: alias(p) }), ...(archivedReference(p) && { archived: true }) }))
    .sort((a, b) => a.product.localeCompare(b.product));
}

async function loadFieldProduct(db, id) {
  const [p] = await db('products_catalog').where({ ...selectable, id }).select(documents);
  if (!p) return null;
  const archive = archivedReference(p);
  if (archive) return { ...archive, directions: [] };
  const [product] = await withDirections([{ product: p.name }], [p]);
  return product;
}

const namedBy = row => p => p.name.trim().toLowerCase() === row.product.trim().toLowerCase()
  && (!row.epa || row.epa === p.epa_reg_number);

async function productSources(db, rows, isTree, labelCheck) {
  if (!rows.length) return { products: [], catalog: [] };
  // A product hidden from technicians is as good as not on the list, so its row never stands in for the checked label and safety sheet.
  const catalog = await db('products_catalog').where(selectable).select([...documents, ...gearColumns]);
  const refs = [];
  const matched = rows.map((row, i) => {
    const candidates = catalog.filter(namedBy(row));
    if (!candidates.length || archivedReference(candidates[0])) {
      refs[i] = referenceFor(row, catalog, isTree);
      return null;
    }
    return candidates.length === 1 ? candidates[0] : null;
  });
  return { products: await withDirections(rows, matched, refs, labelCheck), catalog };
}

function validDirection(d, pageCount) {
  return Number.isInteger(d?.page) && d.page >= 1 && d.page <= pageCount
    && [d.quote, d.useSite].every(v => typeof v === 'string' && v.trim())
    && [d.targets, d.method].every(v => typeof v === 'string');
}

function documentFields(p, ref) {
  return {
    formulation: p?.formulation || ref?.formulation,
    sections: p ? labelSections(p) : ref?.sections,
    labelUrl: documentLink(catalogLabel(p) || ref?.labelUrl),
    sdsUrl: documentLink(p?.sds_url || ref?.sdsUrl),
    ...(ref?.archived && { archived: true, documentNote: ref.documentNote }),
  };
}

function fieldDirection({ quote, page, useSite, targets, method, context }, source) {
  const link = n => source.split('#')[0] + '#page=' + n;
  const result = { quote, page, useSite, targets, method, url: link(page) };
  if (context?.length) result.context = context.map(c => ({ kind: c.kind, quote: c.quote, page: c.page, url: link(c.page) }));
  return result;
}

// `labelCheck: false` never asks EPA (it can take 20 seconds, and it often fails): the products come without quoted label directions.
async function withDirections(rows, matched, refs = [], labelCheck = true) {
  const status = labelCheck ? await checkReviewedRateSources([...new Set(matched.filter(Boolean))]).catch(() => ({})) : {};
  return rows.map((row, i) => {
    const p = matched[i];
    if (!p && row.requireMatch) return null;
    const review = p && reviewedRates(p, status[p.id]);
    const source = review?.verified && safeLink(review.source?.url);
    const directions = source && Number.isInteger(review.source.pageCount) && Array.isArray(review.directions)
      ? review.directions.filter(d => validDirection(d, review.source.pageCount))
        .map(d => fieldDirection(d, source)) : [];
    return { id: p?.id || refs[i]?.id, product: clean(row.product), epa: row.epa || p?.epa_reg_number, ...documentFields(p, refs[i]), directions };
  }).filter(Boolean);
}

function uniqueSources(sources) {
  return [...new Map(sources.map(r => [JSON.stringify([r.product, r.epa]), r])).values()];
}

// The equipment visit-gear.js names for a booked visit of this service, from the SOP's own products. Never fatal: [] when not read.
async function sopGear(db, service, sources, catalog) {
  const products = sources.flatMap(row => {
    const listed = catalog.find(namedBy(row)) || referenceFor(row, catalog, service.programKey === 'tree_shrub');
    const product = catalog.find(p => p.id === listed?.id);
    if (!product && row.requireMatch) return [];
    const { sprayers = [], condition = '', optional } = row;
    return [{ product: product || { name: row.product, epa_reg_number: row.epa }, sprayers: sprayers.map(normalizeSprayerKey), tank: isTankMixable(product),
      selected: !optional && !/^(if you find|out of|optional)/i.test(condition) }];
  });
  const gear = await gearForVisit({ conn: db, products, facts: { serviceId: service.id, serviceType: service.name, serviceKey: service.serviceKey,
    serviceCategory: service.category, isLawn: service.isLawn, protocolVisit: service.checklist ? null : `${service.programKey}/${service.visitNumber}` } });
  return withLawnRig(gear || []).map(({ checklist, flow, ...item }) => item);
}

async function fieldService(db, protocols, id, options) {
  if (STEP_ID.test(id)) return programStep(protocols, id, options.visit);
  const row = await db('services').where({ id, is_active: true, is_archived: false }).first(columns);
  return row && !billing.has(row.service_key) ? resolveServiceProtocol(row, protocols, options) : null;
}

async function loadFieldServiceDetail(db, protocols, serviceId, options) {
  const found = await fieldService(db, protocols, serviceId, options);
  if (!found) return { notFound: true };
  const { program, step, ...service } = found;
  if (!service.available) return { service, available: false, unavailableReason: service.unavailableReason };
  const guide = service.programKey === 'tree_shrub' && treeShrubFieldGuide(step);
  const sources = service.procedureOnly ? [] : guide?.mixRates || step.mixRates || (service.isLawn ? lawnProducts(step) : []);
  // A product may appear once per application method. List its documents once.
  const { products, catalog } = await productSources(db, uniqueSources(sources), Boolean(guide), options.labelCheck);
  const body = { service, products, grass: service.isLawn ? program.name : null,
    effectiveDate: step.effective_date || program.effective_date || null, primaryLines: lines(step.primary).map(asInstruction),
    secondaryLines: lines(step.secondary).map(asInstruction),
    safetyRules: [...EVERY_VISIT_SAFETY, ...({ termite: step.safety, specialty_pest: step.safety }[service.programKey] || program.safety_rules || []).map(clean).filter(Boolean)], mainGoal: clean(step.main_goal),
    notes: [...lines(step.notes), ...(program.notes || []).map(clean).filter(Boolean)] };
  // The revision is the SOP's own wording. The quoted label directions come and go with EPA's answer, so they are not part of it.
  // Neither are the catalog id and the equipment, which only say what to picture.
  const wording = { ...body, products: products.map(({ id: _id, ...p }) => ({ ...p, directions: [] })) };
  const revision = createHash('sha256').update(JSON.stringify(wording)).digest('hex').slice(0, 10);
  return { ...body, everyVisit: EVERY_VISIT_SAFETY, gear: await sopGear(db, service, sources, catalog), available: true, revision, generatedDate: etDateString(),
    labels: pdfLabels(service, revision) };
}

function pdfFilenameForService({ service, revision, generatedDate }) {
  const slug = service.serviceKey.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const prefix = service.checklist ? 'waves-field-checklist' : 'waves-sop';
  return `${prefix}-${slug}-${service.month || 'visit-' + service.visitNumber}-${revision}-${generatedDate}.pdf`;
}

function pdfLabels(service, revision) {
  if (!service.checklist) {
    return { eyebrow: 'Field SOP  /  Rev ' + revision, tagline: service.name, sections: ['Safety', 'Steps', 'If needed', 'Notes'],
      notice: 'Use the booked job for current warnings and mixing amounts. Check the product label before use.' };
  }
  return { eyebrow: 'Field checklist  /  Rev ' + revision, tagline: service.name + ' — Field checklist',
    sections: ['Scope & limits', 'Steps', 'Closeout', 'Notes'],
    notice: 'Check the booked scope before starting.' };
}

function productDocumentLines(product) {
  return [
    { text: [product.product, product.epa && product.epa !== 'N/A' && 'EPA ' + product.epa].filter(Boolean).join(' · ') },
    product.documentNote && { text: product.documentNote },
    product.labelUrl ? { text: product.archived ? 'Archived label' : 'Product label', url: product.labelUrl } : { text: 'Label unavailable' },
    product.sdsUrl && { text: 'Safety data sheet', url: product.sdsUrl },
  ].filter(Boolean);
}

function renderServiceSopPdf(detail) {
  const { service, revision, generatedDate, labels } = detail;
  const [safety, steps, ifNeeded, notes] = labels.sections;
  const textLines = entries => entries.map(text => ({ text }));
  const about = [detail.grass, service.month, service.visitTitle !== service.name && service.visitTitle, detail.mainGoal].filter(Boolean).join(' · ');
  return renderRowsPdf({
    title: service.name, eyebrow: labels.eyebrow, reference: generatedDate, tagline: labels.tagline, footer: `Rev ${revision}  /  ${generatedDate}`,
    sections: [
      { lines: textLines([detail.effectiveDate && 'Effective ' + detail.effectiveDate, about || 'Service procedure', labels.notice].filter(Boolean)) },
      { title: 'Price', lines: textLines((detail.priceList || []).flatMap(({ title, rows }) => rows.map(({ label, price }) => `${title}: ${label}, ${price}`))) },
      { title: safety, lines: textLines(detail.safetyRules) },
      { title: steps, lines: textLines(detail.primaryLines) },
      { title: ifNeeded, lines: textLines(detail.secondaryLines) },
      { title: notes, lines: textLines(detail.notes) },
      { title: 'Product documents', lines: detail.products.flatMap(productDocumentLines) },
    ],
  });
}

module.exports = { listFieldProducts, loadFieldProduct, STEP_ID, listFieldServices, loadFieldServiceDetail, pdfFilenameForService, renderServiceSopPdf, resolveServiceProtocol };
