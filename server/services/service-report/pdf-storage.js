const crypto = require('crypto');
const {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} = require('@aws-sdk/client-s3');
const config = require('../../config');
const db = require('../../models/db');
const logger = require('../logger');
const { minutesFromElapsed } = require('../../utils/duration-minutes');
const { parseJsonObject } = require('../job-costing');
const { detectServiceLine } = require('./service-line-configs');
const { techFindingsCopyLive } = require('./tree-shrub-tech-findings');
const { resolveApplicatorFdacsId } = require('./report-data');
const { applyReportIdentitySnapshot } = require('./report-identity-snapshot');
const { formatTechnicianForCustomer } = require('../../utils/technician-name');

const FALLBACK_PDF_MARKER = 'Browser PDF rendering was unavailable';
const MIN_EXPECTED_REPORT_BYTES = 50000;
// Bump this whenever a global report-content rule changes so every cached PDF
// becomes a cache miss and re-renders. 20260619: WaveGuard-member reports now
// hide the per-visit "Time on site" duration. 20260705: headline carries the
// service type, contact block (name/email/phone/address) under the headline,
// Visit Timeline moved directly below Re-entry — all change rendered content.
// 20260709: report styling normalized onto the theme-doc tokens (type scale,
// spacing grid, eyebrow spec) — rendered output shifts, so re-render.
// 20260716: P1 data fixes change rendered content — the pressure trend is now
// bounded to visits before the report date and raw technician_notes no longer
// prints; PDFs cached before the fix would keep serving both (codex P1 #2797).
// 20260802: print-clean pass — quick-nav/ask chrome no longer renders in pdf
// mode, accordion "Details" chrome and the shell skip-link are print-hidden,
// product cards keep together across page breaks; cached PDFs would keep the
// old junk chrome without a re-render.
// 20260803: product-purpose copy now follows the recorded pest identity
// (product name / technician targets) instead of equipment keywords — cached
// PDFs would keep captioning cockroach gel as ant bait and fogged roach
// products as mosquito applications without a re-render.
// 20260804: the PDF artifact is now the work-order document layout
// (ServiceReportDocument) instead of a capture of the web report — every
// cached PDF must re-render. Supersedes p4 (whose bust this one subsumes).
// p6: relevance pass 2 (#3197) changes customer-visible copy (rain figure /
// drought reconciliation, precaution wording, applied-today sentence) on top
// of the document layout — supersedes p5-document, whose bust it subsumes.
// p7: the document now renders the provenance-safe recommendations
// section (#3516) — an older report with findings-derived or form
// recommendations must re-render on next open instead of serving the
// cached p6 object. Supersedes p6, whose bust it subsumes.
// p8: product-application identity moved to the shared
// lib/product-application.js rule (#3600) — an EPA-registered mosquito
// station now prints as an application and termite/rodent devices never
// do, on every line. Cached p7 objects for any line could carry the old
// product/EPA/precaution content, so they re-render on next open.
// Supersedes p7, whose bust it subsumes.
// p9: provenance-kept form observations now upgrade matching legacy bare
// finding rows for PDF rendering. Cached p8 PDFs can omit those governed
// observations, so every line re-renders on next open.
// Supersedes p8, whose bust it subsumes.
// p10: the document now prints the Poison Control line and the applicator's
// FDACS ID card number on reports that applied product (owner ruling
// 2026-09-26, F.S. 482.2265(1)(b)). Cached p9 objects carry neither line, so
// they re-render on next open. Supersedes p9, whose bust it subsumes.
// p11: every record's footer now links to the public Products & Safety page
// (owner 2026-09-28). Cached p10 objects lack the line, so they re-render on
// next open. Supersedes p10, whose bust it subsumes.
// p12: the lawn PDF prints the watering banner's one watering line
// (GATE_LAWN_WATERING_RULE) and drops the duplicate hero task for hold /
// water-in visits. Cached p11 objects carry the old list, so they re-render on
// next open. Supersedes p11, whose bust it subsumes.
// p13: the lawn PDF no longer prints the stock "No additional observations from
// the photo review." line under the service photos (photoSummary is null for
// that placeholder). Cached p12 objects still carry it, so they re-render on
// next open. Supersedes p12, whose bust it subsumes.
// p14: every unsigned service report adopts the owner-approved Field document
// shell (white masthead, ruled sections, blue page accent and quiet footer).
// Stored unsigned PDFs must re-render; signed/executed files remain pinned by
// their separate immutable document lifecycles.
// p15: a lawn PDF whose summary is the technician's report (summarySource
// 'technician_report') prints that report whole, not cut to the reconciled
// first sentence (ServiceReportDocument). Cached p14 objects carry the cut
// text, so they re-render on next open. Supersedes p14, whose bust it
// subsumes.
// p16: pest and mosquito PDFs print no protection status row or "strong position"
// line, no report prints the generated next step, and no report prints a pest
// pressure score, trend or meter (owner 2026-12-24). Cached
// p15 objects carry them, so they re-render on next open. Supersedes p15,
// whose bust it subsumes.
// p17: white cards on pale blue, no empty Conditions box, and a named link in
// place of the report's web address (owner 2026-12-25). Cached p16 objects
// carry the old layout, so they re-render on next open. Supersedes p16, whose
// bust it subsumes.
const SERVICE_REPORT_PDF_STORAGE_VERSION = 'p17-page-cards-20261225';

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId
    ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
    : undefined,
});

function assertPdfStorageConfigured() {
  if (!config.s3?.bucket) throw new Error('S3/R2 bucket not configured');
}

function reportPdfStorageKey(serviceRecordId, { visibilitySignature = '' } = {}) {
  if (!serviceRecordId) throw new Error('serviceRecordId is required');
  // visibilitySignature carries every setting and per-record part that changes
  // what the PDF shows (the callers compose it), so a change misses the cache
  // and re-renders.
  //
  // INVARIANT: apart from those parts the key is content-INSENSITIVE. The cache
  // hit check (pdf-queue.js / reports-public.js) only compares the stored key to
  // the expected key, so any code path that edits content the report renders —
  // technician notes, findings, products, areas, photos — MUST call
  // invalidateServiceReportPdfCache() after the edit, or the next view/email
  // keeps serving the stale cached PDF.
  const sigPart = visibilitySignature ? `-v${visibilitySignature}` : '';
  return `reports/${serviceRecordId}/report-${SERVICE_REPORT_PDF_STORAGE_VERSION}${sigPart}.pdf`;
}

// Older tree reports can contain hidden photo scores promoted to "healthy".
// Scope the content-version miss to tree/shrub PDFs; other lines keep their key.
//
// GATE_TS_TECH_FINDINGS_COPY changes what a tree/shrub PDF renders (the
// technician's decisions, the palm-crown rule), so while it is on the key
// carries it plus a content revision: flipping the gate misses incompatible
// stored PDFs, and gate off keeps today's exact signature (no mass
// invalidation while dark). Bump TS_TECH_FINDINGS_PDF_REVISION whenever that
// copy changes what the PDF shows.
const TS_TECH_FINDINGS_PDF_REVISION = 1;
function treeShrubReviewPdfSignature(service = {}) {
  const line = service.service_line || detectServiceLine(service.service_type);
  if (line !== 'tree_shrub') return '';
  // tsreview3 (2026-10-05): the PDF drops the clean-visit row beside a watch,
  // needs-attention or urgent V2 item; cached tree and shrub PDFs re-render once.
  // tsreview4 (2026-12-23): no score, score bar or score trend in the document.
  // tsreview5 (2026-12-23): the photo paragraph and captions pass the customer copy screen and state no rating.
  return `-tsreview5${techFindingsCopyLive() ? `-tsfind${TS_TECH_FINDINGS_PDF_REVISION}` : ''}`;
}

// Time-on-site correction key component (codex P2 #3152): nulling
// pdf_storage_key alone is not a durable invalidation — a render already in
// flight with the pre-correction record stores its output and writes the
// deterministic key back, and with no duration in the key that stale PDF
// reads as current forever. Folding the corrected value into the key fences
// it: the stale renderer computed its key from the OLD record, so its
// write-back no longer matches the expected key and the next view
// re-renders. Empty for every unadjusted record — no fleet-wide cache bust;
// only corrected records get a new key, one per corrected value. Must ride
// in EVERY composition site that builds the storage-key signature
// (pdf-queue renderAndStore + getOrRender, reports-public expected + store).
function timeOnSiteAdjustedPdfSignature(service) {
  try {
    const notes = typeof service?.structured_notes === 'string'
      ? JSON.parse(service.structured_notes)
      : (service?.structured_notes || {});
    if (notes?.timeOnSiteAdjusted !== true) return '';
    // Per-save revision (codex P2 #3152 round 18): a re-save of the SAME
    // minutes (repairing previously clamped end stamps) changes rendered
    // Time In/Out but not the value — with only the value in the key, a
    // stale in-flight render's write-back would re-occupy the deterministic
    // key after the PATCH nulled pdf_storage_key. The PATCH bumps
    // structured_notes.timeOnSiteRev on every save; records corrected
    // before the rev existed keep their value-only key (no cache bust).
    const rev = Number(notes.timeOnSiteRev);
    const revPart = Number.isFinite(rev) && rev > 0 ? `r${rev}` : '';
    return `-tos${minutesFromElapsed(notes.timeOnSite) || 0}${revPart}`;
  } catch {
    return '';
  }
}

// Re-entry correction key component (codex P1 PR #3180) — same stale-render
// fence as the time-on-site signature above: nulling pdf_storage_key alone
// lets an in-flight render that loaded the pre-correction advisory write the
// deterministic key back and serve the old re-entry guidance forever. The
// correction PATCH stamps structured_notes.reentryAdjusted and bumps
// structured_notes.reentryRev on EVERY save (structured_notes, not advisory,
// because every key composition site already loads structured_notes), so the
// stale renderer's key — computed from the old record — can no longer match.
// Empty for every uncorrected record: no fleet-wide cache bust. Must ride in
// EVERY composition site that builds the storage-key signature (pdf-queue
// renderAndStore + getOrRender, reports-public expected + store).
function reentryAdjustedPdfSignature(service) {
  try {
    const notes = typeof service?.structured_notes === 'string'
      ? JSON.parse(service.structured_notes)
      : (service?.structured_notes || {});
    if (notes?.reentryAdjusted !== true) return '';
    const rev = Number(notes.reentryRev);
    return Number.isFinite(rev) && rev > 0 ? `-rer${rev}` : '';
  } catch {
    return '';
  }
}

// Same stale-render fence for the bait station sections that joined this report after its first render
// (services/finished-together.js), and for a product corrected or taken off after it (visit-late-products.js). Empty on every other record.
function joinedReportPdfSignature(service) {
  const joined = require('../finished-together').joinedSections(service).map(({ recordId }) => `-jr${recordId.slice(0, 8)}`).join('');
  const rev = Number(parseJsonObject(service?.structured_notes).lateProductsRev);
  return rev > 0 ? `${joined}-lp${rev}` : joined;
}

// Applicator key component (Poison Control lane, codex r2+r3 on #5032).
// The document prints "Applicator: <technicianName> · FDACS ID card #<id>"
// (applicatorIdLine), so the key signs that exact pair — a corrected name
// or license must re-render a cached PDF. '' when no ID prints, so an
// ordinary record's key is unchanged. Hashed: the key rides download logs.
function applicatorLinePdfSignature(technicianName, fdacsId) {
  const id = String(fdacsId || '').trim();
  if (!id) return '';
  const name = String(technicianName || '').trim();
  return `-ap${crypto.createHash('sha1').update(`${name}|${id}`).digest('hex').slice(0, 8)}`;
}

// STORE side: the pair the render's own payload carried — never a re-read,
// so a license edit landing mid-render can't key old content as new (same
// contract as treatmentNarrativeRenderedSignature).
function applicatorRenderedPdfSignature(data) {
  return applicatorLinePdfSignature(data?.technicianName, data?.applicatorFdacsId);
}

// LOOKUP side: the same pair re-derived from the record by ONE loader every
// expected-key site calls, so no caller's row shape can drift from the
// payload's (codex r3: the queue's minimal row had no license fields and
// never matched). Mirrors report-data: technician join, identity-snapshot
// overlay, formatTechnicianForCustomer, resolveApplicatorFdacsId.
async function applicatorIdentityPdfSignature(serviceRecordId, knex = db) {
  try {
    if (!serviceRecordId) return '';
    const row = await knex('service_records')
      .leftJoin('technicians', 'service_records.technician_id', 'technicians.id')
      .where('service_records.id', serviceRecordId)
      .first(
        'service_records.service_date',
        'service_records.service_data',
        'technicians.name as technician_name',
        'technicians.fl_applicator_license as technician_fdacs_id',
        'technicians.license_expiry as technician_license_expiry',
      );
    if (!row) return '';
    const service = applyReportIdentitySnapshot(row);
    return applicatorLinePdfSignature(
      formatTechnicianForCustomer({
        name: service.technician_name,
        first_name: service.technician_first_name,
        last_name: service.technician_last_name,
      }),
      resolveApplicatorFdacsId(service.technician_fdacs_id, service.technician_license_expiry, service.service_date),
    );
  } catch {
    return ''; // an unreadable lookup misses the cache and re-renders
  }
}

// Drop the cached-PDF hint for a service record so the next render rebuilds it
// from live data. Best-effort: a failure here must never fail the content edit
// that triggered it (the renderer falls back to re-rendering on the next view).
async function invalidateServiceReportPdfCache(serviceRecordId, knex = db) {
  if (!serviceRecordId) return;
  try {
    await knex('service_records').where({ id: serviceRecordId }).update({ pdf_storage_key: null });
  } catch (err) {
    logger.warn(`[service-report-pdf-storage] cache invalidation failed for ${serviceRecordId}: ${err.message}`);
  }
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function putReportPdf(serviceRecordId, pdf, { visibilitySignature = '' } = {}) {
  assertPdfStorageConfigured();
  const key = reportPdfStorageKey(serviceRecordId, { visibilitySignature });
  await s3.send(new PutObjectCommand({
    Bucket: config.s3.bucket,
    Key: key,
    Body: pdf,
    ContentType: 'application/pdf',
    CacheControl: 'private, max-age=0, no-cache',
  }));
  return key;
}

async function headReportPdf(key) {
  if (!key) return null;
  assertPdfStorageConfigured();
  try {
    const head = await s3.send(new HeadObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
    }));
    return {
      size: head.ContentLength || 0,
      contentType: head.ContentType || null,
      lastModified: head.LastModified || null,
    };
  } catch (err) {
    if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

async function getReportPdf(key) {
  if (!key) return null;
  assertPdfStorageConfigured();
  try {
    const object = await s3.send(new GetObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
    }));
    return streamToBuffer(object.Body);
  } catch (err) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

function reportPdfBufferHasFallbackMarker(bytes) {
  if (!bytes) return true;
  const prefix = bytes.toString('utf8', 0, Math.min(bytes.length, 50000));
  return prefix.includes(FALLBACK_PDF_MARKER);
}

async function storedReportPdfLooksBroken(key) {
  if (!key) return true;
  const head = await headReportPdf(key);
  if (!head) return true;
  if (Number(head.size || 0) < MIN_EXPECTED_REPORT_BYTES) return true;
  const bytes = await getReportPdf(key);
  return reportPdfBufferHasFallbackMarker(bytes);
}

async function getHealthyStoredReportPdf(key) {
  if (!key) return null;
  try {
    const head = await headReportPdf(key);
    if (!head || Number(head.size || 0) < MIN_EXPECTED_REPORT_BYTES) return null;
    const bytes = await getReportPdf(key);
    if (reportPdfBufferHasFallbackMarker(bytes)) return null;
    return bytes;
  } catch (err) {
    logger.warn(`[service-report-pdf-storage] stored PDF read failed for ${key}: ${err.message}`);
    return null;
  }
}

module.exports = {
  FALLBACK_PDF_MARKER,
  MIN_EXPECTED_REPORT_BYTES,
  SERVICE_REPORT_PDF_STORAGE_VERSION,
  getHealthyStoredReportPdf,
  getReportPdf,
  headReportPdf,
  invalidateServiceReportPdfCache,
  putReportPdf,
  reportPdfBufferHasFallbackMarker,
  reportPdfStorageKey,
  storedReportPdfLooksBroken,
  timeOnSiteAdjustedPdfSignature,
  reentryAdjustedPdfSignature,
  joinedReportPdfSignature,
  treeShrubReviewPdfSignature,
  applicatorIdentityPdfSignature,
  applicatorRenderedPdfSignature,
};
