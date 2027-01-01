// client/src/components/tech/FastCompleteStopSheet.jsx
//
// A stop of several services on one Complete service sheet (owner 2027-01-01): a page each, one Done on the last, and what each
// record still needs under the report. At a stop of one service every part here shows what the sheet always showed.
import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { lazyPanel } from '../LazyPanel';
import { hasAmount } from '../../lib/fast-complete-products';
import { LeaveOpen, useLawnPage } from './FastCompleteBothVisits';
import { StepFooter } from './FastCompleteReport';
import ServicePages, { pageAt } from './FastCompleteServicePages';

const LawnStopPage = lazyPanel(() => import('./FastCompleteLawnStopPage').then((m) => ({ default: m.LawnStopPage })));
const PEST = { key: 'pest', label: 'Pest' };

/**
 * The visits Send finishes (`stop`: those noted or tapped), their pages and the open one. `holds` puts what the lawn still needs
 * first; `field` adds the lawn's completion. `lawn`: what the lawn page shares with the sheet.
 */
export function useStopSheet({ ctx, recordState, service, note, setForm, lawn }) {
  const [page, setPage] = useState(PEST.key);
  const onNote = useCallback(
    (text) => setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text })),
    [setForm],
  );
  const { pages, hold, ...sheet } = useLawnPage({
    ctx, stop: recordState.stop || ctx, pages: recordState.pages, service, note,
    render: ({ visit, locked, bodyRef, onPart }) => (
      <Suspense fallback={<p className="tech-visit-muted">Loading…</p>}>
        <LawnStopPage {...lawn} service={visit} note={note} onNote={onNote} bodyRef={bodyRef} onPart={onPart} locked={locked} />
      </Suspense>
    ),
  });
  const list = [PEST, ...(pages || [])];
  return { ...sheet, onNote, several: !!pages, list, at: pageAt(list, page), setPage, holds: (reason) => hold || reason };
}

/**
 * The visit's pages, then the report. `keep`: the pages stay under the report, so Back finds what was entered on the lawn's page
 * and nothing is read again.
 */
export function StopSteps({ keep, onReport, report, visit }) {
  if (!keep) return onReport ? report() : visit();
  return (
    <>
      {onReport && report()}
      <div key="visit" style={{ display: onReport ? 'none' : 'contents' }}>{visit()}</div>
    </>
  );
}

// Stays true once `now` was: a card that came up to be filled in does not leave at the first tap.
function useOnceTrue(now) {
  const [was, setWas] = useState(false);
  useEffect(() => { if (now) setWas(true); }, [now]);
  return was || now;
}

/** At a stop of several services the report stands alone: a record's card shows under it only when something is missing. */
export function useReportCards({ several }, { draft, writing, recordState, active }) {
  const written = !!draft && !writing;
  const record = useOnceTrue(written && !!recordState.stationGate.complete);
  const bait = useOnceTrue(written && active.some((row) => row.forBaitVisit && !hasAmount(row)));
  const alone = several && !!draft;
  return { record: (card) => (alone && !record ? null : card()), bait: (cards) => (alone && !bait ? null : cards()) };
}

/** `own`: the pest visit's page. `baitOf`: a station visit's bait line, on that visit's page. */
export function StopPages({ sheet, own, baitOf, stationBaits, locked, disabled }) {
  const pages = sheet.list.map(({ key, label, cards }) => ({
    key,
    label,
    body: cards ? (
      <>
        {cards(locked)}
        {stationBaits.filter(({ type }) => type === key).map(baitOf)}
        <LeaveOpen stop={sheet.stop} type={key} locked={locked} />
      </>
    ) : own,
  }));
  return <ServicePages pages={pages} open={sheet.at.open} onOpen={sheet.setPage} disabled={disabled} />;
}

/** Next on every page but the last; there, the lawn's own step (Confirm photos), then the sheet's button. `writeLabel`: the label that reads Done here. */
export function StopFooter({ sheet, disabled, label, writeLabel, coverProps, children, ...footer }) {
  const { at, several, action, setPage } = sheet;
  if (at.next) return <StepFooter label="Next" disabled={disabled} onAction={() => setPage(at.next)} coverProps={coverProps} />;
  if (action) return <StepFooter {...action} disabled={disabled || action.disabled} coverProps={coverProps} />;
  return <StepFooter {...footer} disabled={footer.busy} label={several && label === writeLabel ? 'Done' : label} coverProps={coverProps}>{children}</StepFooter>;
}
