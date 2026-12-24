// Under "Inspection only" on a bait station visit, on the Complete service sheet and
// the full form alike: the server mints no invoice (server/services/closeout-waivers.js).
import React from 'react';
import { isUnbilledStationInspection } from '../../lib/completion-invoice-prediction';
import { attachedVisitInvoice } from './visitInvoice';

const carriesMoney = (service) => !!attachedVisitInvoice(service) || Number(service?.prepaidAmount) > 0;

export default function InspectionNotBilledNote({ service, className, style }) {
  return (
    <p className={className} style={style} role="status">
      This visit won’t be billed.{carriesMoney(service) ? ' An invoice or payment already on it isn’t removed.' : ''}
    </p>
  );
}

// The full form's, under its Visit outcome: only when that outcome is not billed.
export function FullFormNotBilledNote({ service, visitOutcome, color }) {
  if (!isUnbilledStationInspection(service, visitOutcome)) return null;
  return <InspectionNotBilledNote service={service} style={{ margin: '8px 0', fontSize: 14, color }} />;
}
