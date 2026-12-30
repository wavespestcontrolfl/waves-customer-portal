// client/src/components/tech/FullFormVisitParts.jsx
//
// The full completion form's share of the field-clarity look (owner 2026-12-21). WDO and pretreatment keep the earlier
// layout (lib/classic-complete-sheet.js).
import React from 'react';
import CompleteServiceContactBlock from './CompleteServiceContactBlock';
import { VisitDetailsContext } from './FastCompleteHeaderParts';
import { BesideProductPhoto } from '../ProductPhoto';
import { VisitCustomerMessages } from './CustomerMessages';
import { keepsClassicCompleteSheet } from '../../lib/classic-complete-sheet';
import { bahiaStop } from '../../lib/quiet-notes';

export function FullFormContact({ service, contact, request, onViewDetails }) {
  return (
    <VisitDetailsContext.Provider value={{ open: onViewDetails && (() => onViewDetails(service)) }}>
      <CompleteServiceContactBlock service={service} contact={contact} />
      <VisitCustomerMessages serviceId={service?.id} request={request} enabled={!keepsClassicCompleteSheet(service)} />
    </VisitDetailsContext.Provider>
  );
}

// The product's picture and name on their own line above its rate and amount. The earlier layout keeps the name alone.
// `onBahia`: the visit's own lawn is recorded as Bahia (GET default-products), so Celsius and Blindside say to stay off it. A warning, never a block.
export function AppliedProductName({ onBahia, ...named }) {
  const stop = bahiaStop(named.product.name, onBahia);
  return <><ProductTitle {...named} />{stop && <span role="status" className="text-14 text-alert-fg" style={{ flex: '1 1 100%' }}>{stop}</span>}</>;
}

function ProductTitle({ service, product, style }) {
  const name = product.displayName || product.name;
  if (keepsClassicCompleteSheet(service)) return <span style={{ minWidth: 120, fontWeight: 500, flex: 1, ...style }}>{name}</span>;
  return (
    <span style={{ minWidth: 120, ...style, fontWeight: 600, flex: '1 1 100%', fontSize: 16 }}>
      <BesideProductPhoto as="span" productId={product.productId}>{name}</BesideProductPhoto>
    </span>
  );
}
