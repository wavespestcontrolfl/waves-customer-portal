const { createHash } = require('node:crypto');
const PDFDocument = require('pdfkit');
const { MATCH_RULES, matchServiceProtocol, monthVisit, followupVisitMatch } = require('./protocol-matcher');
const { addonProgramKey, procedureOnlySpec, noProtocolNote, BILLING_ONLY_KEYS: billing } = require('./job-card');
const { lawnProtocols, lawnV13AnyGrassTrack } = require('./lawn-program');
const { treeShrubFieldGuide } = require('./tree-shrub-field-guide');
const { stripPriceTokensFromText: clean } = require('./protocol-reader');
const { checkReviewedRateSources, reviewedRates } = require('./product-label-rates');
const { etParts, etDateString } = require('../utils/datetime-et');
const { drawFieldMasthead, drawFieldFooter } = require('./pdf/field-pdf');
const { PDF_COLORS: ink, PDF_TYPE } = require('./pdf/pdf-tokens');

const columns = ['id', 'service_key', 'name', 'category'];
// These catalog identities still use the name rules on the job card. Never
// publish a new service just because its category has a fallback program.
const knownKeys = new Set([
  ...MATCH_RULES.flatMap(rule => rule.serviceKeys || []),
  'mosquito_monthly', 'mosquito_seasonal', 'mosquito_one_time', 'mosquito_barrier', 'mosquito_station_service',
  'cockroach_control', 'german_roach_initial', 'rodent_monitoring',
  'tree_shrub_program', 'tree_shrub_6week', 'tree_shrub_quarterly',
  'lawn_care_recurring', 'lawn_care_monthly', 'lawn_care_6week', 'lawn_care_quarterly', 'lawn_care_one_time', 'lawn_re_service',
]);
const lines = value => (clean(value) || '').split('\n').map(s => s.trim()).filter(Boolean);
const safeLink = url => /^https?:\/\/[^\s]+$/i.test(url) ? url : null;

function matchedProgram(protocols, service, key, { month, grass, visit }) {
  if (key === 'lawn') {
    const tracks = lawnProtocols();
    const shared = lawnV13AnyGrassTrack(grass);
    const programKey = shared || grass;
    if (!Object.hasOwn(tracks, programKey)) return {};
    const program = tracks[programKey];
    return { programKey, program, step: monthVisit(program, month), grassKey: shared ? null : grass };
  }
  const match = matchServiceProtocol(protocols, service.name, { serviceKey: service.serviceKey, month });
  if (!match.matched || match.programKey !== key) return {};
  let step = match.matchedVisit;
  if (key === 'tree_shrub') step = monthVisit(match.program, month);
  else if (visit && String(step?.visit) !== String(visit)) step = followupVisitMatch(match, true)?.matchedVisit;
  return { programKey: key, program: match.program, step };
}

function servicePdfLink(id, step, isMonthly, grassKey) {
  const query = new URLSearchParams({ serviceId: id, pdf: '1', visit: step.visit });
  if (isMonthly) query.set('month', step.month);
  if (grassKey) query.set('grass', grassKey);
  return '/api/admin/protocols/programs?' + query;
}

function resolveServiceProtocol(row, protocols, options = {}) {
  const { id, service_key: serviceKey, category } = row;
  const name = clean(row.name);
  const base = { id, serviceKey, category, name, available: false, programKey: null, pdfUrl: null,
    unavailableReason: noProtocolNote(category, serviceKey) };
  if (!knownKeys.has(serviceKey)) return base;
  const [stepsKey] = procedureOnlySpec(category, serviceKey);
  const key = stepsKey || addonProgramKey(category, name, protocols, serviceKey);
  if (!key) return base;
  const isLawn = key === 'lawn';
  const isMonthly = isLawn || key === 'tree_shrub';
  const { programKey, program, step, grassKey } = matchedProgram(protocols, base, key,
    { ...options, month: options.month || etParts().month });
  if (isLawn && !program) return { ...base, isLawn, isMonthly, unavailableReason: 'Select a grass type.' };
  if (!step?.primary || (options.visit && String(step.visit) !== String(options.visit))) return base;
  return { id, serviceKey, category, name, programKey, isLawn, isMonthly, available: true,
    procedureOnly: Boolean(stepsKey), visitNumber: step.visit, month: isMonthly ? step.month : null,
    visitTitle: clean(step.visit_type) || name,
    pdfUrl: servicePdfLink(id, step, isMonthly, grassKey), program, step };
}

async function listFieldServices(db, protocols, options) {
  const rows = await db('services').where({ is_active: true, is_archived: false }).select(columns)
    .orderBy(['category', 'sort_order', 'name']);
  return rows.filter(row => !billing.has(row.service_key)).map(row => {
    const { program: _program, step: _step, ...service } = resolveServiceProtocol(row, protocols, options);
    return service;
  });
}

// Match the exact catalog identity before exposing a document. A lookup
// by registration number alone cannot establish product or formulation.
function lawnProducts(step) {
  // Only accept names explicitly spelled out by the program. No fuzzy product substitutions.
  const names = [...lines(step.primary), ...lines(step.secondary)].map(line => line.split(' — ')[0].trim());
  return [...new Set(names)].map(product => ({ product, requireMatch: true }));
}

async function productSources(db, rows) {
  if (!rows.length) return [];
  const catalog = await db('products_catalog').where({ active: true })
    .select('id', 'name', 'formulation', 'epa_reg_number', 'label_url', 'sds_url', 'label_rate_review');
  const matched = rows.map(row => {
    const candidates = catalog.filter(p => p.name.trim().toLowerCase() === row.product.trim().toLowerCase()
      && (!row.epa || row.epa === p.epa_reg_number));
    return candidates.length === 1 ? candidates[0] : null;
  });
  const status = await checkReviewedRateSources([...new Set(matched.filter(Boolean))]).catch(() => ({}));
  return rows.map((row, i) => {
    const p = matched[i];
    if (!p && row.requireMatch) return null;
    const review = p && reviewedRates(p, status[p.id]);
    const source = review?.verified && safeLink(review.source?.url);
    const directions = source ? review.directions.filter(d => d.quote && d.useSite && Number.isInteger(d.page)
      && d.page >= 1 && d.page <= review.source.pageCount).map(({ quote, page, useSite, targets, method }) =>
      ({ quote, page, useSite, targets, method, url: source + '#page=' + page })) : [];
    return { product: clean(row.product), epa: row.epa || p?.epa_reg_number, formulation: p?.formulation,
      labelUrl: safeLink(p?.label_url), sdsUrl: safeLink(p?.sds_url), directions };
  }).filter(Boolean);
}

async function loadFieldServiceDetail(db, protocols, serviceId, options) {
  const row = await db('services').where({ id: serviceId, is_active: true, is_archived: false }).first(columns);
  if (!row || billing.has(row.service_key)) return { notFound: true };
  const { program, step, ...service } = resolveServiceProtocol(row, protocols, options);
  if (!service.available) return { service, available: false, unavailableReason: service.unavailableReason };
  const guide = service.programKey === 'tree_shrub' && treeShrubFieldGuide(step);
  const sources = guide?.mixRates || step.mixRates || (service.isLawn ? lawnProducts(step) : []);
  const products = service.procedureOnly ? [] : await productSources(db, sources);
  const body = { service, products, grass: service.isLawn ? program.name : null,
    effectiveDate: step.effective_date || program.effective_date || null, primaryLines: lines(step.primary), secondaryLines: lines(step.secondary),
    safetyRules: (program.safety_rules || []).map(clean).filter(Boolean), mainGoal: clean(step.main_goal),
    notes: [...lines(step.notes), ...(program.notes || []).map(clean).filter(Boolean)] };
  const revision = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 10);
  return { ...body, available: true, revision, generatedDate: etDateString() };
}

function pdfFilenameForService({ service, revision, generatedDate }) {
  const slug = service.serviceKey.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return `waves-sop-${slug}-${service.month || 'visit-' + service.visitNumber}-${revision}-${generatedDate}.pdf`;
}

function renderServiceSopPdf(detail) {
  return new Promise((resolve, reject) => {
    const { service, revision, generatedDate } = detail;
    const doc = new PDFDocument({ size: 'LETTER', margins: { left: 40, right: 40, top: 46, bottom: 65 }, bufferPages: true });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    drawFieldMasthead(doc, { title: service.name, eyebrow: 'Field SOP  /  Rev ' + revision, reference: generatedDate });
    const heading = text => {
      if (doc.y > 659) doc.addPage();
      doc.font('Helvetica-Bold').fontSize(PDF_TYPE.h2).fillColor(ink.navy).text(text).moveDown(0.3);
    };
    const line = (text, url) => doc.font('Helvetica').fontSize(PDF_TYPE.body).fillColor(url ? ink.blue : ink.body)
      .text(text, 40, doc.y, { width: 532, lineGap: 2, ...(url ? { link: url, underline: true } : {}) }).moveDown(0.45);
    doc.x = 40;
    if (detail.effectiveDate) line('Effective ' + detail.effectiveDate);
    line([detail.grass, service.month, service.visitTitle !== service.name && service.visitTitle, detail.mainGoal].filter(Boolean).join(' · ') || 'Service procedure');
    line('Use the booked job for current warnings and mixing amounts. Check the product label before use.');
    for (const [title, entries] of [['Safety', detail.safetyRules], ['Steps', detail.primaryLines],
      ['If needed', detail.secondaryLines], ['Notes', detail.notes]]) {
      if (!entries.length) continue;
      heading(title);
      entries.forEach(text => line(text));
    }
    if (detail.products.length) heading('Product documents');
    for (const product of detail.products) {
      line(product.product);
      if (product.labelUrl) line('Product label', product.labelUrl);
      else line(product.epa ? 'EPA registration ' + product.epa : 'Label unavailable');
      if (product.sdsUrl) line('Safety data sheet', product.sdsUrl);
    }
    const { count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      drawFieldFooter(doc, { tagline: service.name, detail: `Rev ${revision}  /  ${generatedDate}  /  ${i + 1} of ${count}` });
    }
    doc.end();
  });
}

module.exports = { listFieldServices, loadFieldServiceDetail, pdfFilenameForService, renderServiceSopPdf, resolveServiceProtocol };
