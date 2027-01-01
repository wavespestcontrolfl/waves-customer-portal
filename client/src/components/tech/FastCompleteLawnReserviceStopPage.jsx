// client/src/components/tech/FastCompleteLawnReserviceStopPage.jsx
//
// The same stop's lawn re-service as one page of a stop's Complete service sheet (owner 2027-01-01): its own sheet's form.
import React, { useEffect, useMemo } from 'react';
import { SheetDraftContext, useSheetDraft } from '../../hooks/useSheetDraft';
import { ActionFeedback, Button } from '../ui';
import { LawnForm, useLawnReserviceContext } from './FastCompleteLawnReserviceSheet';

// The stop's sheet has the note, the closeout and the contact block.
const ofStop = (ctx) => ({ ...ctx, wrapUp: false, fastCompletePhase1: false });

export function LawnReserviceStopPage({ service, request, operatorId, submission, locked, isMobile, dictationPending, onDictationPending, products: _own, onOverlay: _none, ...stop }) {
  const ctx = useLawnReserviceContext({ base: `/admin/dispatch/${service.id}`, request, service });
  const stopCtx = useMemo(() => ofStop(ctx), [ctx]);
  // The visit's own draft, the one its own sheet keeps.
  const draft = useSheetDraft({ service, operatorId, submission });
  const why = ctx.loadError || ctx.blockedReason;
  const cannot = !ctx.loading && !!why;
  const { onPart } = stop;
  useEffect(() => { if (cannot) onPart({ cannot, touched: false, missing: '', action: null }); }, [cannot, onPart]);
  if (ctx.loading) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Loading…</ActionFeedback>;
  if (why) {
    return (
      <>
        <ActionFeedback error={!!ctx.loadError} className="tech-visit-feedback tech-visit-loading">{why}</ActionFeedback>
        {ctx.loadError && <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Retry</Button>}
      </>
    );
  }
  const touch = () => draft?.touch();
  return (
    <div onInputCapture={touch} onChangeCapture={touch} onClickCapture={touch}>
      <SheetDraftContext.Provider value={draft}>
        <LawnForm stop={stop} service={service} request={request} ctx={stopCtx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} isMobile={isMobile} />
      </SheetDraftContext.Provider>
    </div>
  );
}
