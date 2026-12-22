import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../utils/admin-fetch";

// Each composer loads the shared library on first open; filtering stays local.
export default function useLinkLibrary(open) {
  const [links, setLinks] = useState(null);
  const [labels, setLabels] = useState([]);
  const [techLinkTextsEnabled, setTechLinkTextsEnabled] = useState(false);
  const [referralPartners, setReferralPartners] = useState([]);
  const [partnerNotifySmsEnabled, setPartnerNotifySmsEnabled] = useState(false);
  const [receiptLinksEnabled, setReceiptLinksEnabled] = useState(false);
  const [consultationLinksEnabled, setConsultationLinksEnabled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    if (!open || links) {
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    adminFetch("/admin/communications/link-library")
      .then((data) => {
        if (!cancelled) {
          setLinks(Array.isArray(data.links) ? data.links : []);
          setLabels(Array.isArray(data.labels) ? data.labels : []);
          setTechLinkTextsEnabled(data.techLinkTextsEnabled === true);
          setReferralPartners(Array.isArray(data.referralPartners) ? data.referralPartners : []);
          setPartnerNotifySmsEnabled(data.partnerNotifySmsEnabled === true);
          setReceiptLinksEnabled(data.receiptLinksEnabled === true);
          setConsultationLinksEnabled(data.consultationLinksEnabled === true);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(`Couldn't load the link library: ${err.message}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [open, links, attempt]);

  return {
    links,
    labels,
    techLinkTextsEnabled,
    referralPartners,
    partnerNotifySmsEnabled,
    loading,
    error,
    retry,
    receiptLinksEnabled,
    consultationLinksEnabled,
  };
}
