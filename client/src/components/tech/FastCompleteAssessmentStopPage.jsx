// client/src/components/tech/FastCompleteAssessmentStopPage.jsx
//
// The same stop's Waves Assessment as one page of a stop's Complete service sheet (owner 2027-01-01): its own sheet's form, and the
// Send assessment that follows once it is finished.
import React, { useEffect } from 'react';
import { SheetDraftContext, useSheetDraft } from '../../hooks/useSheetDraft';
import { usePhotoManager } from './FastCompleteParts';
import { AssessmentForm, VisitAssessment, useVisitAssessment } from './FastCompleteAssessmentSheet';
import TechServicePhotosModal from './TechServicePhotosModal';

export function AssessmentStopPage({ service, request, operatorId, submission, locked, isMobile: _phone, dictationPending, onDictationPending, products: _own, onOverlay, ...stop }) {
  // The visit's own draft, the one its own sheet keeps.
  const draft = useSheetDraft({ service, operatorId, submission });
  const assessment = useVisitAssessment(service.id, request);
  const photos = usePhotoManager(service);
  // The photos open over the whole sheet.
  const { isOpen, close } = photos;
  useEffect(() => {
    if (!isOpen) return undefined;
    onOverlay(<TechServicePhotosModal serviceId={service.id} customerName={service.customerName} onClose={close} />);
    return () => onOverlay(null);
  }, [isOpen, close, onOverlay, service.id, service.customerName]);
  const touch = () => draft?.touch();
  return (
    <div onInputCapture={touch} onChangeCapture={touch} onClickCapture={touch}>
      <SheetDraftContext.Provider value={draft}>
        <AssessmentForm stop={stop} service={service} request={request} submission={submission} locked={locked} photos={photos} assessment={assessment} dictationPending={dictationPending} onDictationPending={onDictationPending} />
      </SheetDraftContext.Provider>
    </div>
  );
}

/** As on its own saved view: built from the finished visit's photos, then reviewed and sent. */
export function SendAssessment({ serviceId, request }) {
  return <VisitAssessment title="Send assessment" assessment={useVisitAssessment(serviceId, request)} />;
}
