'use strict';

/**
 * One report per stop (GATE_ONE_REPORT_PER_STOP, owner 2027-01-02 "Okay, go": one short paragraph per stop with no
 * headings, covering every service done).
 *
 * The live report page leads with one paragraph for the whole stop and prints every finished service of the stop below
 * it. Whichever report link the customer opens, they get the whole stop. The visits stay separate: each keeps its own
 * record, link, price and invoice. Which services belong to a stop is stop-reports.js's rule, never decided here.
 *
 * No words are written here. The paragraph is made of sentences each report already prints: what was found and done goes
 * up, and the rest (what to expect, when to call) stays with its own service, without titles. Nothing is left out.
 *
 * Any doubt about another service (kept from the customer, a failed read) leaves it in the "Also at this visit" list
 * with its link, as before.
 */
const logger = require('../logger');
const { visitWasPerformed } = require('../visit-outcomes');
const { oneReportPerStopLive } = require('../../config/feature-gates');
const { sameStopPayload } = require('../stop-reports');

const LEAD_SENTENCES = 2;
const DASHBOARDS = ['pestReportV2', 'mosquitoReportV2', 'termiteReportV2', 'cockroachReportV2'];
// The offers and plan cards print once, with the report that was opened.
const PART_OPTIONS = {
  mode: 'live', lawnPhotoFindings: true, lawnLighting: true, lawnWateringCloseOut: true, lawnRainfastWatch: true, lawnWaterInRain: true,
  suppressedOrHeld: false,
};

// Cards about the home, the season or the technician, not about this service: the opened report prints them for the whole stop.
const printedOnce = (report) => ({
  ...report, reviewRequestEligible: false, reportRelevance: null, lawnProgramOverview: null, visitTimeline: { enabled: false }, stopPart: true,
  ...Object.fromEntries(DASHBOARDS.filter((key) => report[key]).map((key) => [key, { ...report[key], techCareCard: null, protectionStreak: null }])),
});

const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const sentencesOf = (text) => clean(text).split(/(?<=[.!?])(?<!\b(?:St|Dr|Mr|Mrs|Ms|No|vs|approx)\.)\s+(?=["“A-Z0-9])/).filter(Boolean);

// { lead, rest } of a text with no sections of its own.
function splitText(text) {
  const sentences = sentencesOf(text);
  return { lead: sentences.slice(0, LEAD_SENTENCES).join(' '), rest: sentences.slice(LEAD_SENTENCES).join(' ') };
}

function splitSections(sections) {
  const words = (keys) => sections.filter(({ key }) => keys.includes(key)).flatMap(({ paragraphs }) => paragraphs || []).join(' ');
  return { lead: clean(words(['whatWeFound', 'whatWeDid'])), rest: clean(words(['whatToExpect', 'whatsNext'])) };
}

// The text this report prints as its own account of the visit.
function printedText(data) {
  return clean(data.pestReportV2?.aiSummary?.body || data.mosquitoReportV2?.aiSummary?.body || data.summary);
}

const sectionsText = (sections) => clean(sections.flatMap(({ paragraphs }) => paragraphs || []).join(' '));

function splitReport(data) {
  const text = printedText(data);
  // The technician's own note is theirs whole; only the name signed under it is left off inside a shared paragraph.
  if (data.summaryIsOwnNote && text === clean(data.summary)) return { text, lead: text.replace(/\s+—\s+[^\s—]+$/, ''), rest: '' };
  const sections = data.reportSections;
  return { text, ...(sections?.length && sectionsText(sections) === text ? splitSections(sections) : splitText(text)) };
}

const withBody = (card, text, rest) => (card && clean(card.body) === text ? { ...card, body: rest || null, plain: true } : card);

// One part without a title: the page still knows the written report is shown, so it prints no second "What to expect" card.
const untitled = (text) => [{ key: 'whatsNext', title: null, paragraphs: [text] }];
function untitledSections(sections, text, rest) {
  const own = sectionsText(sections || []);
  const shown = own === text ? rest : own;
  return shown ? { reportSections: untitled(shown) } : {};
}

/** The report with `text` replaced by `rest` wherever it would print it, and no section titles. */
function withText(data, text, rest) {
  const { reportSections, ...kept } = data;
  const out = { ...kept, ...(reportSections?.length ? untitledSections(reportSections, text, rest) : {}), plainText: true };
  if (!text) return out;
  if (clean(out.summary) === text) Object.assign(out, { summary: rest || null, summaryIsOwnNote: rest === text && data.summaryIsOwnNote === true });
  for (const key of DASHBOARDS.filter((name) => out[name]?.aiSummary)) out[key] = { ...out[key], aiSummary: withBody(out[key].aiSummary, text, rest) };
  const card = (report) => (report?.todaysResult ? { ...report, todaysResult: withBody(report.todaysResult, text, rest) } : report);
  out.typedReport = card(out.typedReport);
  out.companionReports = (out.companionReports || []).map(card);
  return out;
}

/** What one service adds to the stop's paragraph ([{ text, ownNote }]), and its report without those words. */
function takeLead(data) {
  const own = splitReport(data);
  let report = withText(data, own.text, own.rest);
  // The technician's own note prints as they wrote it; the page tidies every other text, as on a report of one service.
  const leads = [{ text: own.lead, ownNote: data.summaryIsOwnNote === true && own.text === clean(data.summary) }];
  // A bait station visit finished with this one is a section of this report (finished-together.js): its result counts too.
  for (const { internalOnly, todaysResult } of report.companionReports) {
    const text = clean(todaysResult?.body);
    if (internalOnly || !text || text === own.rest) continue;
    const { lead, rest } = splitText(text);
    leads.push({ text: lead, ownNote: false });
    report = withText(report, text, rest);
  }
  return { lead: leads.filter(({ text }) => text), report };
}

/** The other finished services of the stop as [{ token, name, data }]. One that cannot be shown is left out. */
async function otherReports(services, { load, build, held }) {
  const reports = await Promise.all(services.filter(({ reportPath }) => reportPath).map(async ({ name, reportPath }) => {
    const token = reportPath.split('/').pop();
    try {
      const record = await load({ report_view_token: token });
      if (!record || await held(record)) return null;
      const data = await build(record, token, PART_OPTIONS);
      return data.internalOnly || data.commercialPartner ? null : { token, name, data, record };
    } catch (err) {
      logger.warn(`[stop-one-report] a service of the stop keeps its own page: ${err.code || err.name || 'error'}`);
      return null;
    }
  }));
  return reports.filter(Boolean);
}

/**
 * The live payload of a report as the whole stop's. `load(where)`, `build(record, token, options)`, `held(record)` are
 * the report route's own. `seen(record)` marks each other report shown as viewed, unless `track` is false (a staff view). Unchanged when the gate is off.
 */
async function asStopReport(data, { load, build, held, seen, track }) {
  if (!oneReportPerStopLive() || data.internalOnly || data.commercialPartner) return data;
  const listed = data.sameStopServices || [];
  // A visit the customer declined never leads a page that says the services are complete: it keeps its own.
  const performed = visitWasPerformed(data.visitOutcome);
  const others = await otherReports(performed ? listed : [], { load, build, held });
  const companions = performed ? (data.companionReports || []).filter(({ internalOnly }) => !internalOnly) : [];
  // One service: its own text as one paragraph, where it always was.
  if (!others.length && !companions.length) return withText(data, printedText(data), printedText(data));
  if (track) others.forEach(({ record }) => seen(record).catch(() => {}));
  const own = takeLead(data);
  const parts = others.map(({ token, name, data: other }) => {
    const { lead, report } = takeLead(other);
    return { token, name, lead, data: printedOnce(report) };
  });
  const shown = new Set(others.map(({ token }) => `/report/${token}`));
  const left = listed.filter(({ reportPath }) => !shown.has(reportPath));
  return {
    ...own.report,
    sameStopServices: left.length ? left : undefined,
    stopReport: {
      paragraph: [own, ...parts].flatMap(({ lead }) => lead),
      parts: parts.map(({ token, name, data: part }) => ({ token, name, data: part })),
    },
  };
}

/** The printed (PDF) payload with its text as one paragraph, without titles. Unchanged when the gate is off. */
function plainReport(data) {
  return oneReportPerStopLive() ? withText(data, printedText(data), printedText(data)) : data;
}

/** The stop's reports a question is asked about: [{ name, service, data }], the opened one first. */
async function reportsToAsk(service, data, { load, build, held, conn }) {
  const own = { name: data.serviceDisplayName || service.service_type, service, data };
  if (!oneReportPerStopLive() || data.commercialPartner || !visitWasPerformed(data.visitOutcome)) return [own];
  const { sameStopServices = [] } = await sameStopPayload(service, data, conn);
  const others = await otherReports(sameStopServices, { load, build, held });
  return [own, ...others.map(({ name, record, data: other }) => ({ name, service: record, data: other }))];
}

module.exports = { asStopReport, plainReport, reportsToAsk, sentencesOf, takeLead };
