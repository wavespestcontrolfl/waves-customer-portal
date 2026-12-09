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
// POST /admin/schedule/generate-report handlers with zero duplicated prompts.
const db = require('../models/db');
const logger = require('./logger');
const { readVoiceFacts } = require('./visit-voice-facts');
const { readLaneFacts } = require('./visit-lane-facts');
const { cleanReportNote } = require('./service-report/report-own-note-writer');
const { buildReportCopyContext } = require('./service-report/report-copy-context');
const { lowercaseGermanRoach } = require('./service-report/report-writer-rules');
const { etDateString } = require('../utils/datetime-et');

const EXTERIOR_ONLY_AUTO_LANES = new Set(['mosquito', 'fire_ant']);
const MIN_AI_REPORT_WORDS = 8;
const SWEEP_ACTION_LABEL = 'Swept accessible eaves/webs';
const LAST_RESORT_SUMMARY = 'WHAT WE DID\n\nRecorded completed work: Completed the scheduled service visit.\n\nWHAT WE FOUND\n\nNo separate technician finding was supplied with the structured details used for this fallback.';

function countNoteWords(note) {
  return String(note || '').trim().split(/\s+/).filter(Boolean).length;
}

function isAutoReportModeAllowed(mode, lane) {
  if (!mode) return true;
  return mode === 'lane' && EXTERIOR_ONLY_AUTO_LANES.has(String(lane || '').trim());
}

function patchVoiceProductRow(row, { meta, sprayMethod, perimeterFeet, pests, applicationArea }) {
  const next = { ...row };
  if (meta && meta.followsVisitMethod && !meta.methodInput) {
    next.applicationMethod = sprayMethod;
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
  const applicationArea = areas.join(', ');
  const products = asList(baseBody.products).map((row) => patchVoiceProductRow(row, {
    meta: metaById.get(String(row.productId)),
    sprayMethod,
    perimeterFeet,
    pests,
    applicationArea,
  }));
  const sweptEaves = Boolean(ctx.houseMix && src.status === 'read' && src.sweptEaves);
  const nextAreas = areas.length ? areas : asList(baseBody.areasServiced);
  const sweepExtras = sweptEaves
    ? { protocolActionsCompleted: [...new Set([...asList(baseBody.protocolActionsCompleted), SWEEP_ACTION_LABEL])], exteriorNoTreatment: true }
    : {};
  const nextBody = { ...baseBody, products, areasServiced: nextAreas, ...sweepExtras };
  return { nextBody, areas: nextAreas, actions: sweptEaves ? [SWEEP_ACTION_LABEL] : [], observations: [] };
}

function applyLaneFactsToBody(baseBody, facts) {
  const src = facts || {};
  const rawAreas = Array.isArray(src.areas) ? src.areas : [];
  const rawFindings = Array.isArray(src.findings) ? src.findings : [];
  const areas = rawAreas.map((a) => (typeof a === 'string' ? a : (a && (a.area || a.label)) || '')).filter(Boolean);
  const observations = rawFindings.map((f) => (typeof f === 'string' ? f : (f && f.value) || '')).filter(Boolean);
  const applicationArea = areas.join(', ');
  const rawProducts = Array.isArray(baseBody.products) ? baseBody.products : [];
  const products = rawProducts.map((row) => (applicationArea && !row.applicationArea ? { ...row, applicationArea } : row));
  const fallbackAreas = Array.isArray(baseBody.areasServiced) ? baseBody.areasServiced : [];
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
      finish({ error: (err && err.message) || 'Report generation threw' });
    });
  });
}

async function loadDeterministicApps({ svc, products, serviceType, writerRulesOn }) {
  try {
    const serviceDate = svc.scheduled_date ? etDateString(new Date(svc.scheduled_date)) : etDateString(new Date());
    const ctx = await buildReportCopyContext({
      customerId: svc.customer_id || null,
      scheduledServiceId: svc.id || null,
      serviceType,
      serviceLine: null,
      products,
      serviceDate,
      writerRules: writerRulesOn,
    });
    const list = Array.isArray(ctx && ctx.deterministicApplications) ? ctx.deterministicApplications : [];
    return writerRulesOn ? list.map(({ areaValue, areaUnit, ...rest }) => rest) : list;
  } catch (err) {
    logger.warn(`[staged-auto-report] deterministic context fallback failed: ${(err && err.message) || err}`);
    return [];
  }
}

async function buildSafeDeterministicSummary({
  svc, nextBody, areas, actions, observations, buildDeterministicFn = null,
}) {
  const buildDeterministic = buildDeterministicFn
    || (require('../routes/admin-schedule')._test && require('../routes/admin-schedule')._test.buildDeterministicReportCopy);
  const serviceType = svc.service_type || 'Pest Control Service';
  const writerRulesOn = require('../config/feature-gates').reportWriterRulesLive();
  const products = Array.isArray(nextBody.products) ? nextBody.products : [];
  const appRecords = await loadDeterministicApps({ svc, products, serviceType, writerRulesOn });
  const safeActions = actions.length || appRecords.length ? actions : ['Completed the scheduled service visit'];
  if (typeof buildDeterministic !== 'function') return LAST_RESORT_SUMMARY;
  const report = buildDeterministic({
    serviceType,
    areas,
    actions: safeActions,
    observations,
    recommendations: [],
    applicationRecords: appRecords,
  });
  return report ? lowercaseGermanRoach(report) : LAST_RESORT_SUMMARY;
}

async function loadVisitSnapshot(knex, scheduledServiceId) {
  return knex('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .leftJoin('technicians as t', 't.id', 'ss.technician_id')
    .where('ss.id', scheduledServiceId)
    .first(
      'ss.id', 'ss.customer_id', 'ss.service_type', 'ss.scheduled_date', 'ss.technician_id',
      'c.name as customer_name', 't.name as technician_name',
    );
}

function buildWriterPayload({ svc, nextBody, autoCtx, rawNote, areas, actions, observations }) {
  const ctx = autoCtx || {};
  const productMeta = Array.isArray(ctx.productMeta) ? ctx.productMeta : [];
  const nameById = new Map(productMeta.map((m) => [String(m.productId), m.name]));
  const rawProducts = Array.isArray(nextBody.products) ? nextBody.products : [];
  const products = rawProducts.map((p) => ({ ...p, name: nameById.get(String(p.productId)) || p.name || '' }));
  const photoCaptions = Array.isArray(ctx.photoCaptions) ? ctx.photoCaptions : [];
  const promiseMarks = Array.isArray(nextBody.promiseMarks) ? nextBody.promiseMarks : [];
  return {
    scheduledServiceId: svc.id,
    customerName: svc.customer_name || undefined,
    serviceType: svc.service_type || undefined,
    technicianName: svc.technician_name || undefined,
    serviceDate: svc.scheduled_date ? etDateString(new Date(svc.scheduled_date)) : etDateString(new Date()),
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
      areas: Array.isArray(cleanBase.areasServiced) ? cleanBase.areasServiced : [],
      actions: [],
      observations: Array.isArray(cleanBase.structuredObservations) ? cleanBase.structuredObservations : [],
    };
  }
  if (autoCtx.mode === 'lane') {
    const heard = await readLaneFactsFn({ note: rawNote, laneKey: autoCtx.lane }).catch(() => null);
    return applyLaneFactsToBody(cleanBase, heard);
  }
  const heard = await readVoiceFactsFn(rawNote).catch(() => null);
  return applyVoiceFactsToBody(cleanBase, autoCtx, heard);
}

async function tryAiWriterDraft({ svc, actor, nextBody, autoCtx, rawNote, areas, actions, observations, generateReportFn }) {
  const payload = buildWriterPayload({ svc, nextBody, autoCtx, rawNote, areas, actions, observations });
  const reqActor = actor || {};
  const reqLike = {
    body: payload,
    techRole: reqActor.techRole || 'technician',
    technicianId: reqActor.technicianId || null,
    technician: reqActor.technician || null,
  };
  const res = await invokeGenerateReportHandler(reqLike, generateReportFn);
  const text = typeof res?.body?.report === 'string' ? res.body.report.trim() : '';
  if (res?.status >= 200 && res.status < 300 && text) return text;
  logger.warn(`[staged-auto-report] AI writer unavailable (${res?.status || 'err'}) for ${svc.id}; using deterministic summary`);
  return null;
}

async function generateAutoReportBody({
  knex, svc, actor, autoCtx, rawNote, extracted, cleanNoteFn, generateReportFn, buildDeterministicFn,
}) {
  const { nextBody, areas, actions, observations } = extracted;
  const hasFullNote = countNoteWords(rawNote) >= MIN_AI_REPORT_WORDS;
  const ownNoteLive = !autoCtx.mode && require('../config/feature-gates').reportOwnNoteLive();

  if (ownNoteLive) {
    const cleaned = await cleanNoteFn({
      note: hasFullNote ? rawNote : '',
      serviceType: svc.service_type,
      areasServiced: areas,
      db: knex,
      customerId: svc.customer_id,
    });
    return { ...nextBody, technicianNotes: rawNote, reportNote: { source: cleaned.source, text: cleaned.text } };
  }

  if (hasFullNote) {
    const reportText = await tryAiWriterDraft({ svc, actor, nextBody, autoCtx, rawNote, areas, actions, observations, generateReportFn });
    if (reportText) return { ...nextBody, technicianNotes: reportText, reportDraftBase: reportText };
  }

  const fallbackText = await buildSafeDeterministicSummary({
    svc, nextBody, areas, actions, observations, buildDeterministicFn,
  });
  return { ...nextBody, technicianNotes: fallbackText, reportDraftBase: fallbackText };
}

/**
 * Prepares a staged completion body that requested commit-time auto report generation.
 * Strips internal autoGenerateReport / autoReportContext keys before returning.
 */
const DEFAULT_PREPARE_DEPS = {
  knex: db,
  actor: {},
  readVoiceFactsFn: readVoiceFacts,
  readLaneFactsFn: readLaneFacts,
  cleanNoteFn: cleanReportNote,
  generateReportFn: null,
  buildDeterministicFn: null,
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
  const extracted = await extractFactsForAutoReport({ cleanBase, autoCtx, rawNote, ...cfg });
  const finalBody = await generateAutoReportBody({ svc, autoCtx, rawNote, extracted, ...cfg });
  return { ok: true, body: finalBody };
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
