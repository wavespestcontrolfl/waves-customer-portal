const { launchBrowser } = require('../service-report/pdf-puppeteer');
const { escapeHtml, hash, reject, parseSignedName, hasSignatureField } = require('../staff-document-source');
const { withDocumentPdfCapacity } = require('./estimate-doc-pdf');
const { getLogoBuffer } = require('./brand-logo');
const { PDF_COLORS: C, PDF_SPACE: S, PDF_TYPE: T } = require('./pdf-tokens');
const { etDateString, formatETTime } = require('../../utils/datetime-et');
const {
  WAVES_ADDRESS_LINE,
  WAVES_BRAND_NAME,
  WAVES_BUSINESS_NAME,
  WAVES_FL_LICENSE_LINE,
  WAVES_SUPPORT_PHONE_DISPLAY,
  WAVES_WEBSITE_HOST,
} = require('../../constants/business');

const FONT_SANS = '-apple-system,BlinkMacSystemFont,"Segoe UI","Helvetica Neue","Liberation Sans",Arial,sans-serif';
const FONT_MONO = 'ui-monospace,"SFMono-Regular",Menlo,Consolas,"Liberation Mono","Courier New",monospace';
const CHROME_SANS = '-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica Neue,Liberation Sans,Arial,sans-serif';
const CHROME_MONO = 'ui-monospace,SFMono-Regular,Menlo,Consolas,Liberation Mono,Courier New,monospace';
const PALETTE = Object.freeze({
  ink: '#1E293B',
  surface: '#F8FAFC',
  border: '#CBD5E1',
  hairline: '#E2E8F0',
  slateMuted: '#64748B',
  issuedBg: '#ECFDF5',
  issuedBorder: '#A7F3D0',
  issuedInk: '#065F46',
  issuedDot: '#059669',
  draftBg: '#FFFBEB',
  draftBorder: '#FDE68A',
  draftInk: '#92400E',
  draftDot: '#D97706',
  citeBorder: '#E7E0CE',
  badgeBg: '#E6F4FB',
  badgeBorder: '#BAE6FD',
  badgeInk: '#065A8C',
});

function logoDataUri() {
  const buf = getLogoBuffer();
  return buf ? `data:image/png;base64,${buf.toString('base64')}` : null;
}

function evidenceTime(value) {
  const date = new Date(value);
  return `${etDateString(date)} at ${formatETTime(date)} Eastern`;
}

function documentKind(detail) {
  const kind = detail.rendered.kind || detail.document?.staff_kind;
  return ({ policy: 'Policy', procedure: 'Procedure', form: 'Form' })[kind] || 'Staff document';
}

function headerTemplate(title) {
  return `<div style="box-sizing:border-box;width:100%;margin:0 .62in;padding:0 0 6px;border-bottom:1.5px solid ${C.navy};font-family:${CHROME_SANS};display:flex;align-items:baseline;justify-content:space-between;color:${C.navy}"><span style="font-size:9.5px;font-weight:700;letter-spacing:-0.01em">${escapeHtml(WAVES_BRAND_NAME)}</span><span style="max-width:72%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;font-size:8.5px;color:${C.muted}">Controlled staff document · ${escapeHtml(title)}</span></div>`;
}

function footerTemplate(version) {
  const versionNumber = escapeHtml(version.version_number ?? '—');
  const contentHash = escapeHtml(version.content_hash || 'DRAFT — no issued hash');
  return `<div style="box-sizing:border-box;width:100%;margin:0 .62in;padding:7px 0 0;border-top:1px solid ${C.rule};font:8.5px/1.25 ${CHROME_SANS};color:${C.muted};display:flex;align-items:baseline"><span style="width:24%;font-weight:700;color:${C.navy}">${escapeHtml(WAVES_BRAND_NAME)} · v${versionNumber}</span><span style="min-width:0;width:56%;padding:0 8px;text-align:center;font-family:${CHROME_MONO};font-size:7px;color:${PALETTE.slateMuted};overflow-wrap:anywhere">SHA-256: ${contentHash}</span><span style="width:20%;text-align:right;white-space:nowrap;font-weight:600;color:${C.navy}">Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
}

function clausesHtml(rendered) {
  return rendered.sections.map(section => {
    const citations = rendered.metadata.citations.filter(citation => citation.anchor === section.id).map(citation => `<div class="citation"><b>Reference</b><a href="${escapeHtml(citation.url)}">${escapeHtml(citation.label)}</a><span>${escapeHtml(citation.url)} · verified ${escapeHtml(citation.verified_on)} · review ${escapeHtml(citation.review_on)}</span></div>`).join('');
    return `<section class="clause"><h2><i>${escapeHtml(section.number)}</i><span>${escapeHtml(section.title)}</span></h2><div class="copy">${section.html}</div>${citations}</section>`;
  }).join('');
}

function checklistHtml(record, rendered) {
  if (!record || rendered.kind !== 'procedure') return '';
  const rows = rendered.sections.map(section => `<div><code>${record.completed_steps.includes(section.id) ? '[x]' : '[ ]'} ${escapeHtml(section.number)}. ${escapeHtml(section.title)}</code></div>`).join('');
  return `<div class="checklist"><b class="label">Clause checklist</b>${rows}</div>`;
}

const PDF_RENDER_TIMEOUT_MS = 30000;
const ISSUED_PDF_CACHE_MAX = 40;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const issuedPdfCache = new Map();

function issuedPdfCacheKey(detail, { acknowledgment, record }) {
  if (acknowledgment || record) return null;
  const hashVal = detail?.version?.content_hash;
  if (typeof hashVal !== 'string' || !SHA256_HEX_RE.test(hashVal)) return null;
  return `${detail.version.id || ''}:${hashVal}:${detail.version.effective_at || ''}`;
}

function cacheIssuedPdf(key, buffer) {
  if (!key || !buffer) return;
  if (issuedPdfCache.has(key)) issuedPdfCache.delete(key);
  issuedPdfCache.set(key, buffer);
  while (issuedPdfCache.size > ISSUED_PDF_CACHE_MAX) {
    const oldest = issuedPdfCache.keys().next().value;
    issuedPdfCache.delete(oldest);
  }
}

function staffLabel(name, id) {
  return name ? `${escapeHtml(name)} (${escapeHtml(id)})` : escapeHtml(id);
}

function recordEvidenceHtml(record, rendered) {
  if (!record) return '';
  const status = record.completed_at ? 'Completed record' : 'Open record — incomplete';
  const completed = record.completed_at ? escapeHtml(evidenceTime(record.completed_at)) : 'Not completed';
  const recordHash = escapeHtml(record.content_hash || 'Not recorded');
  return `<section class="evidence"><h2>${status}</h2><div class="grid"><div><b>Record ID</b>${escapeHtml(record.id)}</div><div><b>Staff member</b>${staffLabel(record.owner_name, record.owner_id)}</div><div><b>Due</b>${escapeHtml(evidenceTime(record.due_at))}</div><div><b>Completed</b>${completed}</div><div class="wide mono"><b>Recorded content SHA-256</b>${recordHash}</div></div>${checklistHtml(record, rendered)}</section>`;
}

function formatFieldAnswer(field, answer) {
  if (field.type === 'checkbox') {
    if (answer === true) return '[x] Yes — confirmed';
    if (answer === false) return '[ ] No';
    return '&nbsp;';
  }
  if (answer == null || answer === '') return '&nbsp;';
  return escapeHtml(answer);
}

function fieldsHtml(rendered, record) {
  const allFields = rendered.metadata.fields || [];
  if (!allFields.length) return '';
  const isSignatureForm = rendered.kind === 'form' && hasSignatureField(allFields);
  const signedName = isSignatureForm && record?.completed_at ? parseSignedName(record?.answers?.['signed-name']) : null;
  const displayFields = signedName ? allFields.filter(field => field.id !== 'signed-name') : allFields;
  const fields = displayFields.map(field => {
    const answer = record?.answers?.[field.id];
    const blank = field.type === 'checkbox' ? answer !== true && answer !== false : answer == null || answer === '';
    return `<div class="field"><b>${escapeHtml(field.label)}${field.required ? '<small>Required</small>' : ''}</b><div class="answer${blank ? ' blank' : ''}">${formatFieldAnswer(field, answer)}</div></div>`;
  }).join('');
  const formSignature = signedName
    ? `<section class="evidence signature"><h2>Electronic signature</h2><p>Signed electronically under Florida Statutes 668.50 (Uniform Electronic Transaction Act).</p><div class="sign"><div><b>Signed by</b><strong>${escapeHtml(signedName)}</strong></div><div><b>Signed</b><strong>${escapeHtml(evidenceTime(record.completed_at))}</strong></div></div><div class="grid"><div><b>Staff member</b>${staffLabel(record.owner_name, record.owner_id)}</div><div><b>Record ID</b>${escapeHtml(record.id)}</div><div class="wide mono"><b>Recorded content SHA-256</b>${escapeHtml(record.content_hash || 'Not recorded')}</div></div></section>`
    : '';
  return `${displayFields.length ? `<section class="evidence fields"><h2>Form details</h2>${fields}</section>` : ''}${formSignature}`;
}

function signatureHtml(acknowledgment) {
  if (!acknowledgment) return '';
  const acknowledgedHash = escapeHtml(acknowledgment.content_hash || 'Not recorded');
  return `<section class="evidence signature"><h2>Signed acknowledgment</h2><p>${escapeHtml(acknowledgment.statement)}</p><div class="sign"><div><b>Signed by</b><strong>${escapeHtml(acknowledgment.signed_name)}</strong></div><div><b>Signed</b><strong>${escapeHtml(evidenceTime(acknowledgment.acknowledged_at))}</strong></div></div><div class="grid"><div><b>Staff member</b>${staffLabel(acknowledgment.technician_name || acknowledgment.staff_name, acknowledgment.technician_id)}</div><div><b>Acknowledgment ID</b>${escapeHtml(acknowledgment.id)}</div><div class="wide mono"><b>Acknowledged content SHA-256</b>${acknowledgedHash}</div></div></section>`;
}

function documentTiming(detail, issued) {
  if (issued && detail.version.effective_at) return evidenceTime(detail.version.effective_at);
  if (detail.preview_effective_at) return `Wording preview for ${evidenceTime(detail.preview_effective_at)}`;
  return 'Not scheduled';
}

function buildLayoutCss() {
  return [
    `*{box-sizing:border-box}html,body{margin:0;background:${C.white};-webkit-print-color-adjust:exact;print-color-adjust:exact}`,
    `body{padding:0 0 0 14px;font:9.75pt/1.56 ${FONT_SANS};color:${PALETTE.ink};font-variant-numeric:tabular-nums}`,
    `.accent{position:fixed;z-index:10;top:0;bottom:0;left:0;width:4px;background:linear-gradient(180deg,${C.navy} 0%,${C.blue} 38%,${C.blue} 100%)}`,
    `.mast{margin-bottom:${S.lg}px;break-inside:avoid-page}`,
    `.brand{display:flex;justify-content:space-between;align-items:center;gap:${S.md}px;padding-bottom:12px;border-bottom:1.5px solid ${C.rule};position:relative}`,
    `.brand::after{content:"";position:absolute;left:0;bottom:-1.5px;width:88px;height:2.5px;background:${C.blue}}`,
    `.brand-left{display:flex;align-items:center;gap:11px;min-width:0}`,
    `.brand-logo{width:44px;height:44px;object-fit:contain;display:block;flex:none}`,
    `.brand-name{display:block;font-size:14.5pt;font-weight:700;letter-spacing:-.02em;line-height:1.12;color:${C.navy}}`,
    `.brand-legal{display:block;margin-top:2px;font-size:7.75pt;font-weight:500;color:${C.muted}}`,
    `.brand-contact{text-align:right;font-size:7.75pt;line-height:1.4;color:${C.muted};flex:none}`,
    `.brand-phone{display:block;font-size:9.25pt;font-weight:700;color:${C.navy}}`,
    `.title-row{display:flex;justify-content:space-between;align-items:flex-start;gap:${S.md}px;padding:14px 0 12px}`,
    `.title-copy{min-width:0;flex:1}`,
    `.kind-tag{display:inline-block;margin-bottom:6px;padding:2px 8px;border-radius:4px;background:${PALETTE.badgeBg};border:1px solid ${PALETTE.badgeBorder};color:${PALETTE.badgeInk};font-size:7.5pt;font-weight:700;letter-spacing:.05em;text-transform:uppercase}`,
    `h1{margin:0;color:${C.navy};font-size:19pt;font-weight:700;line-height:1.15;letter-spacing:-.025em}`,
    `.status-pill{flex:none;display:inline-flex;align-items:center;gap:6px;margin-top:2px;padding:5px 10px;border-radius:999px;font-size:8pt;font-weight:700;line-height:1.2}`,
    `.status-pill .dot{width:6px;height:6px;border-radius:999px;flex:none}`,
    `.status-pill.issued{background:${PALETTE.issuedBg};border:1px solid ${PALETTE.issuedBorder};color:${PALETTE.issuedInk}}`,
    `.status-pill.issued .dot{background:${PALETTE.issuedDot}}`,
    `.status-pill.draft{background:${PALETTE.draftBg};border:1px solid ${PALETTE.draftBorder};color:${PALETTE.draftInk}}`,
    `.status-pill.draft .dot{background:${PALETTE.draftDot}}`,
    `.preview{margin-bottom:10px;padding:8px 12px;border:1px solid ${PALETTE.draftBorder};border-left:3.5px solid ${C.gold};border-radius:6px;background:${PALETTE.draftBg};color:${PALETTE.draftInk};font-size:8.75pt;font-weight:600}`,
    `.meta{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border:1px solid ${PALETTE.border};border-radius:7px;background:${PALETTE.surface};overflow:hidden}`,
    `.meta>div{min-height:44px;padding:7px 11px;border-right:1px solid ${PALETTE.hairline};border-bottom:1px solid ${PALETTE.hairline};overflow-wrap:anywhere}`,
    `.meta>div:nth-child(3n){border-right:0}`,
    `.meta b,.grid b,.sign b,.citation b,.label{display:block;margin-bottom:2px;color:${PALETTE.slateMuted};font-size:7pt;font-weight:700;letter-spacing:.06em;text-transform:uppercase}`,
    `.meta strong{display:block;color:${C.navy};font-size:8.75pt;font-weight:600;line-height:1.3}`,
    `.meta .hash{grid-column:1/-1;min-height:0;padding:6px 11px;border:0;background:${C.white};border-top:1px solid ${PALETTE.hairline};display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}`,
    `.meta .hash b{margin:0;flex:none}`,
    `.meta .hash strong{font:400 7.25pt/1.3 ${FONT_MONO};color:${C.muted};word-break:break-all}`,
  ].join('\n');
}

function buildContentCss() {
  return [
    `.clause{margin-bottom:16px;break-inside:auto}`,
    `.clause h2{display:block;margin:0 0 10px;padding:0 0 6px;border-bottom:1.5px solid ${PALETTE.hairline};color:${C.navy};font-size:11.5pt;font-weight:700;letter-spacing:-.01em;line-height:1.35;break-inside:avoid-page;page-break-inside:avoid;break-after:avoid-page;page-break-after:avoid}`,
    `.clause h2 i{display:inline-block;min-width:21px;height:20px;line-height:20px;padding:0 6px;margin-right:8px;vertical-align:1px;text-align:center;border-radius:5px;background:${C.navy};color:${C.white};font-size:8.25pt;font-weight:700;font-style:normal}`,
    `.copy h3{margin:12px 0 6px;color:${C.navy};font-size:10.25pt;font-weight:700;line-height:1.35;break-after:avoid-page;page-break-after:avoid}`,
    `.copy p,.copy ul,.copy ol{margin:0 0 9px}.copy p,.copy li{orphans:3;widows:3}`,
    `.copy ul,.copy ol{padding-left:20px}.copy li>ul,.copy li>ol{margin:4px 0 2px;padding-left:18px}.copy ul ul{list-style-type:circle}.copy li{margin-bottom:4px}.copy ul li::marker{color:${C.blue};font-weight:700}.copy ol li::marker{color:${C.navy};font-weight:700}`,
    `.copy strong{color:${C.navy};font-weight:600}`,
    `.copy code{padding:1px 4px;border-radius:3px;background:${C.soft};color:${C.navy};font:8.5pt/1.3 ${FONT_MONO}}`,
    `.copy .staff-table-wrap{margin:10px 0 14px;break-inside:auto}`,
    `.copy table{width:100%;border-collapse:collapse;border:1px solid ${PALETTE.border};margin:10px 0 14px;font-size:8.75pt;line-height:1.45;font-variant-numeric:tabular-nums}`,
    `.copy .staff-table-wrap table{margin:0}`,
    `.copy thead{display:table-header-group}.copy tr{break-inside:avoid-page;page-break-inside:avoid}`,
    `.copy th{padding:7px 10px;background:${C.navy};color:${C.white};text-align:left;font-size:8.25pt;font-weight:600;letter-spacing:.01em}`,
    `.copy th strong,.copy th em,.copy th a{color:${C.white}}.copy th a{text-decoration-color:${C.headerSub}}.copy th code{background:rgba(255,255,255,.16);color:${C.white}}`,
    `.copy td{padding:6.5px 10px;border-bottom:1px solid ${PALETTE.hairline};color:${PALETTE.ink};vertical-align:top}`,
    `.copy tbody tr:nth-child(even) td{background:${PALETTE.surface}}`,
    `.copy tbody tr:last-child td{border-bottom:0}`,
    `a{color:${C.navy};text-decoration-color:${C.blue};text-underline-offset:2px}`,
    `.citation{margin-top:10px;padding:8px 12px;border:1px solid ${PALETTE.citeBorder};border-left:3.5px solid ${C.gold};border-radius:6px;background:${C.warm};font-size:8.5pt;line-height:1.42;overflow-wrap:anywhere;break-inside:avoid-page}`,
    `.citation a,.citation span{display:block}.citation a{font-weight:600}.citation span{margin-top:2px;color:${C.muted};font-size:7.75pt}`,
    `.evidence{margin-top:20px;break-inside:auto}`,
    `.evidence h2{margin:0 0 10px;padding:7px 12px;border:1px solid ${PALETTE.border};border-left:4px solid ${C.navy};border-radius:6px;background:${PALETTE.surface};color:${C.navy};font-size:${T.lead}pt;font-weight:700;line-height:1.3;break-after:avoid-page}`,
    `.evidence.signature{padding:14px 16px;border:1px solid ${PALETTE.issuedBorder};border-left:4px solid ${C.green};border-radius:7px;background:${C.white};break-inside:avoid-page}`,
    `.evidence.signature h2{margin:0 0 8px;padding:0 0 6px;border:0;border-bottom:1px solid ${PALETTE.issuedBorder};border-radius:0;background:transparent;color:${PALETTE.issuedInk}}`,
    `.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));border:1px solid ${PALETTE.border};border-radius:6px;background:${PALETTE.surface};overflow:hidden;font-size:8.75pt;break-inside:avoid-page}`,
    `.grid>div{min-height:44px;padding:7px 11px;border-right:1px solid ${PALETTE.hairline};border-bottom:1px solid ${PALETTE.hairline};overflow-wrap:anywhere;color:${C.navy}}`,
    `.grid>div:nth-child(2n){border-right:0}.grid .wide{grid-column:1/-1;border-right:0;border-bottom:0;background:${C.white}}`,
    `.mono{font-family:${FONT_MONO};font-size:7.75pt}.mono b{font-family:${FONT_SANS}}`,
    `.checklist{margin-top:10px;border:1px solid ${PALETTE.border};border-radius:6px;padding:8px 12px;background:${C.white}}`,
    `.checklist>div{padding:5px 0;border-bottom:1px solid ${PALETTE.hairline};font-size:8.75pt;break-inside:avoid-page}.checklist>div:last-child{border-bottom:0}`,
    `.checklist code{color:${C.navy};font-family:${FONT_MONO};font-weight:600}`,
    `.fields{border:1px solid ${PALETTE.border};border-radius:7px;overflow:hidden;background:${C.white}}`,
    `.fields h2{margin:0;border:0;border-bottom:1px solid ${PALETTE.hairline};border-radius:0}`,
    `.field{padding:10px 12px;border-bottom:1px solid ${PALETTE.hairline};break-inside:auto}.field:last-child{border-bottom:0}`,
    `.field>b{display:block;color:${C.navy};font-size:8.75pt;font-weight:600;break-after:avoid-page}`,
    `.field small{margin-left:6px;padding:1px 5px;border-radius:3px;background:${PALETTE.badgeBg};color:${PALETTE.badgeInk};font-size:6.75pt;font-weight:700;letter-spacing:.04em;text-transform:uppercase}`,
    `.answer{min-height:24px;margin-top:5px;padding:6px 9px;border:1px solid ${PALETTE.hairline};border-radius:4px;background:${PALETTE.surface};font-size:9.5pt;line-height:1.45;overflow-wrap:anywhere;white-space:pre-wrap;orphans:3;widows:3}`,
    `.answer.blank{min-height:30px;background:${C.white};border:0;border-bottom:1px solid ${PALETTE.border};border-radius:0;padding:5px 0}`,
    `.signature p{margin:0 0 12px;color:${PALETTE.ink};font-size:9.25pt;orphans:3;widows:3}`,
    `.sign{display:grid;grid-template-columns:1fr 1fr;gap:${S.lg}px;margin-bottom:12px;break-inside:avoid-page}`,
    `.sign>div{min-height:46px;padding:6px 0;border-bottom:1.5px solid ${C.navy}}`,
    `.sign strong{display:block;color:${C.navy};font-size:10.5pt;font-weight:700;line-height:1.35}`,
  ].join('\n');
}

function mastheadHtml(detail, { issued, kind, timing, logoUri }) {
  const { version, rendered } = detail;
  const logoImg = logoUri ? `<img class="brand-logo" src="${logoUri}" alt="${escapeHtml(WAVES_BRAND_NAME)}" />` : '';
  const statusClass = issued ? 'issued' : 'draft';
  const statusLabel = issued ? 'Issued controlled copy' : 'Draft — not issued';
  const documentKey = detail.document?.template_key
    ? `<div><b>Document key</b><strong>${escapeHtml(detail.document.template_key)}</strong></div>`
    : '<div><b>Controlled copy</b><strong>Internal staff record</strong></div>';
  const previewBanner = !issued ? `<div class="preview">${escapeHtml(timing)}</div>` : '';
  return [
    `<header class="mast">`,
    `<div class="brand">`,
    `<div class="brand-left">${logoImg}<div><strong class="brand-name">${escapeHtml(WAVES_BRAND_NAME)}</strong><span class="brand-legal">${escapeHtml(WAVES_BUSINESS_NAME)} · ${escapeHtml(WAVES_FL_LICENSE_LINE)}</span></div></div>`,
    `<div class="brand-contact"><strong class="brand-phone">${escapeHtml(WAVES_SUPPORT_PHONE_DISPLAY)}</strong><div>${escapeHtml(WAVES_WEBSITE_HOST)}</div><div>${escapeHtml(WAVES_ADDRESS_LINE)}</div></div>`,
    `</div>`,
    `<div class="title-row"><div class="title-copy"><div class="kind-tag">${escapeHtml(kind)}</div><h1>${escapeHtml(rendered.title)}</h1></div><div class="status-pill ${statusClass}"><span class="dot"></span><span>${statusLabel}</span></div></div>`,
    previewBanner,
    `<div class="meta">`,
    `<div><b>Version</b><strong>v${escapeHtml(version.version_number)}</strong></div>`,
    `<div><b>${issued ? 'Effective' : 'Preview'}</b><strong>${escapeHtml(timing)}</strong></div>`,
    `<div><b>Next review</b><strong>${escapeHtml(rendered.metadata.review_on || 'Unscheduled')}</strong></div>`,
    `<div><b>Document owner</b><strong>${escapeHtml(rendered.metadata.owner_role || 'Unassigned')}</strong></div>`,
    `<div><b>Document type</b><strong>${escapeHtml(kind)}</strong></div>`,
    documentKey,
    `<div class="hash"><b>Content SHA-256</b><strong>${escapeHtml(version.content_hash || 'DRAFT — no issued hash')}</strong></div>`,
    `</div></header>`,
  ].join('');
}

function buildStaffDocumentHtml(detail, { acknowledgment = null, record = null } = {}) {
  const { version, rendered } = detail;
  const issued = Boolean(version.content_hash);
  const kind = documentKind(detail);
  const timing = documentTiming(detail, issued);
  const logoUri = logoDataUri();
  const header = mastheadHtml(detail, { issued, kind, timing, logoUri });
  const body = `${clausesHtml(rendered)}${recordEvidenceHtml(record, rendered)}${fieldsHtml(rendered, record)}${signatureHtml(acknowledgment)}`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>\n${buildLayoutCss()}\n${buildContentCss()}\n</style></head><body><div class="accent"></div>${header}<main>${body}</main></body></html>`;
}

async function renderStaffDocumentPdf(detail, { acknowledgment = null, record = null } = {}) {
  const cacheKey = issuedPdfCacheKey(detail, { acknowledgment, record });
  if (cacheKey && issuedPdfCache.has(cacheKey)) {
    const cached = issuedPdfCache.get(cacheKey);
    issuedPdfCache.delete(cacheKey);
    issuedPdfCache.set(cacheKey, cached);
    return cached;
  }
  const pdf = await withDocumentPdfCapacity(() => renderStaffDocument(detail, { acknowledgment, record }));
  cacheIssuedPdf(cacheKey, pdf);
  return pdf;
}

async function renderStaffDocument(detail, { acknowledgment, record }) {
  const { version, rendered } = detail;
  if (version.content_snapshot && hash(version.content_snapshot) !== version.content_hash) reject('Document integrity check failed.', 409);
  const browser = await launchBrowser();
  let page = null;
  try {
    page = await browser.newPage();
    // References are print evidence, not resources. No document content may
    // cause a request during a server-side render.
    await page.route('**/*', route => route.abort());

    const html = buildStaffDocumentHtml(detail, { acknowledgment, record });
    await page.setContent(html, { timeout: PDF_RENDER_TIMEOUT_MS });
    return await page.pdf({
      format: 'Letter', printBackground: true, timeout: PDF_RENDER_TIMEOUT_MS,
      margin: { top: '0.78in', right: '0.62in', bottom: '0.78in', left: '0.62in' }, displayHeaderFooter: true,
      headerTemplate: headerTemplate(rendered.title), footerTemplate: footerTemplate(version),
    });
  } finally {
    if (typeof page?.close === 'function') {
      try { await page.close(); } catch { /* ignore close error */ }
    }
    if (typeof browser?.close === 'function') {
      try { await browser.close(); } catch { /* ignore close error */ }
    }
  }
}

module.exports = { renderStaffDocumentPdf };
