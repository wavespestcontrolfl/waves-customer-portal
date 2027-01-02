// client/src/components/tech/FastCompleteBothVisits.jsx
//
// The Complete service sheet of a pest visit that also finishes the same stop's rodent and termite bait station visits
// (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24; GATE_FINISH_PEST_AND_TERMITE, owner 2026-12-26): one note, one report,
// one button, two or three visits (lib/finish-with-pest.js). `service.alsoFinish` lists the bait station visits; without
// it every part here does nothing. Each service has its own page (FastCompleteServicePages.jsx, owner 2027-01-01): a bait
// station visit is finished when something on its page was tapped or the note names it, and stays open otherwise.
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useFastCompleteSubmit, { completionFailureOutcome } from '../../hooks/useFastCompleteSubmit';
import { genIdempotencyKey } from '../../lib/completion-idempotency';
import { putFastCompletionAttempt } from '../../lib/completion-resume-store';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { ASSESSMENT, FORM_VISIT_TYPES, formWord, isFormVisit, isStationProduct, LAWN, noteNamesVisit, sentAsOf, splitBothBodies, STATION_VISIT_TYPES, stationObservations, stationWord } from '../../lib/finish-with-pest';
import { isReserviceVisit } from '../../lib/pest-fast-complete';
import { wrapUpBilling } from '../../lib/fast-complete-wrap-up';
import { collectibleBill, finishedVisitNeeds } from '../../lib/finished-visit-needs';
import { rodentBaitNoPesticideExtra } from '../../lib/typed-findings-rules';
import { lazyPanel } from '../LazyPanel';
import { ActionFeedback, Button } from '../ui';
import { GuidedQueueClearer } from './FastCompletePhotoSlots';
import { CollectPayment, SentSummary } from './FastCompleteReport';
import useVisitAssessment from './useVisitAssessment';
import { useClearLawnDraftOnSave } from './useLawnFastDraft';
import { NO_PART } from './useStopPart';

const SendAssessment = lazyPanel(() => import('./FastCompleteAssessmentStopPage').then((m) => ({ default: m.SendAssessment })));

const nameOf = (visit) => visit?.serviceType || 'Bait Stations';
// One visit, a list, or none: a completion saved on the device before the sheet took two holds just the one.
const listOf = (value) => [].concat(value || []);
// Each kind of visit has its own place on the sheet; one saved before there were two kinds is a rodent visit.
const PLACES = [...STATION_VISIT_TYPES, ...FORM_VISIT_TYPES];
const placeOf = (visit) => Math.max(0, PLACES.indexOf(visit.typedType));
const hasForm = (visit) => isFormVisit(visit?.typedType);
// Such a page reads its own visit (FORM_PAGES), so nothing of it is read here.
const FORM_CONTEXT = { loading: false };

// Why the bait station visit cannot be finished here, or ''.
const whyNot = (ctx, submission) => ctx.loadError || ctx.blockedReason
  || (submission.restored ? 'A saved completion for it is waiting on this device.' : '');

function visitView({ bait, ctx, submission, choice, setChoice }) {
  const reason = whyNot(ctx, submission);
  return {
    bait, type: bait.typedType, visitIdentity: ctx.visitIdentity, stationBait: ctx.dosageHints?.stationBait || null,
    reason, waiting: !reason && (ctx.loading || submission.recovering), setChoice, chosen: choice === true, left: choice === false, on: choice !== false && !reason,
  };
}

function contextForBoth(own, places) {
  const visits = places.filter(({ bait }) => bait).map(visitView);
  if (!visits.length) return own;
  if (visits.some(({ waiting }) => waiting)) return { ...own, loading: true };
  const both = { visits };
  // The stations are read from the note with the report, so nothing is sent before the report step, and a held send
  // (Undo) would leave the other visits waiting on a sheet that may be closed.
  return visits.some(({ on }) => on) ? { ...own, both, oneTap: false, undoSend: null } : { ...own, both };
}

// What the device's saved copy keeps of a bait station visit, to finish it without the schedule row.
const savedVisit = ({ id, serviceType, typedType, customerName, completionInvoiceAlreadySent }) => ({ id, serviceType, typedType, customerName, completionInvoiceAlreadySent });

/**
 * Sends the pest visit, then saves each bait station visit's own copy on the device before the pest visit's is cleared:
 * a sheet closed meanwhile sends nothing more, and the schedule offers each copy to finish it. A closed sheet that
 * could not save them (a full device) answers as not confirmed, which keeps the copy that holds them all for a retry.
 */
async function sendPest(request, keep, isClosed) {
  const keepBait = async () => {
    if ((await keep()) === false && isClosed()) throw new Error('The bait station visit is not finished.');
  };
  try {
    const result = await request();
    await keepBait();
    return result;
  } catch (err) {
    if (completionFailureOutcome(err, { confirmable: true }) === 'saved') await keepBait();
    throw err;
  }
}

// One bait station visit's place on the sheet: its context, whether the tech finishes it now, and its own send.
function useBaitPlace(bait, { request, operatorId, useContext }) {
  const read = useContext(hasForm(bait) ? null : bait, request);
  const ctx = hasForm(bait) ? FORM_CONTEXT : read;
  // true or false once the technician says so; until then what was tapped or noted decides (stopOf).
  const [choice, setChoice] = useState(null);
  // The visit a saved send names: the schedule no longer offers it once the pest visit is finished.
  const [saved, setSaved] = useState(null);
  const visit = saved || bait;
  const submission = useFastCompleteSubmit({
    base: `/admin/dispatch/${visit?.id}`, request, serviceId: visit?.id, operatorId, confirmable: !hasForm(visit),
    ...sentAsOf(visit?.typedType),
    invoiceFields: visit && completionInvoiceFields(visit),
  });
  useClearLawnDraftOnSave(visit?.typedType === LAWN ? visit : null, submission);
  // Held here, above its page and the finished screen: an assessment still building when its page goes is the same paid build after.
  const assessment = useVisitAssessment(visit?.id, request);
  // Its completion, once the pest visit's send holds one.
  const bodyRef = useRef(null);
  return { bait, ctx, choice, setChoice, visit, setSaved, submission: { ...submission, assessment }, bodyRef };
}

/** The sheet's context for every visit, and each bait station visit's own send. */
export function useBothVisits({ service, request, operatorId, useContext }) {
  // As the sheet opened: a schedule refresh that closes a visit must not take it out of a send under way.
  const [offered] = useState(() => PLACES.map((_, place) => listOf(service?.alsoFinish).find((visit) => placeOf(visit) === place) || null));
  const own = useContext(service, request);
  const options = { request, operatorId, useContext };
  // PLACES never changes, so each render calls the same hooks in the same order.
  const places = offered.map((visit) => useBaitPlace(visit, options));
  const placesRef = useRef(places);
  placesRef.current = places;
  const closedRef = useRef(false);
  useEffect(() => {
    closedRef.current = false;
    return () => { closedRef.current = true; };
  }, []);
  // What this sheet saves on the device for the pest visit also holds the bait station visits' completions, so a retry
  // after a reload still finishes them all. They are taken off here, before the pest visit's own request.
  const send = useCallback((path, sent) => {
    if (!sent?.body?.includes?.('"alsoFinish"')) return request(path, sent);
    const { alsoFinish, ...body } = JSON.parse(sent.body);
    const extras = listOf(alsoFinish);
    for (const extra of extras) {
      const place = placesRef.current[placeOf(extra.visit)];
      place.bodyRef.current = extra;
      if (extra.visit.id !== place.bait?.id) place.setSaved(extra.visit);
    }
    const keep = async () => {
      if (!operatorId) return true;
      const kept = await Promise.all(extras.map((extra) => putFastCompletionAttempt(extra.visit.id, operatorId, { body: extra.body, summary: '', expectedBody: null, sheet: sentAsOf(extra.visit.typedType)?.sheet })));
      return !kept.includes(false);
    };
    return sendPest(() => request(path, { ...sent, body: JSON.stringify(body) }), keep, () => closedRef.current);
  }, [request, operatorId]);
  return { places, send, ctx: contextForBoth(own, places) };
}

const hasProblem = ({ submitting, error, prompt, retryPending }) => !submitting && [error, prompt, retryPending].some(Boolean);
// Nothing more happens to this visit until someone taps: none to send, finished, or stopped on a problem.
const isSettled = ({ bodyRef, submission }) => !bodyRef.current || !!submission.done || hasProblem(submission);

// Sends a bait station visit's completion once, when its turn comes and this device's saved copy of it was looked for.
function useBaitSend({ submission, bodyRef }, turn) {
  const submissionRef = useRef(submission);
  submissionRef.current = submission;
  const sentRef = useRef(null);
  const next = turn && !submission.recovering;
  useEffect(() => {
    const extra = bodyRef.current;
    if (!next || !extra || sentRef.current === extra) return;
    sentRef.current = extra;
    void submissionRef.current.submit(() => extra.body, '');
  }, [next, bodyRef]);
}

/** The pest visit's submission, which then sends each bait station visit in turn; one that fails stops no other. */
export function useBothSubmissions({ places }, own) {
  places.forEach((place, i) => useBaitSend(place, !!own.done && places.slice(0, i).every(isSettled)));
  const known = places.filter(({ visit }) => visit);
  if (!known.length) return own;
  const extraOf = (visit, body) => ({ visit: savedVisit(visit), body: { idempotencyKey: genIdempotencyKey(), ...body, ...completionInvoiceFields(visit) } });
  return {
    ...own,
    submitting: own.submitting || known.some(({ submission }) => submission.submitting),
    submit: (buildBody, ...rest) => own.submit(() => {
      for (const { bodyRef } of places) bodyRef.current = null;
      const body = buildBody();
      const { own: pest, baits, forms } = splitBothBodies(body);
      const visitOf = (id) => known.find(({ visit }) => visit.id === id).visit;
      const extras = baits.map((bait, i) => extraOf(visitOf(body.alsoFinish.visits[i].id), bait));
      FORM_VISIT_TYPES.filter((type) => forms[type]).forEach((type) => extras.push(extraOf(places[PLACES.indexOf(type)].visit, forms[type])));
      return extras.length ? { ...pest, alsoFinish: extras } : pest;
    }, ...rest),
    forms: Object.fromEntries(FORM_VISIT_TYPES.map((type) => [type, places[PLACES.indexOf(type)].submission])),
    baits: known.map(({ visit, submission, bodyRef }) => ({ visit, submission, sent: !!bodyRef.current })),
  };
}

const canSkipCard = (visit) => wrapUpBilling(visit).canSkipCardCharge === true;

const sendsBill = (visit) => {
  const { willInvoice, payerBanner } = wrapUpBilling(visit);
  return willInvoice && !payerBanner;
};

/** The bait station visits this sheet finishes with the pest visit; before the note and taps are read, those it can. */
export const baitVisitsOn = (ctx) => (ctx?.both?.visits || []).filter(({ on }) => on);

/** A re-service's text carries no pay link; a bait station visit finished with it keeps its own. */
export const noPayLinkOn = (ctx, isReservice) => isReservice && !baitVisitsOn(ctx).length;

/** The visit the Wrap-up asks about: its pay link and saved-card choices cover whichever visits would use them. */
export function useWrapUpService(ctx, service) {
  const baits = baitVisitsOn(ctx).map(({ bait }) => bait);
  return useMemo(() => {
    if (!baits.length) return service;
    const lane = service.billingLane || {};
    return {
      ...service,
      alsoInvoices: baits.some(sendsBill),
      billingLane: {
        ...lane,
        activeCardHold: [lane, ...baits.map((bait) => bait.billingLane)].some((one) => one?.activeCardHold === true),
        canSkipCardCharge: [service, ...baits].some(canSkipCard),
      },
    };
  }, [baits.map(({ id }) => id).join(), service]); // the visits themselves are as the sheet opened
}

// Each bait station visit's rows marked with its kind; bait its stations added goes when that visit does. A bait station visit that
// leads the stop has its own bait (`true`), which stays.
function markRows(claims, rows) {
  return rows.filter((row) => !row.forStations || row.forStations === true || claims.some(({ type }) => type === row.forStations)).map((row) => {
    const claim = claims.find(({ type, baitId }) => row.forStations === type || String(row.productId) === baitId || isStationProduct(type, row.product));
    return claim ? { ...row, forBaitVisit: claim.type } : row;
  });
}
const claimsOf = (ctx) => (ctx.both ? baitVisitsOn(ctx).filter(({ type }) => !isFormVisit(type)).map(({ type, stationBait }) => ({ type, baitId: stationBait ? String(stationBait.productId) : null })) : null);

/** The sheet's rows, each bait station visit's own marked as its. */
export function sheetRowsOf(ctx, rows) {
  const claims = claimsOf(ctx);
  return claims ? markRows(claims, rows) : rows;
}

/** The same, for the rows a render shows: one list until they or the choice change. */
export function useSheetRows(ctx, rows) {
  const claims = JSON.stringify(claimsOf(ctx));
  return useMemo(() => (claims === 'null' ? rows : markRows(JSON.parse(claims), rows)), [claims, rows]);
}

// A line about one bait station visit, by name when the sheet has two.
const saidOf = ({ bait }, line) => (line && bait.stationsTitle ? `${bait.stationsTitle}: ${line}` : line);

function completeHoldOf({ visit, state }, rows, holdsOf) {
  if (state.stationGate.complete) return saidOf(visit, state.stationGate.complete);
  const held = holdsOf({ active: rows, draft: null, record: state.record, typedSchema: state.schema }).find(([holds]) => holds);
  return saidOf(visit, held?.[1] || '');
}

function observationsOf({ visit, state }, filled) {
  const { stationChecks } = state.inputs(filled, null).writerExtras;
  return stationObservations(stationChecks, state.stationTotal, state.stationsNew, visit.type === 'termite_bait_station' ? 'termite' : 'rodent');
}

// What one bait station visit's completion is built from (splitBothBodies).
function completionPartOf({ visit, state }, rows) {
  const { completionExtras } = state.inputs(state.record, null);
  return {
    id: visit.bait.id,
    canSkipCard: canSkipCard(visit.bait),
    visitIdentity: visit.visitIdentity,
    baitIds: rows.map((row) => String(row.productId)),
    noPesticide: rodentBaitNoPesticideExtra(completionExtras.structuredFindings, rows),
    fields: completionExtras,
  };
}

// The same note, read for each bait station visit's own record: facts.bait, by kind.
function stationReadOf(parts, { request, factsOf }) {
  const readFor = async ({ visit, state }, note) => [visit.type, factsOf(await request(`/admin/dispatch/${visit.bait.id}/typed-facts`, {
    method: 'POST', body: JSON.stringify({ note, current: state.current || {}, scoreSet: state.scoreSet === true, ...state.stationRead.body() }),
  }).catch(() => null))];
  return {
    body: () => ({}),
    begin: (note) => { for (const { state } of parts) state.stationRead.begin(note); },
    readBait: async (note) => ({ bait: Object.fromEntries(await Promise.all(parts.map((part) => readFor(part, note)))) }),
    // Every read settles its own stations, also when an earlier one failed.
    check: (facts, note) => parts.map(({ visit, state }) => saidOf(visit, state.stationRead.check(facts.bait[visit.type], note))).find(Boolean) || '',
  };
}

const hasBait = (rows) => rows.some((row) => Number(row.totalAmount) > 0);
const isDone = ({ visit, state }, rows, note) => visit.chosen || state.stationsTapped || hasBait(rows) || noteNamesVisit(visit.type, note);
// The context with only the station visits that are done left on; a page with its own form answers for itself (useFormPage).
function stopOf(ctx, done) {
  const on = new Set(done.map(({ visit }) => visit.type));
  return { ...ctx, both: { visits: ctx.both.visits.map((visit) => (isFormVisit(visit.type) ? visit : { ...visit, on: on.has(visit.type) })) } };
}

/** The pest visit's side of a stop sent together. */
const hostFields = (service, ctx) => ({ hostId: service.id, hostPayLinkOff: isReserviceVisit(ctx.visit), canSkipCard: canSkipCard(service), visits: [] });

/**
 * A visit of the stop that has its own form, beside `stop` and `pages` (those before it). Its page is its own sheet's form (`render`). It is
 * finished once anything on it was touched or the note names it. `bodyRef` gives its completion when Send is tapped.
 */
function useFormPage(type, { ctx, service, note, render, ...before }) {
  const { stop, pages } = before;
  const visits = ctx.both?.visits || [];
  const visit = visits.find((one) => one.type === type && one.on);
  const [part, setPart] = useState(NO_PART);
  const bodyRef = useRef(null);
  if (!visits.some((one) => one.type === type)) return before;
  const done = !!visit && !part.cannot && [visit.chosen, part.touched, noteNamesVisit(type, note, visits.map((one) => one.type))].some(Boolean);
  const nextStop = { ...stop, both: { visits: stop.both.visits.map((one) => (one.type === type ? { ...one, on: done } : one)) } };
  if (!visit) return { ...before, stop: nextStop };
  const page = { key: type, label: formWord(type), cards: (locked) => render({ type, visit: visit.bait, locked, bodyRef, onPart: setPart }) };
  const open = { ...before, stop: nextStop, pages: [...(pages || []), page] };
  if (!done) return open;
  const own = () => ({ canSkipCard: canSkipCard(visit.bait), body: bodyRef.current() });
  return {
    ...open,
    action: before.action || part.action,
    hold: before.hold || (part.missing && `${formWord(type)}: ${part.missing}`),
    field: (fields) => {
      const so = before.field(fields);
      return { ...so, alsoFinish: { ...hostFields(service, ctx), ...so?.alsoFinish, forms: { ...so?.alsoFinish?.forms, [type]: own() } } };
    },
  };
}

/** The pages of the stop's visits that have their own form, after the station visits'. `hold`: what one still needs before Done. */
export function useFormPages({ stop, pages, ...shared }) {
  const none = { stop, pages, hold: '', action: null, field: (fields) => fields };
  return FORM_VISIT_TYPES.reduce((before, type) => useFormPage(type, { ...shared, ...before }), none);
}

const cardsOf = (parts, render) => <>{parts.map((part) => <React.Fragment key={part.visit.type}>{render(part)}</React.Fragment>)}</>;

/**
 * The bait station visits' records beside a pest visit's facts. `parts` pairs each visit with its typed record; the pest
 * visit keeps its own mode (none), its own note read and its own billing.
 */
export function withBaitVisits(shown, { ctx, active, note, service, request, factsOf, holdsOf }) {
  const rowsOf = ({ visit }) => active.filter((row) => row.forBaitVisit === visit.type);
  // Every visit's page shows; only one that is done is read, written about and sent.
  const parts = shown.filter((part) => isDone(part, rowsOf(part), note));
  const byType = (valueOf) => Object.fromEntries(parts.map((part) => [part.visit.type, valueOf(part)]));
  return {
    lane: null,
    mode: null,
    schema: null,
    stop: stopOf(ctx, parts),
    record: byType(({ state }) => state.record),
    stationBaits: shown.map(({ visit, state }) => ({ type: visit.type, title: visit.bait.baitTitle, stationBait: visit.stationBait, record: state.record })),
    stationGate: {
      generate: parts.map(({ visit, state }) => saidOf(visit, state.stationGate.generate)).find(Boolean) || '',
      complete: parts.map((part) => completeHoldOf(part, rowsOf(part), holdsOf)).find(Boolean) || '',
    },
    stationRead: stationReadOf(parts, { request, factsOf }),
    stationsChanged: () => shown.forEach(({ state }) => state.stationsChanged()),
    stationMapOpen: shown.some(({ state }) => state.stationMapOpen),
    // Each on its own page.
    planCard: () => null,
    mapCard: () => null,
    pages: shown.map(({ visit, state }) => ({
      key: visit.type, label: stationWord(visit.type), cards: (locked) => <>{state.planCard(locked)}{state.mapCard(locked)}</>,
    })),
    card: ({ draft, ...rest }) => cardsOf(parts, ({ visit, state }) => state.card({ ...rest, draft: draft && { ...draft, facts: draft.facts?.bait?.[visit.type] } })),
    signaturePart: (records) => ({ stations: parts.map(({ visit, state }) => state.signaturePart(records?.[visit.type])) }),
    recordFor: (facts) => byType(({ visit, state }) => state.recordFor(facts.bait?.[visit.type])),
    settle: (facts) => byType(({ visit, state }) => state.settle(facts.bait?.[visit.type])),
    inputs: (filled, facts) => ({ heard: facts, writerExtras: { observations: parts.flatMap((part) => observationsOf(part, filled[part.visit.type])) }, completionExtras: {} }),
    textFields: parts.length ? {
      alsoFinish: {
        ...hostFields(service, ctx),
        visits: parts.map((part) => completionPartOf(part, rowsOf(part))),
      },
    } : {},
  };
}

/** On a bait station visit's own page: leave it for later, or add it back. Nothing to leave until something on it is done. */
export function LeaveOpen({ stop, type, locked }) {
  const visit = stop.both.visits.find((one) => one.type === type);
  if (!visit?.on) return null;
  return <Button type="button" variant="ghost" className="tech-visit-action tech-visit-wide" aria-label={`Leave open: ${nameOf(visit.bait)}`} disabled={locked} onClick={() => visit.setChoice(false)}>Leave open</Button>;
}

/**
 * Each bait station visit that Send leaves open, why when it cannot be finished here, and the way to add it back.
 * `decided`: only those someone left open or that cannot be finished here, before the note and taps have their say.
 */
export function StaysOpen({ stop, locked, decided = false }) {
  const open = (stop?.both?.visits || []).filter(({ on, left, reason }) => !on && (!decided || left || reason));
  return open.map(({ type, bait, reason, setChoice }) => (
    <section key={type} className="tech-visit-card" aria-label={`${nameOf(bait)} stays open`}>
      <div className="tech-visit-section-head">
        <p className="tech-lane-value">{`${nameOf(bait)} stays open`}</p>
        {!reason && <Button type="button" variant="ghost" className="tech-visit-action" aria-label={`Add back: ${nameOf(bait)}`} disabled={locked} onClick={() => setChoice(true)}>Add back</Button>}
      </div>
      {reason && <p className="tech-visit-muted tech-visit-status--warn" role="status">{reason}</p>}
    </section>
  ));
}

function BaitVisitProblem({ name, submission }) {
  const { prompt, retryPending, error, storageWarning } = submission;
  const action = (prompt && ['Send anyway', submission.confirm]) || (retryPending && ['Retry', submission.retry]);
  return (
    <>
      <ActionFeedback error className="tech-visit-feedback">{`${name} is not finished. ${prompt?.message || error || storageWarning}`}</ActionFeedback>
      {action
        ? <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={() => action[1]()}>{action[0]}</Button>
        : <p className="tech-visit-muted">Open it from the schedule to finish it.</p>}
    </>
  );
}

/** The finished screen waits for the bait station visits: one still sending, not finished, or with something left to do. An assessment is sent from there. */
export const baitVisitsWait = (baits) => (baits || []).some(({ visit, submission, sent }) => sent
  && (!submission.done || visit.typedType === ASSESSMENT || !!finishedVisitNeeds(submission.done.response, { visitId: visit.id, collects: !collectibleBill(submission.done.response)?.linkWent })));

function BaitVisitResult({ bait: { visit, submission, sent }, onPaymentOpen }) {
  const name = nameOf(visit);
  if (!sent) return <p className="tech-visit-muted">{`${name} is still open.`}</p>;
  if (submission.done) {
    return (
      <>
        {hasForm(visit) && visit.typedType !== LAWN && <GuidedQueueClearer serviceId={visit.id} response={submission.done.response} />}
        <SentSummary result={submission.done.response} />
        <CollectPayment result={submission.done.response} service={visit} onPaymentOpen={onPaymentOpen} opens={false} />
        {visit.typedType === ASSESSMENT && <Suspense fallback={null}><SendAssessment submission={submission} /></Suspense>}
      </>
    );
  }
  if (hasProblem(submission)) return <BaitVisitProblem name={name} submission={submission} />;
  return <ActionFeedback className="tech-visit-feedback">{`Finishing ${name}…`}</ActionFeedback>;
}

/** How each bait station visit's own send went, under the pest visit's. */
export function BaitVisitResults({ baits, onPaymentOpen }) {
  if (!baits) return null;
  const sent = baits.filter((bait) => bait.sent);
  const finished = sent.length > 0 && sent.every(({ submission }) => submission.done);
  return (
    <>
      {finished && <p className="tech-visit-muted" role="status">{sent.length > 1 ? `All ${sent.length + 1} visits are finished.` : 'Both visits are finished.'}</p>}
      {baits.map((bait) => <BaitVisitResult key={bait.visit.id} bait={bait} onPaymentOpen={onPaymentOpen} />)}
    </>
  );
}
