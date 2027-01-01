// client/src/components/tech/FastCompleteLawnReserviceStopPage.jsx
//
// The same stop's lawn re-service as one page of a stop's Complete service sheet (owner 2027-01-01): its own sheet's form.
import React from 'react';
import { LawnForm, useLawnReserviceContext } from './FastCompleteLawnReserviceSheet';
import { StopPage } from './FastCompleteStopPage';

export function LawnReserviceStopPage({ service, request, operatorId, submission, products: _own, onOverlay: _none, locked, isMobile, dictationPending, onDictationPending, ...stop }) {
  const ctx = useLawnReserviceContext({ base: `/admin/dispatch/${service.id}`, request, service });
  const shared = { stop, service, request, submission, locked, isMobile, dictationPending, onDictationPending };
  return <StopPage ctx={ctx} service={service} operatorId={operatorId} submission={submission} onPart={stop.onPart} form={(stopCtx) => <LawnForm {...shared} ctx={stopCtx} />} />;
}
