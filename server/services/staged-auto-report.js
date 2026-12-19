// server/services/staged-auto-report.js
//
// PR 2A (GATE_FAST_COMPLETE_ONE_TAP_SEND, owner 2026-12-08 "all rec"):
// Deferred commit-time voice-facts / lane-facts extraction and report generation
// for 1-tap Screen 1 "Complete & send" closeouts.
//
// Runs ONLY inside staged-service-completion.commitClaimedRow (when the 60s Undo
// hold expires or the tech taps Send now), NEVER during staging — so tapping Undo
// spends zero AI tokens and sends zero SMS/Stripe charges.
//
// Reuses the canonical voice-facts, lane-facts, report-own-note-writer, and
// POST /admin/schedule/generate-report handlers and wording screens with zero
// duplicated prompts.
const db = require('../models/db');
const logger = require('./logger');
const { readVoiceFacts } = require('./visit-voice-facts');
const { readLaneFacts } = require('./visit-lane-facts');
const { cleanReportNote } = require('./service-report/report-own-note-writer');
const { buildReportCopyContext } = require('./service-report/report-copy-context');
const { lowercaseGermanRoach, writerRulesRejection } = require('./service-report/report-writer-rules');
const CompletionRecap = require('./completion-recap');
const { etDateString, dateOnlyString } = require('../utils/datetime-et');

const EXTERIOR_ONLY_AUTO_LANES = new Set(['mosquito', 'fire_ant']);
const MIN_AI_REPORT_WORDS = 8;
// Canonical sweep action matching client/src/lib/pest-sweep-action.js & server/config/protocols.json.
const PEST_SWEEP_ACTION = {
  label: 'Swept eaves, window frames, door frames, and lanai',
  scope: 'exterior',
  treatmentApplied: false,
};

function countNoteWords(note) {
  return String(note || '').trim().split(/\s+/).filter(Boolean).length;
}

function isAutoReportModeAllowed(mode, lane) {
  if (!mode) return true;
  return mode === 'lane' && EXTERIOR_ONLY_AUTO_LANES.has(String(lane || '').trim());
}

function applyResolvedMethodRate(next, meta, sprayMethod) {
  const hasMethodRates = meta && (Object.prototype.hasOwnProperty.call(meta, 'spotRate') || Object.prototype.hasOwnProperty.call(meta, 'perimeterRate'));
  if (!hasMethodRates) return;
  const chosen = sprayMethod === 'perimeter_spray' ? meta.perimeterRate : meta.spotRate;
  if (chosen && Number(chosen.rate) > 0 && chosen.rateUnit) {
    next.rate = Number(chosen.rate);
    next.rateUnit = chosen.rateUnit;
  } else {
    delete next.rate;
    delete next.rateUnit;
  }
}

function patchVoiceProductRow(row, { meta, sprayMethod, perimeterFeet, pests, applicationArea }) {
  const next = { ...row };
  if (meta && meta.followsVisitMethod && !meta.methodInput) {
    next.applicationMethod = sprayMethod;
    applyResolvedMethodRate(next, meta, sprayMethod);
  }
  if (next.applicationMethod === 'perimeter_spray') {
    if (perimeterFeet) {
      next.areaValue = perimeterFeet;
      next.areaUnit = 'linear_ft';
    }
  } else if (next.areaUnit === 'linear_ft') {
    delete next.areaValue;
    delete next.areaUnit;
  }
  if (pests.length && (!Array.isArray(next.targets) || !next.targets.length)) {
    next.targets = pests;
  }
  if (applicationArea && !next.applicationArea) {
    next.applicationArea = applicationArea;
  }
  return next;
}

const asList = (v) => (Array.isArray(v) ? v : []);

function applyVoiceFactsToBody(baseBody, autoCtx, facts) {
  const src = facts || {};
  const ctx = autoCtx || {};
  const areas = asList(src.areas);
  const pests = asList(src.pests);
  const sprayMethod = src.spray === 'perimeter' ? 'perimeter_spray' : 'spot_treatment';
  const metaById = new Map(asList(ctx.productMeta).map((m) => [String(m.productId), m]));
  const perimeterFeet = Number(ctx.perimeterFeet) > 0 ? Number(ctx.perimeterFeet) : null;
  // Multi-area evidence stays at the visit level (areasServiced), matching
  // recordedApplication in FastCompleteSheet.jsx (product area only when 1 area).
  const applicationArea = areas.length === 1 ? areas[0] : '';
  const products = asList(baseBody.products).map((row) => patchVoiceProductRow(row, {
    meta: metaById.get(String(row.productId)),
    sprayMethod,
    perimeterFeet,
    pests,
    applicationArea,
  }));
  const sweptEaves = Boolean(ctx.houseMix && src.status === 'read' && src.sweptEaves);
  const nextAreas = areas.length ? areas : asList(baseBody.areasServiced);
  const existingScopes = asList(baseBody.protocolActionScopesCompleted).filter((s) => s?.label !== PEST_SWEEP_ACTION.label);
  const sweepExtras = sweptEaves
    ? {
      protocolActionsCompleted: [...new Set([...asList(baseBody.protocolActionsCompleted), PEST_SWEEP_ACTION.label])],
      protocolActionScopesCompleted: [...existingScopes, { ...PEST_SWEEP_ACTION }],
    }
    : {};
  const nextBody = { ...baseBody, products, areasServiced: nextAreas, ...sweepExtras };
  return { nextBody, areas: nextAreas, actions: sweptEaves ? [PEST_SWEEP_ACTION.label] : [], observations: [] };
}

function applyLaneFactsToBody(baseBody, facts) {
  const src = facts || {};
  const rawAreas = asList(src.areas);
  const rawFindings = asList(src.findings);
  const areas = rawAreas.map((a) => (typeof a === 'string' ? a : (a && (a.area || a.label)) || '')).filter(Boolean);
  const observations = rawFindings.map((f) => (typeof f === 'string' ? f : (f && f.value) || '')).filter(Boolean);
  const applicationArea = areas.length === 1 ? areas[0] : '';
  const products = asList(baseBody.products).map((row) => (applicationArea && !row.applicationArea ? { ...row, applicationArea } : row));
  const fallbackAreas = asList(baseBody.areasServiced);
  const nextBody = {
    ...baseBody,
    products,
    areasServiced: areas.length ? areas : fallbackAreas,
    ...(observations.length ? { structuredObservations: observations } : {}),
  };
  return { nextBody, areas: nextBody.areasServiced, actions: [], observations };
}

async function invokeGenerateReportHandler(reqLike, handlerFn = null) {
  const fn = handlerFn || require('../routes/admin-schedule').handleGenerateReport;
  if (typeof fn !== 'function') return { status: 500, body: { error: 'Report writer handler unavailable' } };
  return new Promise((resolve) => {
    let statusCode = 200;
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve({ status: statusCode, body: payload });
    };
    const resLike = {
      status(code) { statusCode = code; return this; },
      json(payload) { finish(payload); return this; },
      send(payload) { finish(payload); return this; },
    };
    Promise.resolve(fn(reqLike, resLike)).catch((err) => {
      statusCode = 500;
      finish({ error: (err && err.message) || 'Report generation threw' });
    });
  });
}

function visitServiceDate(svc) {
  return dateOnlyString(svc && svc.scheduled_date) || etDateString(new Date());
}

async function loadDeterministicApps({ knex, svc, products, serviceType, writerRulesOn }) {
  try {
    const ctx = await buildReportCopyContext({
      customerId: svc.customer_id || null,
      scheduledServiceId: svc.id || null,
      serviceType,
      serviceLine: null,
      products,
      serviceDate: visitServiceDate(svc),
      writerRules: writerRulesOn,
      knex,
    });
    const list = Array.isArray(ctx && ctx.deterministicApplications) ? ctx.deterministicApplications : [];
    return writerRulesOn ? list.map(({ areaValue, areaUnit, ...rest }) => rest) : list;
  } catch (err) {
    logger.warn(`[staged-auto-report] deterministic context fallback failed: ${(err && err.message) || err}`);
    return [];
  }
}

async function screenDeterministicCopy({ text, products, writerRulesOn, knex, screenFallbackFn = null }) {
  if (!text) return false;
  if (typeof screenFallbackFn === 'function') {
    return Boolean(await screenFallbackFn({ text, products, writerRulesOn }));
  }
  const screenTradeNames = await CompletionRecap.buildReportTradeNameScreen({
    products,
    db: knex,
    wholeCatalog: writerRulesOn,
  });
  if (screenTradeNames(text)) return false;
  if (writerRulesOn && writerRulesRejection(text, {})) return false;
  return true;
}

async function buildScreenedDeterministicSummary({
  knex, svc, nextBody, areas, actions, observations, buildDeterministicFn = null, screenFallbackFn = null,
}) {
  const buildDeterministic = buildDeterministicFn
    || (require('../routes/admin-schedule')._test && require('../routes/admin-schedule')._test.buildDeterministicReportCopy);
  const serviceType = svc.service_type || 'Pest Control Service';
  const writerRulesOn = require('../config/feature-gates').reportWriterRulesLive();
  const products = asList(nextBody.products);
  const appRecords = await loadDeterministicApps({ knex, svc, products, serviceType, writerRulesOn });
  const safeActions = actions.length || appRecords.length ? actions : ['Completed the scheduled service visit'];
  if (typeof buildDeterministic !== 'function') return { ok: false, reason: 'fallback_builder_unavailable' };
  const raw = buildDeterministic({
    serviceType,
    areas,
    actions: safeActions,
    observations,
    recommendations: [],
    applicationRecords: appRecords,
  });
  const text = raw ? lowercaseGermanRoach(raw) : '';
  try {
    const passed = await screenDeterministicCopy({ text, products, writerRulesOn, knex, screenFallbackFn });
    return passed ? { ok: true, text } : { ok: false, reason: 'screen_rejected' };
  } catch (err) {
    logger.warn(`[staged-auto-report] fallback screen failed: ${(err && err.message) || err}`);
    return { ok: false, reason: 'screen_unavailable' };
  }
}

async function loadVisitSnapshot(knex, scheduledServiceId) {
  const row = await knex('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .leftJoin('technicians as t', 't.id', 'ss.technician_id')
    .where('ss.id', scheduledServiceId)
    .first(
      'ss.id', 'ss.customer_id', 'ss.service_type', 'ss.scheduled_date', 'ss.technician_id',
      'c.first_name', 'c.last_name', 't.name as technician_name',
    );
  if (!row) return null;
  const fullName = row.customer_name || [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  return { ...row, customer_name: fullName || null };
}

function buildWriterPayload({ svc, nextBody, autoCtx, rawNote, areas, actions, observations }) {
  const ctx = autoCtx || {};
  const productMeta = asList(ctx.productMeta);
  const nameById = new Map(productMeta.map((m) => [String(m.productId), m.name]));
  const products = asList(nextBody.products).map((p) => ({ ...p, name: nameById.get(String(p.productId)) || p.name || '' }));
  const photoCaptions = asList(ctx.photoCaptions);
  const promiseMarks = asList(nextBody.promiseMarks);
  return {
    scheduledServiceId: svc.id,
    customerName: svc.customer_name || undefined,
    serviceType: svc.service_type || undefined,
    technicianName: svc.technician_name || undefined,
    serviceDate: visitServiceDate(svc),
    serviceNotes: rawNote,
    productsApplied: products.map((p) => p.name).filter(Boolean).join(', '),
    products,
    areasServiced: areas,
    customerInteraction: ctx.customerHomeLabel || undefined,
    actionsCompleted: actions,
    ...(observations.length ? { observations } : {}),
    pestActivityRating: null,
    photoCount: Number(ctx.photoCount) || 0,
    ...(photoCaptions.length ? { photoCaptions } : {}),
    includeCustomerComms: true,
    ...(promiseMarks.length ? { promiseMarks } : {}),
  };
}

async function extractFactsForAutoReport({ cleanBase, autoCtx, rawNote, readVoiceFactsFn, readLaneFactsFn }) {
  if (!rawNote) {
    return {
      nextBody: cleanBase,
      areas: asList(cleanBase.areasServiced),
      actions: [],
      observations: asList(cleanBase.structuredObservations),
    };
  }
  if (autoCtx.mode === 'lane') {
    const laneVoiceOn = require('../config/feature-gates').laneVoiceFillLive();
    const heard = laneVoiceOn
      ? await readLaneFactsFn({ note: rawNote, laneKey: autoCtx.lane }).catch(() => null)
      : null;
    return applyLaneFactsToBody(cleanBase, heard);
  }
  const heard = await readVoiceFactsFn(rawNote).catch(() => null);
  return applyVoiceFactsToBody(cleanBase, autoCtx, heard);
}

function normalizeWriterOutcome(res, serviceId) {
  const status = Number(res?.status) || 0;
  const body = res?.body || {};
  const text = typeof body.report === 'string' ? body.report.trim() : '';
  const extractedOfficeNote = typeof body.extractedOfficeNote === 'string' ? body.extractedOfficeNote.trim() : '';
  if (status >= 200 && status < 300 && text) {
    return { ok: true, text, ...(extractedOfficeNote ? { extractedOfficeNote } : {}) };
  }
  logger.warn(`[staged-auto-report] AI writer refused or unavailable (${status || 'err'}) for ${serviceId}`);
  return {
    ok: false,
    status: status >= 400 && status <= 599 ? status : 503,
    error: body.error || 'Could not generate a compliant service report for this visit.',
    code: 'auto_report_unavailable',
  };
}

async function tryAiWriterDraft({ svc, actor, nextBody, autoCtx, rawNote, areas, actions, observations, generateReportFn }) {
  const payload = buildWriterPayload({ svc, nextBody, autoCtx, rawNote, areas, actions, observations });
  const reqActor = actor || {};
  const res = await invokeGenerateReportHandler({
    body: payload,
    techRole: reqActor.techRole || 'technician',
    technicianId: reqActor.technicianId || null,
    technician: reqActor.technician || null,
  }, generateReportFn);
  return normalizeWriterOutcome(res, svc.id);
}

async function hasConfirmedPhotoCaptions({ knex, svc, nextBody, autoCtx, loadStagedCaptionsFn }) {
  if (require('../config/feature-gates').reportPhotoContentLive?.() !== true) return false;
  if (!Array.isArray(nextBody?.photoCaptionsSeen)) return false;
  const seen = nextBody.photoCaptionsSeen.filter((c) => typeof c === 'string' && c.trim().length > 0);
  const captions = asList(autoCtx?.photoCaptions).filter((c) => typeof c === 'string' && c.trim().length > 0);
  if (!seen.length || captions.length !== seen.length || !captions.every((c, i) => c === seen[i])) return false;
  const ServicePhotos = require('./service-photos');
  const readCaptions = loadStagedCaptionsFn || ServicePhotos.stagedReportPhotoCaptions;
  try {
    const captionsNow = await readCaptions(knex, svc.id);
    return ServicePhotos.photoCaptionsSeenMatches(nextBody.photoCaptionsSeen, captionsNow);
  } catch {
    return false;
  }
}

async function generateAutoReportBody({
  knex, svc, actor, autoCtx, rawNote, splitOfficeNote = '', extracted, cleanNoteFn, generateReportFn, buildDeterministicFn, screenFallbackFn, loadStagedCaptionsFn,
}) {
  const { nextBody, areas, actions, observations } = extracted;
  const { mergeOfficeNotes } = require('../utils/closeout-voice-split');
  const hasFullNote = countNoteWords(rawNote) >= MIN_AI_REPORT_WORDS;
  const hasPhotoCaptions = await hasConfirmedPhotoCaptions({ knex, svc, nextBody, autoCtx, loadStagedCaptionsFn });
  const ownNoteLive = !autoCtx.mode && require('../config/feature-gates').reportOwnNoteLive();

  if (ownNoteLive) {
    const cleaned = await cleanNoteFn({
      note: hasFullNote ? rawNote : '',
      serviceType: svc.service_type,
      areasServiced: areas,
      db: knex,
      customerId: svc.customer_id,
    });
    const carriedOwnOffice = mergeOfficeNotes(nextBody.extractedOfficeNote, splitOfficeNote);
    return { ok: true, body: { ...nextBody, technicianNotes: rawNote, reportNote: { source: cleaned.source, text: cleaned.text }, ...(carriedOwnOffice ? { extractedOfficeNote: carriedOwnOffice } : {}) } };
  }

  // Full note OR captioned photos (owner 2026-12-18 "do your picks" — photos ai):
  // delegate to canonical /generate-report (which already owns its AI call,
  // wording screens, and screened deterministic fallback). Never bypass its
  // 503 safety refusal with unscreened prose.
  if (hasFullNote || hasPhotoCaptions) {
    const draft = await tryAiWriterDraft({ svc, actor, nextBody, autoCtx, rawNote, areas, actions, observations, generateReportFn });
    if (!draft.ok) return draft;
    const carriedOffice = mergeOfficeNotes(mergeOfficeNotes(nextBody.extractedOfficeNote, splitOfficeNote), draft.extractedOfficeNote);
    return { ok: true, body: { ...nextBody, technicianNotes: draft.text, reportDraftBase: draft.text, ...(carriedOffice ? { extractedOfficeNote: carriedOffice } : {}) } };
  }

  const screened = await buildScreenedDeterministicSummary({
    knex, svc, nextBody, areas, actions, observations, buildDeterministicFn, screenFallbackFn,
  });
  if (!screened.ok) {
    return {
      ok: false,
      status: 503,
      error: 'Report wording checks could not verify this summary. Review and retry.',
      code: 'auto_report_screen_failed',
    };
  }
  const deterministicOffice = mergeOfficeNotes(nextBody.extractedOfficeNote, splitOfficeNote);
  return { ok: true, body: { ...nextBody, technicianNotes: screened.text, reportDraftBase: screened.text, ...(deterministicOffice ? { extractedOfficeNote: deterministicOffice } : {}) } };
}

const DEFAULT_PREPARE_DEPS = {
  knex: db,
  actor: {},
  readVoiceFactsFn: readVoiceFacts,
  readLaneFactsFn: readLaneFacts,
  cleanNoteFn: cleanReportNote,
  generateReportFn: null,
  buildDeterministicFn: null,
  screenFallbackFn: null,
  loadStagedCaptionsFn: null,
};

async function prepareStagedAutoReport(opts) {
  const cfg = { ...DEFAULT_PREPARE_DEPS, ...opts };
  if (!cfg.body || cfg.body.autoGenerateReport !== true) return { ok: true, body: cfg.body || {} };
  const { autoGenerateReport: _flag, autoReportContext: rawAutoCtx, ...cleanBase } = cfg.body;
  const autoCtx = rawAutoCtx && typeof rawAutoCtx === 'object' ? rawAutoCtx : {};
  if (!isAutoReportModeAllowed(autoCtx.mode, autoCtx.lane)) {
    return { ok: false, status: 400, error: 'This visit requires previewing the report before sending.', code: 'one_tap_unsupported_mode' };
  }
  const svc = await loadVisitSnapshot(cfg.knex, cfg.scheduledServiceId);
  if (!svc) return { ok: false, status: 404, error: 'Service not found', code: 'not_found' };

  const rawNote = String(autoCtx.rawNote ?? cleanBase.technicianNotes ?? '').trim();
  const noteSplit = require('../utils/closeout-voice-split').splitExplicitOfficeNote(rawNote);
  const extracted = await extractFactsForAutoReport({ cleanBase, autoCtx, rawNote: noteSplit.customerNote, ...cfg });
  return generateAutoReportBody({ svc, autoCtx, rawNote: noteSplit.customerNote, splitOfficeNote: noteSplit.officeNote, extracted, ...cfg });
}

module.exports = {
  EXTERIOR_ONLY_AUTO_LANES,
  MIN_AI_REPORT_WORDS,
  countNoteWords,
  isAutoReportModeAllowed,
  applyVoiceFactsToBody,
  applyLaneFactsToBody,
  prepareStagedAutoReport,
};
