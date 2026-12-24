// client/src/components/tech/FullFormVisitParts.jsx
//
// The full completion form's share of the field-clarity look (owner 2026-12-21). WDO and pretreatment keep the earlier
// layout (lib/classic-complete-sheet.js).
import React from 'react';
import CompleteServiceContactBlock from './CompleteServiceContactBlock';
import { VisitDetailsContext } from './FastCompleteHeaderParts';
import { VisitCustomerMessages } from './CustomerMessages';
import { keepsClassicCompleteSheet } from '../../lib/classic-complete-sheet';

export function FullFormContact({ service, contact, request, onViewDetails }) {
  return (
    <VisitDetailsContext.Provider value={{ open: onViewDetails && (() => onViewDetails(service)) }}>
      <CompleteServiceContactBlock service={service} contact={contact} />
      <VisitCustomerMessages serviceId={service?.id} request={request} enabled={!keepsClassicCompleteSheet(service)} />
    </VisitDetailsContext.Provider>
  );
}

// The product's name on its own line above its rate and amount.
export function AppliedProductName({ service, product, style }) {
  const look = keepsClassicCompleteSheet(service)
    ? { fontWeight: 500, flex: 1, ...style }
    : { ...style, fontWeight: 600, flex: '1 1 100%', fontSize: 16 };
  return <span style={{ minWidth: 120, ...look }}>{product.displayName || product.name}</span>;
}
