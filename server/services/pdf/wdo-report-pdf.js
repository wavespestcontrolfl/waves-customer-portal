/**
 * FDACS-13645 Wood-Destroying Organisms Inspection Report — official PDF filler.
 *
 * Takes a `wdo_inspection` project's structured findings and stamps them onto
 * the genuine state form (server/assets/forms/fdacs-13645-fillable.pdf — the
 * decrypted, fillable AcroForm version of forms.fdacs.gov/13645.pdf). The
 * output is the real FDACS form, filled and flattened (locked) so it can be
 * filed / handed to a realtor or buyer.
 *
 * Signature protocol (Rule 5E-14.142, F.A.C. / Ch. 482.226, F.S.): the report
 * must carry the signature of the licensee/cardholder who performed the
 * inspection. We DO NOT auto-forge a signature — the printed name, ID-card
 * number, and date are filled, but the signature line is left blank for the
 * licensee to sign (wet or e-sign) before filing.
 *
 * Field mapping is intentionally defensive: a missing/renamed field in a future
 * form revision is logged and skipped, never thrown, so one bad field can't
 * fail the whole report.
 *
 * Long values never silently shrink/clip: free-text findings word-flow across
 * the form's printed lines at no smaller than FORM_FONT_FLOOR, and anything
 * that doesn't fit ends with a "(continued on attached page)" marker and is
 * printed in full on appended continuation page(s) — the mechanism the form
 * itself prescribes. All field text is WinAnsi-sanitized (sanitizeText), so
 * unicode/emoji typed on a phone can't make pdfDoc.save() throw.
 */

const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const logger = require('../logger');
const {
  WAVES_BUSINESS_NAME,
  WAVES_FDACS_LICENSE_NUMBER,
  WAVES_ADDRESS_LINE,
  WAVES_SUPPORT_PHONE_DISPLAY,
} = require('../../constants/business');
const { formatDisplayDate } = require('../../utils/date-only');
const {
  stripInternalFindingKeys,
  redactInspectionFeeCues,
  redactSpecificAmounts,
  resolveProjectRecordedFeeValues,
  projectTypeFreeTextKeys,
} = require('../project-types');

// The emailed/archived FDACS PDF is a customer deliverable — it gets the
// same internal-key strip + fee-cue scrub as the public /data payload, or a
// fee typed into the free-text comments prints into Section 5 even though
// the web rendering hides it (codex #2817). WDO is the fee-carrying type, so
// the value scrub is unconditional here. The FDACS-13645 form has no fee
// field of its own, and the disclosure-of-interest statements in comments
// don't carry amounts, so nothing the form REQUIRES is touched.
function customerSafeFindings(rawFindings, feeValues = []) {
  return stripInternalFindingKeys(asObject(rawFindings), {
    redactValues: true,
    feeValues,
    // value pass on free-prose fields only — a structured address can
    // legitimately contain the fee's digits ("175 Main Street")
    freeTextKeys: projectTypeFreeTextKeys('wdo_inspection'),
  }) || {};
}

const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'assets', 'forms', 'fdacs-13645-fillable.pdf');

let cachedTemplateBytes = null;
function loadTemplateBytes() {
  if (!cachedTemplateBytes) {
    cachedTemplateBytes = fs.readFileSync(TEMPLATE_PATH);
  }
  return cachedTemplateBytes;
}

function clean(value) {
  return String(value == null ? '' : value).trim();
}

function asObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

// Split "13649 Luxe Ave #110, Bradenton, FL 34211" into street / city-state-zip.
function splitCompanyAddress(line) {
  const raw = clean(line);
  const idx = raw.indexOf(',');
  if (idx < 0) return { street: raw, cityStateZip: '' };
  return {
    street: raw.slice(0, idx).trim(),
    cityStateZip: raw.slice(idx + 1).trim(),
  };
}

function displayDate(value) {
  if (!value) return '';
  return formatDisplayDate(value, { fallback: '' });
}

function joinMulti(value) {
  if (Array.isArray(value)) return value.filter(Boolean).join(', ');
  return clean(value);
}

function isTreatedAtInspection(findings) {
  return clean(findings?.treated_at_inspection).toLowerCase() === 'yes';
}

/**
 * Build the field value map: FDACS AcroForm field name -> value/instruction.
 * Text fields take a string. Checkboxes/radios are handled separately below.
 */
function buildTextValues({ findings, customer, project, applicator }) {
  const addr = splitCompanyAddress(WAVES_ADDRESS_LINE);
  const propertyAddress = clean(findings.property_address)
    || [customer?.address_line1, [customer?.city, customer?.state].filter(Boolean).join(', '), customer?.zip]
      .filter(Boolean).join(' ');
  const inspectionDate = displayDate(findings.inspection_date || project?.project_date || project?.created_at);
  const treated = isTreatedAtInspection(findings);
  const isSpotTreatment = treated && clean(findings.treatment_method).toLowerCase().includes('spot');

  return {
    // Section 1 — inspection company / inspector
    'Inspection Company Name': WAVES_BUSINESS_NAME,
    'Business License Number': WAVES_FDACS_LICENSE_NUMBER,
    'Company Address': addr.street,
    'Company City State and Zip Code': addr.cityStateZip,
    'Phone Number': WAVES_SUPPORT_PHONE_DISPLAY,
    'Date of Inspection': inspectionDate,
    'Print Name': clean(applicator.name),
    'ID Card No': clean(applicator.idCardNo),

    // Property + requester
    'Address of Property Inspected': propertyAddress,
    'addrofpropinspected': propertyAddress,
    'inspecdate8': inspectionDate,
    'Structures on Property Inspected': clean(findings.structures_inspected),
    'Name and Contact Information': clean(findings.requested_by),
    'Name and Contact Information if different from above': clean(findings.report_sent_to),

    // Section 4 — notice of inspection + treatment. The two "notice" blanks are
    // distinct on the form (verified against a self-labeled render of the
    // template's AcroForm):
    //   - "A Notice of Inspection has been affixed to the structure at: ___"
    //     is the field auto-named from the sentence that FOLLOWS the blank
    //     ("should be contacted ..."). Rule 5E-14.142 requires this location
    //     regardless of whether treatment occurred.
    //   - "Specify Treatment Notice Location: ___" is 'undefined_9'.
    //   - 'locationtreatment' is the description blank after the "Spot
    //     treatment" checkbox; populated only when treated at inspection with
    //     spot treatment.
    // All treatment-at-inspection fields are gated on treated_at_inspection=Yes
    // so stale edits can never stamp treatment details alongside "[x] No".
    'should be contacted for information on treatment history and any warranty or service agreement which may be in place':
      clean(findings.notice_location),
    'undefined_9': treated ? clean(findings.treatment_notice_location) : '',
    'locationtreatment': isSpotTreatment ? clean(findings.spot_treatment_location) : '',
    'comorgtreated': treated ? joinMulti(findings.organism_treated) : '',
    'pesticideused': treated ? clean(findings.pesticide_used) : '',
    'termscondtreat': treated ? clean(findings.treatment_terms) : '',

    'Date': inspectionDate,

    // Signature intentionally left blank — licensee signs before filing.
    // 'signaturelicensee': '',
  };
}

// Free-text findings that flow across the form's printed writing lines. Each
// section's lines are separate single-line AcroForm fields (names verified
// against a self-labeled render); text is word-flowed across them at no
// smaller than FORM_FONT_FLOOR, and anything that doesn't fit continues on an
// appended continuation page — the mechanism the form itself prescribes
// ("use additional page, if needed") — instead of pdf-lib auto-shrinking the
// whole value to an unreadable ~3pt and clipping the rest.
const LINE_POOLS = {
  live_wdo: {
    label: 'Section 2.B.1 - Live WDO(s) (common name of organism and location)',
    order: 20,
    fields: [
      'Common Name of Organism and Location  use additional page if needed',
      'undefined',
    ],
  },
  wdo_evidence: {
    label: 'Section 2.B.2 - Evidence of WDO(s) (common name, description and location)',
    order: 21,
    fields: [
      'Common Name Description and Location  Describe evidence',
      'use additional page if needed 1',
      'use additional page if needed 2',
    ],
  },
  wdo_damage: {
    label: 'Section 2.B.3 - Damage caused by WDO(s) (common name, description and location)',
    order: 22,
    fields: [
      'Common Name Description and Location of all visible damage  Describe damage',
      'use additional page if needed 1_2',
      'use additional page if needed 2_2',
      'use additional page if needed 3',
      'use additional page if needed 4',
      'use additional page if needed 5',
      'use additional page if needed 6',
      'use additional page if needed 7',
    ],
  },
  // Section 3 is NOT a LINE_POOLS entry — which of its five checkboxed rows
  // carries the text depends on which boxes are ticked. See
  // INACCESSIBLE_ROWS / fillInaccessibleAreas below.
  // "List what was observed" line 1 is the field auto-named from the label
  // text ('EVIDENCE of previous treatment observed'); the previously-mapped
  // 'treatment List what was observed' is its continuation line 2.
  previous_treatment_notes: {
    label: 'Section 4 - Previous treatment: what was observed',
    order: 40,
    fields: [
      'EVIDENCE of previous treatment observed',
      'treatment List what was observed',
    ],
  },
  // Comments line 1 is the field auto-named from the section header; the
  // previously-mapped 'Comments 1' is line 2.
  comments: {
    label: 'Section 5 - Comments',
    order: 50,
    fields: [
      'SECTION 5  COMMENTS AND FINANCIAL DISCLOSURE',
      'Comments 1',
      'Comments 2',
      'Comments 3',
      'Comments 4',
    ],
  },
};

// Section 3 has FIVE checkbox-labelled rows, each owning THREE writing lines.
// Field names were verified against the bundled template's widget geometry
// (page 2, y 685 down to 475) — they are NOT guessable from the names alone:
// each row's "SPECIFIC AREAS" line is the field the form's auto-namer took
// from the text above it ('not visible andor accessible ...' for Attic,
// 'undefined_2'..'undefined_5' for the rest), so the field literally called
// 'SPECIFIC AREAS_n' sits on the REASON line and 'REASON_n' on the row's
// third line. Mapping by name instead of geometry puts text a line low.
//
// The findings collect ONE free-text blob for all of Section 3. It is NOT
// parsed into per-row segments: eight review rounds on free-text category
// parsing each traded one mis-tick for another (a comma is both a list
// separator and a clause delimiter; a period ends a sentence, abbreviates a
// unit, and opens a decimal), and the final round produced an input that LOST
// a ticked box relative to the shipped rule. Ticks therefore keep the shipped
// permissive keyword rule (inaccessibleTickedKeys below), and the blob prints
// whole on the first ticked row instead of unconditionally on the Attic row.
const INACCESSIBLE_ROWS = [
  {
    key: 'attic',
    checkbox: 'Attic',
    fields: [
      'not visible andor accessible for inspection The descriptions and reasons for inaccessibility are stated below',
      'SPECIFIC AREAS',
      'REASON',
    ],
  },
  { key: 'interior', checkbox: 'Interior', fields: ['undefined_2', 'SPECIFIC AREAS_2', 'REASON_2'] },
  { key: 'exterior', checkbox: 'Exterior', fields: ['undefined_3', 'SPECIFIC AREAS_3', 'REASON_3'] },
  { key: 'crawlspace', checkbox: 'Crawlspace', fields: ['undefined_4', 'SPECIFIC AREAS_4', 'REASON_4'] },
  { key: 'other', checkbox: 'Other', fields: ['undefined_5', 'SPECIFIC AREAS_5', 'REASON_5'] },
];

// Continuation-page heading for Section 3 overflow — deliberately the section
// label, not a per-category one: the blob is one shared statement, so an
// "Interior (specific areas)" heading over it would misattribute the whole
// entry to one row.
const INACCESSIBLE_POOL = {
  label: 'Section 3 - Obstructions / inaccessible areas (specific areas and reasons)',
  order: 30,
};

/**
 * Which Section 3 boxes to tick, in form row order. This is the permissive
 * keyword rule that has always shipped, kept bit-for-bit so no input can lose
 * a checkbox (an unticked disclosed limitation on a signed FDACS filing):
 * every category the text mentions anywhere is ticked, and Other is ticked
 * for an "other:" convention or when nothing matched. The same list drives
 * checkboxes AND text placement so a tick and its text cannot drift apart.
 * The word "None" alone names no area, so it marks nothing (owner 2026-12-30).
 */
function inaccessibleTickedKeys(findings) {
  const inacc = clean(findings.inaccessible_areas).toLowerCase();
  if (!inacc || /^none\.?$/.test(inacc)) return [];
  const keys = [];
  if (inacc.includes('attic')) keys.push('attic');
  if (inacc.includes('interior') || /\bgarage\b/.test(inacc)) keys.push('interior');
  if (inacc.includes('exterior')) keys.push('exterior');
  if (inacc.includes('crawl')) keys.push('crawlspace');
  if (inacc.includes('other') || !keys.length) keys.push('other');
  return keys;
}

// Findings-driven single-blank fields: fitted at FORM_FONT_FLOOR (or an
// explicit minFontSize floor for ultra-narrow Section 4 blanks) with overflow
// onto the continuation page. Value `null` = fit/truncate but don't record a
// continuation entry (footer duplicates of fields recorded once already).
const FITTED_FIELDS = {
  'Address of Property Inspected': { label: 'Section 1 - Address of property inspected', order: 10 },
  'addrofpropinspected': null,
  'Structures on Property Inspected': { label: 'Section 1 - Structure(s) on property inspected', order: 11 },
  'Name and Contact Information': { label: 'Section 1 - Inspection and report requested by', order: 12 },
  'Name and Contact Information if different from above': { label: 'Section 1 - Report sent to requestor and to', order: 13 },
  'Print Name': { label: 'Section 1 - Inspector printed name', order: 14, minFontSize: 7 },
  'ID Card No': { label: 'Section 1 - Inspector ID card number', order: 15, minFontSize: 7 },
  'should be contacted for information on treatment history and any warranty or service agreement which may be in place':
    { label: 'Section 4 - Notice of Inspection affixed to the structure at', order: 41 },
  'comorgtreated': { label: 'Section 4 - Common name of organism treated', order: 42 },
  'pesticideused': { label: 'Section 4 - Name of pesticide used', order: 43, minFontSize: 6.5 },
  'termscondtreat': { label: 'Section 4 - Terms and conditions of treatment', order: 44, minFontSize: 6.5 },
  'locationtreatment': { label: 'Section 4 - Spot treatment location', order: 45 },
  'undefined_9': { label: 'Section 4 - Treatment notice location', order: 46 },
};

// Every FDACS field is a single-line text box, so newlines from the findings
// textareas become "; " separators when a value lands in one blank (the line
// pools convert them to real line breaks instead).
function formText(value) {
  return clean(sanitizeText(value));
}

function setText(form, name, value) {
  const v = formText(value).replace(/\s*\n+\s*/g, '; ');
  if (!v) return;
  try {
    const field = form.getTextField(name);
    field.setText(v);
  } catch (err) {
    logger.warn(`[wdo-pdf] text field skipped "${name}": ${err.message}`);
  }
}

// Smallest acceptable rendered size on the official form. pdf-lib's auto-size
// picks the largest size that fits, so guaranteeing the content FITS at the
// floor guarantees it renders at or above it — the old behavior crammed the
// full value in and let auto-size shrink to ~3pt before clipping the rest.
const FORM_FONT_FLOOR = 8;
// Progressively shorter continuation markers — narrow blanks (e.g. the 120pt
// Terms-and-Conditions box) get a shorter one so the line still carries
// meaningful content.
const CONTINUATION_SUFFIXES = [
  '... (continued on attached page)',
  '... (see attached page)',
  '... (cont.)',
];
// For unlabeled footer duplicates: plain truncation with no attached-page
// promise (no continuation entry is recorded for them).
const PLAIN_SUFFIXES = ['...'];

function fieldLineWidth(field) {
  const widget = field.acroField.getWidgets()[0];
  const rect = widget ? widget.getRectangle() : { width: 0 };
  // Leave a few points for the border + text padding pdf-lib applies.
  return Math.max(20, rect.width - 6);
}

// Drop trailing words until `text + suffix` fits the width at the floor size,
// trying each suffix candidate in order (longest first); a single over-wide
// token falls back to a character cut with the shortest suffix.
function cutToFit(text, font, maxWidth, suffixes, fontSize = FORM_FONT_FLOOR) {
  for (const suffix of suffixes) {
    let cut = text;
    while (cut && font.widthOfTextAtSize(`${cut} ${suffix}`, fontSize) > maxWidth) {
      const shorter = cut.replace(/\s*\S+$/, '');
      if (shorter === cut) { cut = ''; break; }
      cut = shorter;
    }
    if (cut) return `${cut} ${suffix}`;
  }
  const suffix = suffixes[suffixes.length - 1];
  let cut = text;
  while (cut.length > 1 && font.widthOfTextAtSize(`${cut} ${suffix}`, fontSize) > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return cut ? `${cut} ${suffix}` : suffix;
}

// Fill a single blank, guaranteeing at-least-floor rendering: if the value
// doesn't fit on the line at the field's font floor, the line ends with a
// continuation marker and the full value is recorded for the continuation
// page. `spec` null = unlabeled footer duplicate: it truncates with a plain
// ellipsis — never an attached-page promise, because no continuation entry is
// recorded for it (the labeled main field records its own when IT overflows,
// and the two have different widths, so one can overflow without the other).
function fillFittedText(form, font, name, value, spec, overflows) {
  const text = formText(value).replace(/\s*\n+\s*/g, '; ');
  if (!text) return;
  let field;
  try {
    field = form.getTextField(name);
  } catch (err) {
    logger.warn(`[wdo-pdf] text field skipped "${name}": ${err.message}`);
    return;
  }
  const floor = spec?.minFontSize || FORM_FONT_FLOOR;
  const maxWidth = fieldLineWidth(field);
  if (font.widthOfTextAtSize(text, floor) <= maxWidth) {
    field.setText(text);
    return;
  }
  if (!spec) {
    field.setText(cutToFit(text, font, maxWidth, PLAIN_SUFFIXES, floor));
    return;
  }
  field.setText(cutToFit(text, font, maxWidth, CONTINUATION_SUFFIXES, floor));
  overflows.push({ label: spec.label, order: spec.order, text });
}

// Word-flow a findings value across a section's printed writing lines (each a
// separate AcroForm field with its own width). Newlines in the value force a
// new line. If the pool runs out of lines, the last one ends with the
// continuation marker and the FULL value is recorded for the continuation
// page, so the attached page reads complete rather than starting mid-sentence.
function fillLinePool(form, font, pool, value, overflows) {
  const text = formText(value);
  if (!text) return;
  const fields = [];
  for (const name of pool.fields) {
    try {
      fields.push(form.getTextField(name));
    } catch (err) {
      logger.warn(`[wdo-pdf] pool line skipped "${name}": ${err.message}`);
    }
  }
  if (!fields.length) {
    overflows.push({ label: pool.label, order: pool.order, text });
    return;
  }
  const widths = fields.map(fieldLineWidth);

  const tokens = [];
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (tokens.length && words.length) tokens.push({ lineBreak: true });
    for (const word of words) tokens.push({ word });
  }

  const lines = fields.map(() => '');
  let ti = 0;
  for (let li = 0; li < lines.length && ti < tokens.length;) {
    const token = tokens[ti];
    if (token.lineBreak) {
      li += 1;
      ti += 1;
      continue;
    }
    const candidate = lines[li] ? `${lines[li]} ${token.word}` : token.word;
    if (font.widthOfTextAtSize(candidate, FORM_FONT_FLOOR) <= widths[li]) {
      lines[li] = candidate;
      ti += 1;
    } else if (!lines[li]) {
      // Single token wider than the whole line — hard-split it.
      let fit = token.word.length;
      while (fit > 1 && font.widthOfTextAtSize(token.word.slice(0, fit), FORM_FONT_FLOOR) > widths[li]) fit -= 1;
      lines[li] = token.word.slice(0, fit);
      tokens[ti] = { word: token.word.slice(fit) };
      li += 1;
    } else {
      li += 1;
    }
  }

  if (ti < tokens.length) {
    const last = lines.length - 1;
    lines[last] = cutToFit(lines[last], font, widths[last], CONTINUATION_SUFFIXES);
    overflows.push({ label: pool.label, order: pool.order, text });
  }

  lines.forEach((line, idx) => {
    if (line) fields[idx].setText(line);
  });
}

function checkBox(form, name) {
  try {
    form.getCheckBox(name).check();
  } catch (err) {
    logger.warn(`[wdo-pdf] checkbox skipped "${name}": ${err.message}`);
  }
}

function selectRadio(form, name, option) {
  try {
    form.getRadioGroup(name).select(option);
  } catch (err) {
    logger.warn(`[wdo-pdf] radio skipped "${name}"=${option}: ${err.message}`);
  }
}

/**
 * Section 3: the whole blob prints on the FIRST ticked row's writing lines
 * (overflowing to the continuation page like every other pool). When Attic is
 * ticked that is exactly the shipped behavior; when it isn't, the text now
 * sits beside a box that is actually ticked instead of on the empty Attic row.
 */
function fillInaccessibleAreas(form, font, findings, overflows) {
  const [firstKey] = inaccessibleTickedKeys(findings);
  if (!firstKey) return;
  const row = INACCESSIBLE_ROWS.find((r) => r.key === firstKey);
  fillLinePool(form, font, { ...INACCESSIBLE_POOL, fields: row.fields }, findings.inaccessible_areas, overflows);
}

function applyCheckboxes(form, findings) {
  // Section 2 finding (mutually exclusive checkboxes on the form)
  const finding = clean(findings.wdo_finding).toLowerCase();
  if (finding.startsWith('no visible')) {
    checkBox(form, 'NO visible signs of WDOs live evidence or damage observed');
  } else if (finding.startsWith('visible')) {
    checkBox(form, 'VISIBLE evidence of WDOs was observed as follows');
    // Tick the sub-findings that actually have content.
    if (clean(findings.live_wdo)) checkBox(form, '1 LIVE WDOs');
    if (clean(findings.wdo_evidence)) {
      checkBox(form, '2 EVIDENCE of WDOs dead wooddestroying insects or insect parts frass shelter tubes exit holes or other evidence');
    }
    if (clean(findings.wdo_damage)) checkBox(form, '3 DAMAGE caused by WDOs was observed and noted as follows');
  }

  // Inaccessible / obstructed areas — the same tick list that decides where
  // the text prints (see fillInaccessibleAreas).
  for (const key of inaccessibleTickedKeys(findings)) {
    checkBox(form, INACCESSIBLE_ROWS.find((r) => r.key === key).checkbox);
  }

  // Previous treatment evidence (Yes/No radio)
  const prev = clean(findings.previous_treatment_evidence).toLowerCase();
  if (prev === 'yes') selectRadio(form, 'evidprevtreat', 'Yes');
  else if (prev === 'no') selectRadio(form, 'evidprevtreat', 'No');

  // Treated at time of inspection (Yes_2/No_2 radio) + treatment method
  // checkboxes gated strictly on treated === 'yes' so stale method values
  // never tick "[x] Spot treatment" or "[x] Whole structure" beside "[x] No".
  const treated = clean(findings.treated_at_inspection).toLowerCase();
  if (treated === 'yes') {
    selectRadio(form, 'cotreatatinspect', 'Yes_2');
    const method = clean(findings.treatment_method).toLowerCase();
    if (method.includes('whole')) checkBox(form, 'Whole structure');
    if (method.includes('spot')) checkBox(form, 'Spot treatment');
  } else if (treated === 'no') {
    selectRadio(form, 'cotreatatinspect', 'No_2');
  }
}

/**
 * Resolve the inspector identity for Section 1. Falls back through the
 * project's stored tech identity and structured findings.
 */
function resolveApplicator({ project = {}, findings = {} }) {
  return {
    name: clean(
      findings.inspector_name
      || findings.applicator_name
      || project.tech_name
      || project.technician_name,
    ),
    idCardNo: clean(findings.applicator_fdacs_id || findings.inspector_id_card),
  };
}

/**
 * Build the filled, flattened FDACS-13645 PDF as a Buffer.
 * @param {object} args
 * @param {object} args.project    projects row (findings may be JSON string)
 * @param {object} args.customer   customers row (for address fallback)
 * @param {object} [args.applicator]  resolved inspector identity ({ name, idCardNo }).
 *   The WDO findings don't collect the inspector and a plain `db('projects')`
 *   load has no `tech_name`, so callers resolve the technician and pass it in;
 *   we fall back to the project/findings only if it's omitted.
 */
async function resolveWdoPdfFeeValues(project, feeValuesOverride, signature) {
  if (Array.isArray(feeValuesOverride)) return feeValuesOverride;
  if (Array.isArray(signature?.feeValues)) return signature.feeValues;
  return resolveProjectRecordedFeeValues(project);
}

async function buildWdoReportPDFBuffer({ project, customer, applicator: applicatorOverride, signature, photos = [], feeValues: feeValuesOverride = null } = {}) {
  if (!project) throw new Error('project required for WDO report PDF');
  const feeValues = await resolveWdoPdfFeeValues(project, feeValuesOverride, signature);
  const findings = customerSafeFindings(project.findings, feeValues);
  const resolved = resolveApplicator({ project, findings });
  const applicator = {
    name: clean(applicatorOverride?.name) || resolved.name,
    idCardNo: clean(applicatorOverride?.idCardNo) || resolved.idCardNo,
  };

  const pdfDoc = await PDFDocument.load(loadTemplateBytes());
  const form = pdfDoc.getForm();
  // Helvetica is the template's appearance font, so measuring with it tells us
  // exactly what pdf-lib's auto-size will be able to fit at render time.
  const measureFont = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const overflows = [];
  const textValues = buildTextValues({ findings, customer, project, applicator });
  for (const [name, value] of Object.entries(textValues)) {
    if (name in FITTED_FIELDS) {
      fillFittedText(form, measureFont, name, value, FITTED_FIELDS[name], overflows);
    } else {
      setText(form, name, value);
    }
  }
  for (const [key, pool] of Object.entries(LINE_POOLS)) {
    fillLinePool(form, measureFont, pool, findings[key], overflows);
  }
  fillInaccessibleAreas(form, measureFont, findings, overflows);
  applyCheckboxes(form, findings);

  // Stamp the licensee e-signature into the signature field BEFORE flattening,
  // if one was captured. The image is drawn onto the page (independent of the
  // form field), so it survives flatten(). A failure here is fatal — the send
  // gate treats the project as signed, so we must not silently emit an unsigned
  // form instead.
  if (signature?.image) {
    try {
      await stampSignature(pdfDoc, form, signature);
    } catch (err) {
      throw new Error(`WDO signature could not be stamped: ${err.message}`);
    }
  }

  // Flatten so the filed report is read-only. Fatal on failure: an editable
  // AcroForm must never be emailed as the official filing (the send routes
  // catch this and abort with "nothing was sent").
  try {
    form.flatten();
  } catch (err) {
    throw new Error(`WDO form could not be locked (flatten failed): ${err.message}`);
  }

  // Continuation page(s) for anything that didn't fit its printed lines at a
  // readable size — the "additional page" the form itself prescribes. Added
  // before the photo addendum so the filing reads form → text → photos.
  // Fatal on failure: the form now carries "(continued on attached page)"
  // markers, so emitting it WITHOUT the attached page would truncate findings
  // on a legal filing.
  if (overflows.length) {
    await appendContinuationPages(pdfDoc, {
      entries: overflows.sort((a, b) => (a.order || 0) - (b.order || 0)),
      propertyAddress: clean(textValues['Address of Property Inspected']),
      inspectionDate: clean(textValues['Date of Inspection']),
    });
  }

  // Append the Supplemental Photo Addendum (2 captioned photos per page).
  // Fail closed if the photo addendum fails to render or embeds zero photos
  // when photos were supplied — never silently email a signed legal filing
  // missing its entire photo addendum.
  if (Array.isArray(photos) && photos.length) {
    await appendPhotoAddendum(pdfDoc, {
      photos,
      feeValues,
      propertyAddress: clean(textValues['Address of Property Inspected']),
    });
  }

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

// Decode a base64 PNG/JPEG data URL or raw base64 string into a Buffer.
function decodeImageInput(input) {
  if (Buffer.isBuffer(input)) return input;
  const str = String(input || '');
  const m = str.match(/^data:(image\/[a-z+]+);base64,(.*)$/i);
  const b64 = m ? m[2] : str;
  return Buffer.from(b64, 'base64');
}

async function embedImageAuto(pdfDoc, buffer, contentType) {
  const type = String(contentType || '').toLowerCase();
  // PNG magic: 89 50 4E 47
  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (type.includes('png') || isPng) return pdfDoc.embedPng(buffer);
  return pdfDoc.embedJpg(buffer); // pdf-lib supports png + jpg only
}

// Draw the captured signature image into the FDACS 'signaturelicensee' field.
async function stampSignature(pdfDoc, form, signature) {
  const buffer = decodeImageInput(signature.image);
  const png = await embedImageAuto(pdfDoc, buffer, signature.contentType || 'image/png');
  const field = form.getTextField('signaturelicensee');
  const widget = field.acroField.getWidgets()[0];
  const rect = widget.getRectangle();
  const page = findWidgetPage(pdfDoc, widget) || pdfDoc.getPages()[pdfDoc.getPageCount() - 1];
  // Fit inside the field box, preserving aspect, with a little vertical padding.
  const maxW = rect.width - 4;
  const maxH = rect.height - 2;
  const scale = Math.min(maxW / png.width, maxH / png.height);
  const w = png.width * scale;
  const h = png.height * scale;
  page.drawImage(png, { x: rect.x + 2, y: rect.y + (rect.height - h) / 2, width: w, height: h });
}

function findWidgetPage(pdfDoc, widget) {
  let pageRef = null;
  try { pageRef = widget.P(); } catch { pageRef = null; }
  if (!pageRef) return null;
  for (const page of pdfDoc.getPages()) {
    if (page.ref === pageRef) return page;
  }
  return null;
}

function sanitizeText(value) {
  // StandardFonts (WinAnsi) can't encode arbitrary unicode — one emoji typed
  // into a findings field on a phone would make pdfDoc.save() throw and the
  // whole report unsendable. Decompose accents, replace common smart
  // punctuation, and drop anything else outside the safe range (newlines
  // survive; callers decide whether they become line breaks or separators).
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // combining marks left by NFKD (é -> e)
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[•·∙●▪]/g, '-')
    .replace(/…/g, '...')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\x20-\x7E\n]/g, '');
}

function wrapText(text, font, size, maxWidth) {
  const words = sanitizeText(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function drawSubHeaderWithPageLabel(page, { sub, pageLabel, font, pageW, margin, startY, color }) {
  const pageLabelW = font.widthOfTextAtSize(pageLabel, 10);
  const labelX = pageW - margin - pageLabelW;
  const maxSubW = Math.max(80, labelX - margin - 14);
  const wrapped = wrapText(sub, font, 10, maxSubW);
  const lines = wrapped.length ? wrapped : [''];
  let lineY = startY;
  lines.forEach((line, idx) => {
    const lineW = font.widthOfTextAtSize(line, 10);
    const centeredX = (pageW - lineW) / 2;
    const useCenter = lines.length === 1 && centeredX >= margin && centeredX + lineW <= labelX - 12;
    page.drawText(line, { x: useCenter ? centeredX : margin, y: lineY, size: 10, font, color });
    if (idx === 0) page.drawText(pageLabel, { x: labelX, y: lineY, size: 10, font, color });
    if (idx < lines.length - 1) lineY -= 12;
  });
  const ruleY = lineY - 10;
  page.drawLine({ start: { x: margin, y: ruleY }, end: { x: pageW - margin, y: ruleY }, thickness: 0.75, color });
  return ruleY - 20;
}

/**
 * Append continuation page(s) carrying the complete text of every entry that
 * could not fit its printed form lines at a readable size. The FDACS-13645
 * itself prescribes this ("use additional page, if needed"); the form lines
 * end with "(continued on attached page)" wherever an entry overflows.
 * @param {Array<{ label:string, order:number, text:string }>} entries
 */
async function appendContinuationPages(pdfDoc, { entries, propertyAddress, inspectionDate }) {
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN = 54;
  const contentW = PAGE_W - MARGIN * 2;
  const gray = rgb(0.4, 0.4, 0.4);

  let page = null;
  let y = 0;
  let pageNum = 0;
  const newPage = () => {
    pageNum += 1;
    page = pdfDoc.addPage([PAGE_W, PAGE_H]);
    const title = 'WDO INSPECTION REPORT - CONTINUATION PAGE';
    const titleW = bold.widthOfTextAtSize(title, 14);
    page.drawText(title, { x: (PAGE_W - titleW) / 2, y: PAGE_H - 50, size: 14, font: bold });
    const sub = sanitizeText(
      `FDACS-13645 - ${propertyAddress || ''}${inspectionDate ? ` - Inspected ${inspectionDate}` : ''}`,
    );
    y = drawSubHeaderWithPageLabel(page, {
      sub,
      pageLabel: `Page C-${pageNum}`,
      font,
      pageW: PAGE_W,
      margin: MARGIN,
      startY: PAGE_H - 66,
      color: gray,
    });
  };
  newPage();

  const note = 'Complete text of entries marked "(continued on attached page)" on the form:';
  page.drawText(note, { x: MARGIN, y, size: 9, font, color: gray });
  y -= 20;

  const drawLines = (lines, useFont, size, color) => {
    for (const ln of lines) {
      if (y < MARGIN + size) newPage();
      if (ln) page.drawText(ln, { x: MARGIN, y, size, font: useFont, color });
      y -= size + 4;
    }
  };

  for (const entry of entries) {
    if (y < MARGIN + 40) newPage();
    drawLines(wrapText(entry.label, bold, 11, contentW), bold, 11, rgb(0, 0, 0));
    const paragraphs = sanitizeText(entry.text).split('\n');
    for (const para of paragraphs) {
      const lines = para.trim() ? wrapText(para, font, 10, contentW) : [''];
      drawLines(lines, font, 10, rgb(0.1, 0.1, 0.1));
    }
    y -= 10;
  }
}

/**
 * Append "SUPPLEMENTAL PHOTO ADDENDUM" pages — 2 photos per page, each with a
 * "Photo N - {caption}" line, matching the supplied sample format.
 * @param {Array<{ buffer?:Buffer, image?:string, contentType?:string, caption?:string }>} photos
 */
async function appendPhotoAddendum(pdfDoc, { photos, propertyAddress, feeValues = [] }) {
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN = 54;
  const contentW = PAGE_W - MARGIN * 2;
  const gray = rgb(0.4, 0.4, 0.4);

  // Each page holds 2 photo slots below the header (computed per page so wrapped headers never collide).
  const captionH = 28;

  let photoNum = 0;
  let embeddedCount = 0;
  let addendumPage = 0;
  for (let i = 0; i < photos.length; i += 2) {
    addendumPage += 1;
    const page = pdfDoc.addPage([PAGE_W, PAGE_H]);

    // Header
    const title = 'SUPPLEMENTAL PHOTO ADDENDUM';
    const titleW = bold.widthOfTextAtSize(title, 14);
    page.drawText(title, { x: (PAGE_W - titleW) / 2, y: PAGE_H - 50, size: 14, font: bold });
    const sub = sanitizeText(`WDO Inspection Report - ${propertyAddress || ''}`);
    const headerBottom = drawSubHeaderWithPageLabel(page, {
      sub,
      pageLabel: `Page A-${addendumPage}`,
      font,
      pageW: PAGE_W,
      margin: MARGIN,
      startY: PAGE_H - 66,
      color: gray,
    });
    const slotH = (headerBottom - MARGIN) / 2;
    const imgBoxH = slotH - captionH;

    for (let s = 0; s < 2; s += 1) {
      const photo = photos[i + s];
      if (!photo) break;
      photoNum += 1;
      const slotTop = headerBottom - s * slotH;
      const imgBottom = slotTop - imgBoxH;

      try {
        const buffer = photo.buffer || decodeImageInput(photo.image);
        const img = await embedImageAuto(pdfDoc, buffer, photo.contentType);
        const scale = Math.min(contentW / img.width, imgBoxH / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        page.drawImage(img, { x: (PAGE_W - w) / 2, y: imgBottom + (imgBoxH - h), width: w, height: h });
        embeddedCount += 1;
      } catch (err) {
        logger.warn(`[wdo-pdf] could not embed addendum photo ${photoNum}: ${err.message}`);
        page.drawText(`[Photo ${photoNum} unavailable]`, { x: MARGIN, y: imgBottom + imgBoxH / 2, size: 10, font, color: gray });
      }

      // Caption under the image — technician free text, so it gets the same
      // cue+value scrub as the findings this PDF prints (codex #2817: this
      // archive is stamped pdf_renderer, so it MUST actually be clean). WDO
      // is the fee-carrying type and this builder is WDO-only.
      let safeCaption = redactInspectionFeeCues(photo.caption || '');
      if (feeValues.length) safeCaption = redactSpecificAmounts(safeCaption, feeValues);
      const captionText = `Photo ${photoNum} - ${safeCaption}`.trim();
      const lines = wrapText(captionText, font, 9, contentW).slice(0, 2);
      let cy = imgBottom - 12;
      for (const ln of lines) {
        page.drawText(ln, { x: MARGIN, y: cy, size: 9, font, color: rgb(0.1, 0.1, 0.1) });
        cy -= 11;
      }
    }
  }
  if (photos.length > 0 && embeddedCount === 0) {
    throw new Error('WDO photo addendum could not embed any inspection photos');
  }
}

module.exports = {
  buildWdoReportPDFBuffer,
  // exported for tests
  _private: {
    splitCompanyAddress,
    resolveApplicator,
    buildTextValues,
    customerSafeFindings,
    decodeImageInput,
    wrapText,
    sanitizeText,
    cutToFit,
    LINE_POOLS,
    FITTED_FIELDS,
    inaccessibleTickedKeys,
    fillInaccessibleAreas,
    INACCESSIBLE_ROWS,
  },
};
