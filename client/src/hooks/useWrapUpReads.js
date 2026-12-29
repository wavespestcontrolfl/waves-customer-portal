// client/src/hooks/useWrapUpReads.js
//
// The three reads behind the Fast Complete Wrap-up (components/tech/FastCompleteWrapUp.jsx), each
// the full Complete Service form's own read: the re-entry stepper seeds, the customer's next
// scheduled visit, and the server preview of the "Automatic" review send time.
import { useEffect, useRef, useState } from 'react';
import { adoptSeed, reentrySeedsFrom, stepReentry } from '../lib/fast-complete-wrap-up';
import { alreadyReviewedFrom, firstAskReasonsFrom, firstReviewAskFrom, lateCloseAskKeptFrom, reviewPreviewSubmitVerdict, reviewSendPreviewPath } from '../lib/completion-review-timing';
import { composerMetaFrom } from '../lib/visit-followup-composer';
import { useDraftPart, useDraftSaved } from './useSheetDraft';

const PREVIEW_POLL_MS = 60 * 1000;

function reentryByHand({ ext, int }, seeds) {
  const byHand = { ext: ext === seeds.exteriorMinutes ? null : ext, int: int === seeds.interiorMinutes ? null : int };
  return byHand.ext === null && byHand.int === null ? undefined : byHand;
}

// What a hands-off completion would persist, per side. A failed read hides the steppers and posts nothing.
export function useReentrySteppers({ enabled, serviceId, base, requestRef, applicationsRecorded, products, initialExt = null, initialInt = null }) {
  const [seeds, setSeeds] = useState(null);
  // Only a time set by hand is kept, and never one a product label sets (`products`).
  const draftName = products === undefined ? 'reentry' : null;
  const kept = useDraftSaved(draftName);
  const startExt = initialExt ?? kept?.ext ?? null;
  const startInt = initialInt ?? kept?.int ?? null;
  const [ext, setExt] = useState(startExt);
  const [int, setInt] = useState(startInt);
  useDraftPart(draftName, seeds ? reentryByHand({ ext, int }, seeds) : kept);
  const seedsRef = useRef(null);
  useEffect(() => {
    if (!enabled || !serviceId) return undefined;
    let live = true;
    const adopt = (data) => {
      const next = reentrySeedsFrom(data);
      const prev = seedsRef.current;
      seedsRef.current = next;
      setSeeds(next);
      setExt((cur) => adoptSeed(cur, prev?.exteriorMinutes, next.exteriorMinutes));
      setInt((cur) => adoptSeed(cur, prev?.interiorMinutes, next.interiorMinutes));
    };
    const clear = () => {
      seedsRef.current = null;
      setSeeds(null);
      setExt((cur) => (startExt != null ? cur : null));
      setInt((cur) => (startInt != null ? cur : null));
    };
    requestRef.current(`${base}/reentry-defaults?applicationsRecorded=${applicationsRecorded ? 1 : 0}${products ? `&products=${encodeURIComponent(products)}` : ''}`)
      .then((data) => { if (live) adopt(data); })
      .catch(() => { if (live) clear(); });
    return () => { live = false; };
  }, [enabled, serviceId, base, applicationsRecorded, products, requestRef, startExt, startInt]);
  return { seeds, ext, int, byLabel: products !== undefined, stepExt: (delta) => setExt(stepReentry(delta)), stepInt: (delta) => setInt(stepReentry(delta)) };
}

export function useNextVisit({ enabled, customerId, requestRef }) {
  const [nextVisit, setNextVisit] = useState(null);
  useEffect(() => {
    if (!enabled || !customerId) return undefined;
    let live = true;
    requestRef.current(`/admin/schedule/next-visit?customerId=${customerId}`)
      .then((data) => { if (live && data?.nextVisit) setNextVisit(data.nextVisit); })
      .catch(() => {});
    return () => { live = false; };
  }, [enabled, customerId, requestRef]);
  return nextVisit;
}

// The preview, read again each minute while the review is asked for (the smart window is bucketed by
// time of day). Off, it is forgotten: a preview cached from before must not count as known at submit.
// `recheck(reviewTiming, { reportTextExpected })` is the submit-time read: it applies a fresh answer and returns the verdict
// (null to go on, else { message }), per the full form's guards (codex #4140 r3, r13, r18).
// `firstAskOpen`: the box is a choice (no suppression), so a first-ask verdict can matter while it is off.
// `alreadyReviewed` (GATE_REVIEW_ALREADY_REVIEWED): the server's read that the customer is marked as already
// reviewed ({ reviewedOn } or null). Once it says so, no review goes out, so the poll stops as for a box off.
export function useReviewPreview({ enabled, isAdmin = false, backdated = false, willReview, firstAskOpen = true, serviceId, serviceType, requestRef }) {
  const [preview, setPreview] = useState(null);
  const [previewStatus, setPreviewStatus] = useState('idle');
  const [retrySeq, setRetrySeq] = useState(0);
  // First review ask: the server's read that this customer was never asked. Kept when the
  // preview is cleared (box off), since the box still needs its label and its reason then.
  const [firstAsk, setFirstAsk] = useState(false);
  // GATE_REVIEW_ALREADY_REVIEWED: the marked-reviewed read and the off reasons a first ask may carry, kept the same way.
  const [alreadyReviewed, setAlreadyReviewed] = useState(null);
  const [optOutReasons, setOptOutReasons] = useState(() => firstAskReasonsFrom(null));
  const [composerMeta, setComposerMeta] = useState(null);
  const marked = !!alreadyReviewed;
  // An answer (not a failed read) carries both; gate off, they read as not marked and the one reason.
  // GATE_REVIEW_LATE_CLOSE_ASK: whether a backdated closeout keeps the ask. Null with the gate off or after a failed read: not kept.
  const [lateClose, setLateClose] = useState(null);
  const applyFacts = (data) => {
    setLateClose(data && 'lateCloseAskKept' in data ? lateCloseAskKeptFrom(data) : null);
    if (!data) return;
    setAlreadyReviewed(alreadyReviewedFrom(data));
    setOptOutReasons(firstAskReasonsFrom(data));
    setComposerMeta(composerMetaFrom(data));
  };
  const previewRef = useRef(null);
  previewRef.current = preview;
  const failureNoticedRef = useRef(false);
  const fetchPreview = () => requestRef.current(reviewSendPreviewPath(serviceType, serviceId)).catch(() => null);
  const retryPreview = () => setRetrySeq((n) => n + 1);
  useEffect(() => {
    if (!enabled || !willReview || marked) {
      setPreview(null);
      if (!enabled || !firstAskOpen) {
        setPreviewStatus('idle');
        return undefined;
      }
      // One read still names the first ask while the box is off (a failed first read, then the box
      // turned off), so the box knows the server will keep that ask on. No poll; the timing preview
      // stays unknown. The full form's CompletionPanel does the same.
      let gone = false;
      setPreviewStatus('loading');
      fetchPreview().then((data) => {
        const verdict = firstReviewAskFrom(data);
        if (!gone && verdict !== null) setFirstAsk(verdict);
        if (!gone) {
          applyFacts(data);
          setPreviewStatus(data && typeof data.schedulerEnabled === 'boolean' ? 'ready' : 'error');
        }
      });
      return () => { gone = true; };
    }
    let cancelled = false;
    setPreviewStatus('loading');
    const load = () => fetchPreview().then((data) => {
      // The first-ask verdict lands even if the box was just turned off (that stops the poll): the box
      // then turns itself back on unless the one reason was confirmed.
      const verdict = firstReviewAskFrom(data);
      if (verdict !== null) setFirstAsk(verdict);
      applyFacts(data);
      if (cancelled) return;
      setPreview(data);
      setPreviewStatus(data && typeof data.schedulerEnabled === 'boolean' ? 'ready' : 'error');
      if (data) failureNoticedRef.current = false;
    });
    load();
    const timer = setInterval(load, PREVIEW_POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [enabled, firstAskOpen, marked, serviceId, serviceType, willReview, requestRef, retrySeq]);

  const recheck = async (reviewTiming, { reportTextExpected = true, lateCloseShown = null } = {}) => {
    const fresh = await fetchPreview();
    const shown = previewRef.current;
    if (fresh) setPreview(fresh);
    applyFacts(fresh);
    const verdict = reviewPreviewSubmitVerdict({ reviewTiming, fresh, shown, failureNoticed: failureNoticedRef.current, reportTextExpected, lateCloseShown });
    if (verdict?.noticed) failureNoticedRef.current = true;
    if (verdict?.dropShown) setPreview(null);
    return verdict;
  };
  return { preview, previewStatus, retryPreview, previewRef, recheck, firstAsk, lateClose: backdated ? lateClose : null, alreadyReviewed, optOutReasons, composerMeta: isAdmin ? composerMeta : null };
}
