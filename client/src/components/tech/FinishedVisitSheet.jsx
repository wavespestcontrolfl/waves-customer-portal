// A finished visit that still needs something, opened from its row on the green strip: the same finished screen the
// completion sheet shows, on its own (owner 2026-12-23).
import { useId, useRef, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import { FastCompleteFrame, SavedView, SheetHeader } from './FastCompleteParts';
import { CollectPayment, CustomerTextResult, SentSummary } from './FastCompleteReport';

export default function FinishedVisitSheet({ hold, request, onClose, onDone }) {
  const isMobile = useIsMobile();
  const titleId = useId();
  const dialogRef = useRef(null);
  const [paying, setPaying] = useState(false);
  const { result, serviceRow } = hold;
  const service = { ...serviceRow, id: hold.serviceId, driveway: null };
  const close = () => { if (!paying) onClose(); };
  return (
    <FastCompleteFrame isMobile={isMobile} dialogRef={dialogRef} titleId={titleId} onDismiss={close}>
      <SheetHeader titleId={titleId} title="Visit complete" service={service} visit={null} done onClose={close} />
      <SavedView opened doneLabel="Done" service={service} response={result} onCompleted={onDone}>
        <SentSummary result={result} base={`/admin/dispatch/${hold.serviceId}`} request={request} followupBooking={hold.followupBooking === true} />
        {!result?.completionSmsStatus && <CustomerTextResult outcome={result?.customerText} />}
        <CollectPayment result={result} service={service} onPaymentOpen={setPaying} />
      </SavedView>
    </FastCompleteFrame>
  );
}
