// client/src/components/tech/FastCompleteStopSheet.jsx
//
// A stop of several services on one Complete service sheet (owner 2027-01-01): a page each, one Done on the last, and what each
// record still needs under the report. At a stop of one service every part here shows what the sheet always showed.
import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { lazyPanel } from '../LazyPanel';
import { hasAmount } from '../../lib/fast-complete-products';
import { ASSESSMENT, formWord, LAWN, LAWN_RESERVICE, stationWord, TREE_SHRUB } from '../../lib/finish-with-pest';
import { LeaveOpen, useFormPages } from './FastCompleteBothVisits';
import { CompleteFooter } from './FastCompleteParts';
import { LANE_TITLES, StepFooter } from './FastCompleteReport';
import ServicePages, { pageAt } from './FastCompleteServicePages';

const LawnStopPage = lazyPanel(() => import('./FastCompleteLawnStopPage').then((m) => ({ default: m.LawnStopPage })));
const TreeShrubStopPage = lazyPanel(() => import('./FastCompleteTreeShrubStopPage').then((m) => ({ default: m.TreeShrubStopPage })));
const AssessmentStopPage = lazyPanel(() => import('./FastCompleteAssessmentStopPage').then((m) => ({ default: m.AssessmentStopPage })));
const LawnReserviceStopPage = lazyPanel(() => import('./FastCompleteLawnReserviceStopPage').then((m) => ({ default: m.LawnReserviceStopPage })));
const TrappingStopPage = lazyPanel(() => import('./FastCompleteRodentTrappingSheet').then((m) => ({ default: m.TrappingStopPage })));
const TreatmentStopPage = lazyPanel(() => import('./FastCompleteTermiteTreatmentSheet').then((m) => ({ default: m.TreatmentStopPage })));
const InspectionStopPage = lazyPanel(() => import('./FastCompleteTermiteInspectionSheet').then((m) => ({ default: m.InspectionStopPage })));
const MosquitoStopPage = lazyPanel(() => import('./FastCompleteMosquitoSheet').then((m) => ({ default: m.MosquitoStopPage })));
// By kind (FORM_VISITS in lib/finish-with-pest.js).
const FORM_PAGES = {
  rodent_trapping: TrappingStopPage, termite_treatment: TreatmentStopPage, termite_inspection: InspectionStopPage, mosquito: MosquitoStopPage,
  [TREE_SHRUB]: TreeShrubStopPage, [ASSESSMENT]: AssessmentStopPage, [LAWN_RESERVICE]: LawnReserviceStopPage, [LAWN]: LawnStopPage,
};
// A typed visit's name on its own page of the pest sheet; a lane visit has its record's.
const TYPED_TITLES = {
  cockroach: 'Roach', german_roach_knockdown: 'Roach', palmetto_roach_knockdown: 'Roach', flea: 'Flea', pest_inspection: 'Pest inspection',
  mosquito_event: 'Mosquito', wildlife_trapping: 'Wildlife', palm_injection: 'Palm',
  rodent_exclusion: 'Exclusion', rodent_sanitation: 'Sanitation', rodent_inspection: 'Rodent inspection', rodent_trapping: 'Rodent',
  rodent_bait_station: stationWord('rodent_bait_station'), termite_bait_station: stationWord('termite_bait_station'),
};
/** The pest sheet's own page, by what its visit is. */
export function pestPageOf({ boraCareFlow, typedType, laneKey, serviceType }) {
  const title = TYPED_TITLES[typedType] || LANE_TITLES[laneKey] || (boraCareFlow && 'Bora-Care');
  return { key: 'pest', label: title || (typedType || laneKey ? serviceType : 'Pest') };
}
/** The first page of a sheet that leads a stop with no pest visit. */
export const firstPageOf = (type) => ({ key: type, label: formWord(type) });

/** The lawn page's products where the sheet's own are not the whole catalog: read once as it opens (`wanted`). null: still loading; empty: not read. */
export function useLawnCatalog(wanted, request) {
  const [catalog, setCatalog] = useState(null);
  useEffect(() => {
    if (!wanted) return undefined;
    let active = true;
    request('/admin/dispatch/products/catalog?fields=form')
      .then((data) => data?.products || [], () => [])
      .then((products) => { if (active) setCatalog(products); });
    return () => { active = false; };
  }, [wanted, request]);
  return catalog;
}

/**
 * The visits Send finishes (`stop`: those noted or tapped), their pages and the open one. `holds` puts what those two still need
 * first; `field` adds their completions. `forms`: what the pages with their own form share with the sheet.
 */
export function useStopSheet({ service, first = pestPageOf(service), ctx, recordState, note, setForm, forms: { submissions, ...shared } }) {
  const [page, setPage] = useState(first.key);
  const onNote = useCallback(
    (text) => setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text })),
    [setForm],
  );
  const { pages, hold, ...sheet } = useFormPages({
    ctx, stop: recordState.stop || ctx, pages: recordState.pages, service, note,
    render: ({ type, visit, ...page }) => {
      const Page = FORM_PAGES[type];
      return (
        <Suspense fallback={<p className="tech-visit-muted">Loading…</p>}>
          <Page {...shared} {...page} submission={submissions?.[type]} service={visit} note={note} onNote={onNote} onOpen={() => setPage(type)} />
        </Suspense>
      );
    },
  });
  const list = [first, ...(pages || [])];
  return { ...sheet, onNote, several: !!pages, baitOnPages: !!recordState.pages, list, at: pageAt(list, page), setPage, holds: (reason) => hold || reason };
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

/**
 * At a stop of several services the report stands alone: a record's card shows under it only when something is missing. A visit
 * that leads with a record of its own (a typed or lane visit: `mode`) keeps its cards, where its answers are checked and picked.
 */
export function useReportCards({ several }, { draft, writing, recordState, active }) {
  const written = !!draft && !writing;
  const record = useOnceTrue(written && !!recordState.stationGate.complete);
  const bait = useOnceTrue(written && active.some((row) => row.forBaitVisit && !hasAmount(row)));
  const alone = several && !!draft && !recordState.mode;
  return { record: (card) => (alone && !record ? null : card()), bait: (cards) => (alone && !bait ? null : cards()) };
}

/** `own`: the sheet's own visit's page. `baitOf`: a station visit's bait line, on that visit's page. */
export function StopPages({ sheet, own, baitOf = () => null, stationBaits = [], locked, disabled }) {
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

/** The same for a sheet with no report step: its last page has the button that sends. */
export function StopSendFooter({ sheet: { at, action, setPage }, disabled, coverProps, ...footer }) {
  if (at.next) return <StepFooter label="Next" disabled={disabled} onAction={() => setPage(at.next)} coverProps={coverProps} />;
  if (action) return <StepFooter {...action} disabled={disabled || action.disabled} coverProps={coverProps} />;
  return <CompleteFooter {...footer} coverProps={coverProps} />;
}
