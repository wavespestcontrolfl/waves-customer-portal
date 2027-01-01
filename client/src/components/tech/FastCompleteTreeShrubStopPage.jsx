// client/src/components/tech/FastCompleteTreeShrubStopPage.jsx
//
// The same stop's tree and shrub visit as one page of a stop's Complete service sheet (owner 2027-01-01): its own sheet's form.
import React, { useEffect, useMemo } from 'react';
import { SheetDraftContext, useSheetDraft } from '../../hooks/useSheetDraft';
import { ActionFeedback, Button } from '../ui';
import { VisitPhotoIdentityContext, buildVisitPhotoIdentity } from './FastCompletePhotoSlots';
import { TreeShrubForm, useTreeShrubContext } from './FastCompleteTreeShrubSheet';

// The stop's sheet has the note, the closeout and the contact block.
const ofStop = (ctx) => ({ ...ctx, wrapUp: false, fastCompletePhase1: false });

// The tip and the blog post are the pest visit's, so they are not read for this one.
const NO_READ = async () => null;

export function TreeShrubStopPage({ service, request, operatorId, submission, locked, isMobile, dictationPending, onDictationPending, products: _own, onOverlay: _none, ...stop }) {
  const ctx = useTreeShrubContext({ base: `/admin/dispatch/${service.id}`, request, service });
  const stopCtx = useMemo(() => ofStop(ctx), [ctx]);
  const visitIdentity = useMemo(() => buildVisitPhotoIdentity(service, ctx, operatorId), [service, ctx, operatorId]);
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
        <VisitPhotoIdentityContext.Provider value={visitIdentity}>
          <TreeShrubForm stop={stop} service={service} request={request} tipRequest={NO_READ} ctx={stopCtx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} isMobile={isMobile} />
        </VisitPhotoIdentityContext.Provider>
      </SheetDraftContext.Provider>
    </div>
  );
}
