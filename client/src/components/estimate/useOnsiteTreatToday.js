import { useCallback, useState } from 'react';

// Encapsulates Treat-Today on-site Waves Assessment state for EstimateViewPage
// (GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT) so EstimateViewPageInner stays lean.
export function useOnsiteTreatToday({
  data,
  existingAppointment,
  readOnlyPreview,
  ctaPhaseRef,
  lockedPhases,
  reservationRef,
  releaseHeldReservation,
  setReservation,
  setSelectedSlotId,
  setSelectedSlotMeta,
  setPaymentPreference,
  setCtaPhase,
  setError,
  loadEstimate,
}) {
  const [selectedId, setSelectedId] = useState(null);
  const [hidden, setHidden] = useState(false);

  const clear = useCallback(() => setSelectedId(null), []);

  const selectToday = useCallback((visitId) => {
    if (lockedPhases.has(ctaPhaseRef.current)) return;
    if (reservationRef.current?.scheduledServiceId) {
      releaseHeldReservation(reservationRef.current.scheduledServiceId);
    }
    setReservation(null);
    setSelectedSlotId(null);
    setSelectedSlotMeta({
      date: data?.onsiteAssessmentOffer?.scheduledDate || null,
      time: 'Today while your tech is on site',
    });
    setSelectedId(visitId);
  }, [lockedPhases, ctaPhaseRef, reservationRef, releaseHeldReservation, setReservation, setSelectedSlotId, setSelectedSlotMeta, data]);

  const pickOtherDay = useCallback(() => {
    if (lockedPhases.has(ctaPhaseRef.current)) return;
    setSelectedId(null);
    setSelectedSlotMeta(null);
    setPaymentPreference(null);
  }, [lockedPhases, ctaPhaseRef, setSelectedSlotMeta, setPaymentPreference]);

  const handleUnavailable409 = useCallback(async (body) => {
    if (body?.code !== 'ONSITE_ASSESSMENT_UNAVAILABLE') return false;
    setSelectedId(null);
    setHidden(true);
    setCtaPhase('configure');
    setReservation(null);
    setPaymentPreference(null);
    setError(body.error || 'Your tech has left — please pick a day below.');
    await loadEstimate();
    return true;
  }, [setCtaPhase, setReservation, setPaymentPreference, setError, loadEstimate]);

  const acceptScheduleFields = useCallback((existingAppointment, selectedSlotId) => ({
    slotId: (existingAppointment || selectedId) ? undefined : selectedSlotId,
    existingAppointmentId: existingAppointment?.id,
    ...(selectedId ? { treatTodayAssessmentId: selectedId } : {}),
  }), [selectedId]);

  const enterReviewIfSelected = useCallback((pref) => {
    if (!selectedId) return false;
    setPaymentPreference(pref);
    setReservation({ treatTodayAssessmentId: selectedId });
    setCtaPhase('review');
    setError(null);
    return true;
  }, [selectedId, setPaymentPreference, setReservation, setCtaPhase, setError]);

  const offer = !hidden && !existingAppointment && !readOnlyPreview
    ? data?.onsiteAssessmentOffer || null
    : null;

  const viewFlags = (canShowFirstVisitSlotPicker, selectedSlotId) => ({
    cardOffer: canShowFirstVisitSlotPicker ? offer : null,
    showPicker: canShowFirstVisitSlotPicker && !selectedId,
    hasPick: Boolean(selectedSlotId || selectedId),
  });

  return { selectedId, offer, clear, selectToday, pickOtherDay, handleUnavailable409, acceptScheduleFields, enterReviewIfSelected, viewFlags };
}
