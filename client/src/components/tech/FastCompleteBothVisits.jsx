// client/src/components/tech/FastCompleteBothVisits.jsx
//
// The Complete service sheet of a pest visit that also finishes the same stop's rodent bait station visit
// (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24): one note, one report, one button, two visits
// (lib/finish-with-pest.js). `service.alsoFinish` is the bait station visit; without it every part here does nothing.
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { isRodentBait, splitBothBodies, stationObservations } from '../../lib/finish-with-pest';
import { rodentBaitNoPesticideExtra } from '../../lib/typed-findings-rules';
import { ActionFeedback, Button } from '../ui';
import { CollectPayment, SentSummary } from './FastCompleteReport';

const nameOf = (visit) => visit?.serviceType || 'Rodent Bait Stations';

// Why the bait station visit cannot be finished here, or ''.
const whyNot = (ctx, submission) => ctx.loadError || ctx.blockedReason
  || (submission.restored ? 'A saved completion for it is waiting on this device.' : '');

function contextForBoth({ own, bait, baitCtx, submission, included, setIncluded }) {
  if (!bait) return own;
  const reason = whyNot(baitCtx, submission);
  if (!reason && (baitCtx.loading || submission.recovering)) return { ...own, loading: true };
  const both = { bait, visitIdentity: baitCtx.visitIdentity, reason, included, setIncluded, on: included && !reason };
  if (!both.on) return { ...own, both };
  return {
    ...own,
    both,
    // The stations are read from the note with the report, so nothing is sent before the report step, and a held send
    // (Undo) would leave the second visit waiting on a sheet that may be closed.
    oneTap: false,
    undoSend: null,
    dosageHints: { ...own.dosageHints, stationBait: baitCtx.dosageHints?.stationBait || null },
  };
}

/** The sheet's context for both visits, and the bait station visit's own send. */
export function useBothVisits({ service, request, operatorId, useContext }) {
  // As the sheet opened: a schedule refresh that closes the visit must not take it out of a send under way.
  const [bait] = useState(service?.alsoFinish || null);
  const own = useContext(service, request);
  const baitCtx = useContext(bait, request);
  const [included, setIncluded] = useState(true);
  const submission = useFastCompleteSubmit({
    base: `/admin/dispatch/${bait?.id}`, request, serviceId: bait?.id, operatorId, confirmable: true,
    invoiceFields: bait && completionInvoiceFields(bait),
  });
  // What this sheet saves on the device for the pest visit also holds the bait station visit's completion, so a retry
  // after a reload still finishes both. It is taken off here, before the pest visit's own request.
  const bodyRef = useRef(null);
  const send = useCallback((path, options) => {
    if (!options?.body?.includes?.('"alsoFinish"')) return request(path, options);
    const { alsoFinish, ...body } = JSON.parse(options.body);
    bodyRef.current = alsoFinish?.id === bait?.id ? alsoFinish : null;
    return request(path, { ...options, body: JSON.stringify(body) });
  }, [request, bait]);
  return { bait, submission, bodyRef, send, ctx: contextForBoth({ own, bait, baitCtx, submission, included, setIncluded }) };
}

/** The pest visit's submission, which then sends the bait station visit. */
export function useBothSubmissions({ bait, submission: second, bodyRef }, own) {
  const secondRef = useRef(second);
  secondRef.current = second;
  // Once the pest visit is saved and this device's saved copy of the other was looked for.
  const next = !!own.done && !second.recovering;
  useEffect(() => {
    if (!next || !bodyRef.current) return;
    const { body } = bodyRef.current;
    void secondRef.current.submit(() => body, '');
  }, [next, bodyRef]);
  if (!bait) return own;
  return {
    ...own,
    submitting: own.submitting || second.submitting,
    submit: (buildBody, ...rest) => own.submit(() => {
      bodyRef.current = null;
      const bodies = splitBothBodies(buildBody());
      return bodies.bait ? { ...bodies.own, alsoFinish: bodies.bait } : bodies.own;
    }, ...rest),
    bait: { visit: bait, submission: second, sent: !!bodyRef.current },
  };
}

export const baitVisitOn = (ctx) => (ctx?.both?.on ? ctx.both.bait : null);
export const sendLabelOf = (ctx, label) => (baitVisitOn(ctx) ? 'Send and finish both' : label);

/** The sheet's rows, rodent bait marked as the bait station visit's; bait the stations added goes when that visit does. */
export function sheetRowsOf({ both }, rows) {
  if (!both) return rows;
  return both.on
    ? rows.map((row) => (isRodentBait(row.product) || row.forStations ? { ...row, forBaitVisit: true } : row))
    : rows.filter((row) => !row.forStations);
}

/** The same, for the rows a render shows: one list until they or the choice change. */
export function useSheetRows({ both }, rows) {
  const offered = !!both;
  const on = !!both?.on;
  return useMemo(() => sheetRowsOf({ both: offered ? { on } : null }, rows), [offered, on, rows]);
}

/**
 * The bait station visit's record beside a pest visit's facts. `state` is that visit's typed record; the pest visit
 * keeps its own mode (none), its own note read and its own outcome.
 */
export function withBaitVisit(state, { ctx, active, hostId, request, factsOf, holdsOf }) {
  const { bait, visitIdentity } = ctx.both;
  const rows = active.filter((row) => row.forBaitVisit);
  const { record, schema, stationRead } = state;
  const recorded = state.inputs(record, null);
  const hold = state.stationGate.complete || (state.visitOutcome === 'customer_declined' ? ''
    : holdsOf({ active: rows, draft: null, record, typedSchema: schema }).find(([held]) => held)?.[1]) || '';
  return {
    ...state,
    lane: null,
    mode: null,
    stationGate: { ...state.stationGate, complete: hold },
    // The pest visit's own billing and outcome are not this visit's.
    inspectionOnly: false,
    visitOutcome: 'completed',
    stationRead: {
      ...stationRead,
      readBait: async (note) => ({
        bait: factsOf(await request(`/admin/dispatch/${bait.id}/typed-facts`, {
          method: 'POST', body: JSON.stringify({ note, current: state.current || {}, scoreSet: state.scoreSet === true, ...stationRead.body() }),
        }).catch(() => null)),
      }),
      check: (facts, note) => stationRead.check(facts.bait, note),
    },
    recordFor: (facts) => state.recordFor(facts.bait),
    settle: (facts) => state.settle(facts.bait),
    inputs: (filled, facts) => {
      const { stationChecks, stationInspectionOnly } = state.inputs(filled, null).writerExtras;
      const total = stationInspectionOnly ? (stationChecks || []).length : state.stationTotal;
      return { heard: facts, writerExtras: { observations: stationObservations(stationChecks, total) }, completionExtras: {} };
    },
    textFields: {
      alsoFinish: {
        id: bait.id,
        hostId,
        visitIdentity,
        baitIds: rows.map((row) => String(row.productId)),
        noPesticide: rodentBaitNoPesticideExtra(recorded.completionExtras.structuredFindings, rows),
        fields: recorded.completionExtras,
        outcomeTextFields: state.textFields,
      },
    },
  };
}

/** "Finishing both visits": the two by name, and the way to leave the bait stations for later. */
export function BothVisitsCard({ ctx, service, locked }) {
  const titleId = useId();
  const { both } = ctx;
  if (!both) return null;
  const { bait, on, reason, setIncluded } = both;
  return (
    <section className="tech-visit-card" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">{on ? 'Finishing both visits' : 'Finishing this visit only'}</h3>
      <p className="tech-lane-value">{service.serviceType}</p>
      <div className="tech-visit-section-head">
        <p className={on ? 'tech-lane-value' : 'tech-visit-muted'}>{on ? nameOf(bait) : `${nameOf(bait)} stays open`}</p>
        {!reason && (
          <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={() => setIncluded(!on)}>
            {on ? 'Leave open' : 'Add back'}
          </Button>
        )}
      </div>
      {reason && <p className="tech-visit-muted tech-visit-status--warn" role="status">{reason}</p>}
    </section>
  );
}

function BaitVisitProblem({ name, submission }) {
  const { prompt, retryPending, error, storageWarning } = submission;
  const action = (prompt && ['Send anyway', submission.confirm]) || (retryPending && ['Retry', submission.retry]);
  return (
    <>
      <ActionFeedback error className="tech-visit-feedback">{`${name} is not finished. ${prompt?.message || error || storageWarning}`}</ActionFeedback>
      {action
        ? <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" onClick={() => action[1]()}>{action[0]}</Button>
        : <p className="tech-visit-muted">Open it from the schedule to finish it.</p>}
    </>
  );
}

/** How the bait station visit's own send went, under the pest visit's. */
export function BaitVisitResult({ bait, onPaymentOpen }) {
  if (!bait) return null;
  const { visit, submission, sent } = bait;
  const name = nameOf(visit);
  if (!sent) return <p className="tech-visit-muted">{`${name} is still open.`}</p>;
  if (submission.done) {
    return (
      <>
        <p className="tech-visit-muted" role="status">Both visits are finished.</p>
        <SentSummary result={submission.done.response} />
        <CollectPayment result={submission.done.response} service={visit} onPaymentOpen={onPaymentOpen} />
      </>
    );
  }
  if (!submission.submitting && [submission.error, submission.prompt, submission.retryPending].some(Boolean)) return <BaitVisitProblem name={name} submission={submission} />;
  return <ActionFeedback className="tech-visit-feedback">{`Finishing ${name}…`}</ActionFeedback>;
}
