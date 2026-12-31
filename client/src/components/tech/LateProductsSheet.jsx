// admin-ui-standard: v1
// client/src/components/tech/LateProductsSheet.jsx
//
// The products of a visit already finished (owner 2026-12-30): the Complete service sheet's own product pickers and gallons, with nothing
// else of it. Saving records them on the visit's day; the customer gets no message. PUT /admin/dispatch/:id/late-products.
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useModalFocus from '../../hooks/useModalFocus';
import { adminFetch } from '../../utils/admin-fetch';
import { changesToSend } from '../../lib/late-products';
import { ActionFeedback, Button } from '../ui';
import { CompleteFooter, FastCompleteFrame, SheetHeader, useFastCompleteCloseGuard } from './FastCompleteParts';
import LateLawnProducts, { loadLawn } from './LateLawnProducts';
import LatePestProducts, { loadPest } from './LatePestProducts';

const LINES = { pest: { load: loadPest, Products: LatePestProducts }, lawn: { load: loadLawn, Products: LateLawnProducts } };
const dayText = (day) => new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

// What the pickers need, read together.
function useProductContext(view) {
  const [state, setState] = useState({ view, context: null, error: '' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ view, context: null, error: '' });
    LINES[view.line].load(view, adminFetch)
      .then((context) => { if (live) setState({ view, context, error: '' }); })
      .catch(() => { if (live) setState({ view, context: null, error: 'Could not load the products.' }); });
    return () => { live = false; };
  }, [view, attempt]);
  // Read for the products the visit had before: not these.
  return { ...(state.view === view ? state : { context: null, error: '' }), retry: () => setAttempt((n) => n + 1) };
}

// One save at a time. The same products sent again carry the same key, so a save whose answer was lost is never made twice.
function useSave({ view, onView, onSaved }) {
  const [state, setState] = useState({ submitting: false, error: '' });
  const last = useRef({ body: '', key: '' });
  const busy = useRef(false);
  const save = async ({ opened, now }) => {
    const changes = changesToSend(view.products, opened, now);
    if (busy.current) return;
    if (!changes.products.length && !changes.removed.length) { onSaved(); return; }
    const body = JSON.stringify({ version: view.version, ...changes });
    if (last.current.body !== body) last.current = { body, key: crypto.randomUUID() };
    busy.current = true;
    setState({ submitting: true, error: '' });
    try {
      onView(await adminFetch(`/admin/dispatch/${view.serviceId}/late-products`, { method: 'PUT', body: JSON.stringify({ version: view.version, saveKey: last.current.key, ...changes }) }));
      onSaved();
    } catch (err) {
      setState({ submitting: false, error: err?.message || 'The products did not save. Try again.' });
      // Somebody else saved first: the sheet starts again from what the visit has now.
      if (err?.details?.current?.eligible) onView(err.details.current);
    } finally {
      busy.current = false;
    }
  };
  return { ...state, save };
}

function Body({ view, submission, dialogRef }) {
  const { context, error, retry } = useProductContext(view);
  const { Products } = LINES[view.line];
  // What a product still needs comes into sight, its own name and amount with it.
  const toMissing = useCallback(() => {
    const ask = dialogRef.current?.querySelector('.tech-spot-area, .tech-product-amount-input');
    ask?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [dialogRef]);
  const footer = useCallback(({ missing = '', ready = null }) => (
    <CompleteFooter submission={submission} label={missing || 'Save'} missingReason={ready ? null : 'Save'} reasonInButton={!ready} onSubmit={missing ? toMissing : () => submission.save(ready())} />
  ), [submission, toMissing]);
  const head = (
    <div className="mb-4 flex items-baseline justify-between gap-3 text-zinc-900" style={{ fontSize: 16 }}>
      <span className="font-medium">{view.customerName}</span>
      <span className="u-nums shrink-0">{dayText(view.visitDate)}</span>
    </div>
  );
  if (context) return <Products key={view.version} view={view} context={context} request={adminFetch} locked={submission.submitting} head={head} footer={footer} />;
  return (
    <>
      <div className="tech-visit-body">
        {head}
        {error
          ? <ActionFeedback error className="tech-visit-feedback">{error} <Button variant="ghost" onClick={retry}>Retry</Button></ActionFeedback>
          : <ActionFeedback className="tech-visit-feedback tech-visit-loading">Loading…</ActionFeedback>}
      </div>
      {footer({})}
    </>
  );
}

/** `view`: the visit's products as the server gives them. `onView(view)`: what it has after a save. */
export default function LateProductsSheet({ view, onView, onClose }) {
  const isMobile = useIsMobile();
  const titleId = useId();
  const submission = useSave({ view, onView, onSaved: onClose });
  const { requestClose, frameProps } = useFastCompleteCloseGuard({ blocked: submission.submitting, onClose });
  const dialogRef = useModalFocus(true, requestClose);
  useLockBodyScroll(true);
  return (
    <FastCompleteFrame isMobile={isMobile} dialogRef={dialogRef} titleId={titleId} dialogClassName={view.line === 'lawn' ? 'tech-lawn-sheet' : undefined} onDismiss={requestClose} {...frameProps}>
      <SheetHeader titleId={titleId} title="Products" done submitting={submission.submitting} onClose={requestClose} />
      <Body view={view} submission={submission} dialogRef={dialogRef} />
    </FastCompleteFrame>
  );
}
