// client/src/components/tech/FastCompleteTreeShrubStopPage.jsx
//
// The same stop's tree and shrub visit as one page of a stop's Complete service sheet (owner 2027-01-01): its own sheet's form.
import React from 'react';
import { NO_READ, StopPage } from './FastCompleteStopPage';
import { TreeShrubForm, useTreeShrubContext } from './FastCompleteTreeShrubSheet';

export function TreeShrubStopPage({ service, request, operatorId, submission, products: _own, onOverlay: _none, locked, isMobile, dictationPending, onDictationPending, ...stop }) {
  const ctx = useTreeShrubContext({ base: `/admin/dispatch/${service.id}`, request, service });
  const shared = { stop, service, request, submission, locked, isMobile, dictationPending, onDictationPending };
  return <StopPage ctx={ctx} service={service} operatorId={operatorId} submission={submission} onPart={stop.onPart} form={(stopCtx) => <TreeShrubForm {...shared} tipRequest={NO_READ} ctx={stopCtx} />} />;
}
