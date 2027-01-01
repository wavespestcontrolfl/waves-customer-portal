// client/src/components/tech/FastCompleteStopPage.jsx
//
// What every visit with its own form needs to be one page of a stop's Complete service sheet (owner 2027-01-01): its own draft
// and photo identity, a word while it is read, and why it cannot be finished here.
import React, { useContext, useEffect, useMemo } from 'react';
import { SheetDraftContext, useSheetDraft } from '../../hooks/useSheetDraft';
import { ActionFeedback, Button } from '../ui';
import { VisitPhotoIdentityContext, buildVisitPhotoIdentity } from './FastCompletePhotoSlots';

// The stop's sheet has the note, the closeout and the contact block.
const ofStop = (ctx) => ({ ...ctx, wrapUp: false, fastCompletePhase1: false });

/** On a stop's sheet the tip and the blog post are the lead visit's, so they are not read for the others. */
export const NO_READ = async () => null;

function PageMessage({ ctx, why }) {
  return (
    <>
      <ActionFeedback error={!!ctx.loadError} className="tech-visit-feedback tech-visit-loading">{why || 'Loading…'}</ActionFeedback>
      {ctx.loadError && <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Retry</Button>}
    </>
  );
}

/** `form(ctx)` is the visit's own form, once `ctx` has been read. */
export function StopPage({ ctx, service, operatorId, submission, onPart, form }) {
  const stopCtx = useMemo(() => ofStop(ctx), [ctx]);
  const visitIdentity = useMemo(() => buildVisitPhotoIdentity(service, ctx, operatorId), [service, ctx, operatorId]);
  // The visit's own draft, the one its own sheet keeps.
  const draft = useSheetDraft({ service, operatorId, submission });
  const sheetDraft = useContext(SheetDraftContext);
  useEffect(() => sheetDraft?.addPage(draft), [sheetDraft, draft]);
  const why = ctx.loading ? '' : ctx.loadError || ctx.blockedReason;
  const cannot = !!why;
  useEffect(() => { if (cannot) onPart({ cannot, touched: false, missing: '', action: null }); }, [cannot, onPart]);
  const touch = () => draft?.touch();
  return ctx.loading || cannot ? <PageMessage ctx={ctx} why={why} /> : (
    // A pin that is only dragged is a pointer, not a click.
    <div onPointerDownCapture={touch} onInputCapture={touch} onChangeCapture={touch} onClickCapture={touch}>
      <SheetDraftContext.Provider value={draft}>
        <VisitPhotoIdentityContext.Provider value={visitIdentity}>{form(stopCtx)}</VisitPhotoIdentityContext.Provider>
      </SheetDraftContext.Provider>
    </div>
  );
}
