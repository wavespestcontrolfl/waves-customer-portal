// client/src/components/tech/FastCompleteLawnStopPage.jsx
//
// The same stop's lawn visit as one page of a pest visit's Complete service sheet (owner 2027-01-01): the lawn sheet's own form.
import React, { useEffect, useMemo, useRef } from 'react';
import { SheetDraftContext } from '../../hooks/useSheetDraft';
import { ChinchNymphsProvider, LawnFastForm, useLawnFastContext, usePropertyAreaLifecycle, waitingView } from './FastCompleteLawnSheet';
import { useLawnTroubleAnchor } from './LawnTroubleAnchorStrip';

// The stop's sheet has the note, the closeout, the contact block and the one report.
const ofStop = (ctx) => ({ ...ctx, oneBreathCloseout: false, wrapUp: false, fastCompletePhase1: false });

/** `products`: what the stop's sheet read, null while it is still reading, none when that failed. The lawn visit as one page of a pest visit's sheet (FastCompleteBothVisits.jsx useLawnPage). */
export function LawnStopPage({ service, request, products, submission, locked, isMobile, dictationPending, onDictationPending, onOverlay, ...stop }) {
  const ctx = useLawnFastContext({ base: `/admin/dispatch/${service.id}`, request, service });
  const stopCtx = useMemo(() => ofStop(ctx), [ctx]);
  const troubleAnchor = useLawnTroubleAnchor(ctx, request);
  const propertyAreas = usePropertyAreaLifecycle();
  const savedRef = useRef(false);
  const catalog = products?.length ? products : null;
  const waiting = waitingView(ctx, catalog, products ? 'The product list did not load.' : '');
  const cannot = !ctx.loading && [ctx.handoff, ctx.blockedReason, ctx.loadError, products && !catalog].some(Boolean);
  const { onPart } = stop;
  useEffect(() => { if (cannot) onPart({ cannot, touched: false, missing: '', action: null }); }, [cannot, onPart]);
  if (ctx.handoff) return <p className="tech-visit-muted tech-visit-status--warn" role="status">Finish this lawn from the schedule.</p>;
  if (waiting) return waiting.content;
  return (
    // The stop's sheet keeps its own draft; the lawn keeps the lawn's.
    <SheetDraftContext.Provider value={null}>
      <ChinchNymphsProvider month={ctx.addOnsMonth}>
        <LawnFastForm stop={stop} service={service} request={troubleAnchor.request} troubleAnchor={troubleAnchor} catalog={catalog} ctx={stopCtx} propertyAreas={propertyAreas} submission={submission} savedRef={savedRef} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} onOverlay={onOverlay} isMobile={isMobile} />
      </ChinchNymphsProvider>
    </SheetDraftContext.Provider>
  );
}
