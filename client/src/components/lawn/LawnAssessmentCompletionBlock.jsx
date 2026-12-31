// client/src/components/lawn/LawnAssessmentCompletionBlock.jsx
//
// The lawn photo step of a lawn completion: three photo slots (3-photo cap),
// last visit's photo beside today's, and Confirm photos. No lawn score is asked
// for or shown (owner 2026-12-22). Shared by SchedulePage's full completion form
// and FastCompleteLawnSheet.
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { createVisitReview, visitReviewPayload } from "./LawnVisitReview";
import { Button, Input, Select, UiSurface } from "../ui";
import ValueRow from "../tech/ValueRow";

import "./lawn-assessment-controls.css";

const PILL = "lawn-assessment-action";
const PILL_OUTLINE = `${PILL} lawn-assessment-outline`;
const FIELD = "!rounded-[12px] !border !border-[#E5E5E5]";
const MENU = "flex min-w-0 flex-1 flex-col gap-1 text-14 text-ink-secondary";
const MENU_SELECT = "!pl-3 !pr-6";
import { SHOTS as LAWN_SHOTS, addPhotos as addLawnPhotos, assignShotZone, describeAddResult, dropStalePicks, pickOptions, pickedKey, setLabelPick, planFileReads } from "../../lib/lawn-photo-shots";
import { extractPhotoExif } from "../../lib/photo-exif";
import LawnSideBySideSlots, { RemovePhoto } from "./LawnSideBySideSlots";
import { assignMissingRequiredZones, hasRequiredLawnPhotos, lawnPhotoReadiness } from "./lawnPhotoRequirement";
import useAutoLawnComparison from "./useAutoLawnComparison";
import { adminFetch } from "../../utils/admin-fetch";

// Lawn closeout requires the Front photo; Close-up and Problem spot are optional
// (owner 2026-12-24; 3-photo cap).
const QUICK_PHOTO_CAP = 3;

function mergeConfirmedResult(base, savedAssessment, visitAssessment) {
  return {
    ...base,
    assessment: savedAssessment || base.assessment,
    visitAssessment: visitAssessment ?? base.visitAssessment,
  };
}

function confirmErrorReadyState(err) {
  const status = Number(err?.status);
  return status >= 400 && status < 500 ? true : "failed";
}

function pickConfirmReview(isNewAssessment, existingReview, nextReview) {
  return isNewAssessment ? (nextReview || existingReview) : (existingReview || nextReview);
}

// Owner ruling 2026-09-24: an optional per-photo slot label. All optional —
// no count requirement, no blocking. 'front' is the only slot the report's
// before/after slider pairs across visits (server/services/lawn-visit-input.js
// PHOTO_ZONES); close_up/trouble are a different spot every visit and never
// pair. Kept in parity with PHOTO_ZONE_LABELS in
// client/src/components/lawn/LawnVisitReview.jsx.
const LAWN_PHOTO_ZONES = [
  { value: "front", label: "Front" },
  { value: "close_up", label: "Close-up" },
  { value: "trouble", label: "Trouble / watch area" },
];

// Stress flags and the "Protocol field checks" inputs (thatch, chinch pair,
// nematode/large-patch pills, Soil K, protocol notes) were removed from this
// sheet entirely (owner trim 2026-08-07) — nearly all were captured on every
// visit and read by nothing, and the owner ruled the rest off too. The
// completion capture is now photos and the gauge reading. The server endpoints still accept the retired keys from old
// payloads. Soil K no longer has a client input anywhere, so the plan
// engine's profile-completeness check no longer requires it; drought_stress
// likewise no longer reaches the planner's drought-prep selection — both are
// deliberate owner rulings, not oversights.

function resizeLawnAssessmentImage(dataUrl, maxEdge = 1600, quality = 0.90) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const longEdge = Math.max(img.width, img.height);
      if (longEdge <= maxEdge) return resolve(dataUrl);
      const scale = maxEdge / longEdge;
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", quality));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

export async function readLawnAssessmentPhoto(file) {
  const captureExif = await extractPhotoExif(file).catch(() => null);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const resized = await resizeLawnAssessmentImage(reader.result);
      resolve({
        data: resized,
        preview: resized,
        name: file.name,
        mimeType: resized.match(/data:([^;]+)/)?.[1] || file.type || "image/jpeg",
        rawFile: file,
        ...(captureExif ? { captureExif } : {}),
      });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// The lawn sheet (compact) is a field screen with 48px targets; the Schedule form keeps 44px.
const SURFACE_DENSITY = { true: "touch", false: "comfortable" };

// Under a photo: which shot it is (all optional, and only one photo holds "front" at a time: setPhotoZone) and, with
// GATE_LAWN_PHOTO_LABEL_PICK, what the customer reads under it, which starts as the shot's own words.
function PhotoMenus({ photo, index, shotList, labelPick, disabled, labelDisabled, onZone, onLabel, className }) {
  const shots = shotList ? LAWN_SHOTS.map((shot) => ({ value: shot.key, label: shot.label })) : LAWN_PHOTO_ZONES;
  return (
    <div className={className}>
      <label className={MENU}>
        Photo
        <Select value={photo.zone || ""} disabled={disabled} onChange={(e) => onZone(index, e.target.value || null)} aria-label={`Slot for photo ${index + 1}`} className={MENU_SELECT}>
          <option value="">No slot</option>
          {shots.map((zone) => <option key={zone.value} value={zone.value}>{zone.label}</option>)}
        </Select>
      </label>
      {labelPick && shotList && photo.zone && (
        <label className={MENU}>
          Customer sees
          <Select value={pickedKey(photo)} disabled={labelDisabled} onChange={(e) => onLabel(index, e.target.value)} aria-label={`Shown to the customer as, photo ${index + 1}`} className={MENU_SELECT}>
            {pickOptions().map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
      )}
    </div>
  );
}

// Quietly archive full-res phone originals in the background after /assess
// succeeds. Sequential with one silent retry on network/5xx error; never
// blocks closeout or surfaces an error banner on weak cell signal.
// One send per photo: the background read and Confirm can both hold the same
// /assess reply. A send that failed frees the photo for a later try.
const originalsStarted = new Set();
export async function uploadOriginalPhotosInBackground(photoIds, capturedPhotos) {
  if (!Array.isArray(photoIds) || !photoIds.length) return;
  for (const entry of photoIds) {
    const rawFile = capturedPhotos?.[entry?.index]?.rawFile;
    if (!entry?.id || !rawFile || originalsStarted.has(entry.id)) continue;
    originalsStarted.add(entry.id);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const body = new FormData();
        body.append("photo", rawFile, rawFile.name || "lawn-original.jpg");
        await adminFetch(`/admin/lawn-assessment/photos/${entry.id}/original`, {
          method: "POST",
          body,
          redirectOn401: false,
        });
        break;
      } catch (err) {
        const status = err?.status;
        if (attempt === 1 || (status >= 400 && status < 500)) { originalsStarted.delete(entry.id); break; }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
}

// What the block's buttons can do right now: one rule for the in-flow buttons,
// the sheet's bar button and the ref handle. A photo still being read holds Confirm
// until all picked files finish decoding.
function abilities({ disabled, hasResult, confirmed, confirming, modeKnown, photoCount, photoCap, readsInFlight, photosReady }) {
  const idle = !disabled && !confirming;
  return {
    addPhoto: !hasResult && idle && modeKnown && photoCount < photoCap,
    analyze: false,
    confirm: !confirmed && !disabled && !confirming && (hasResult || (photosReady && readsInFlight === 0)),
  };
}

// Which known trouble area the problem photo shows, asked once there is one (owner 2026-12-26): the side, then the problem only when
// that side has more than one. A second tap takes it off (a new spot).
function ProblemSpotAnchorRow({ show = true, photos, shotList, troubleAnchor, disabled, confirming }) {
  const [side, setSide] = useState(null);
  const spots = troubleAnchor?.spots || [];
  const active = spots.find((spot) => spot.id === troubleAnchor.activeId);
  const shownSide = active?.place ?? side;
  const hasPhoto = photos.some((photo) => !shotList || photo.zone === "trouble");
  if (!show || !hasPhoto || (!spots.length && !troubleAnchor?.zoomWarn)) return null;
  const at = (place) => spots.filter((spot) => spot.place === place);
  const pickSide = (place) => {
    const off = shownSide === place;
    setSide(off ? null : place);
    troubleAnchor.setActiveId(!off && at(place).length === 1 ? at(place)[0].id : null);
  };
  const chip = (key, label, pressed, onClick) => (
    <Button key={key} type="button" variant="secondary" className="lawn-assessment-action" aria-pressed={pressed} disabled={disabled || confirming} onClick={onClick}>{label}</Button>
  );
  const sides = [...new Map(spots.map((spot) => [spot.place, spot.placeLabel])).entries()];
  return (
    <div className="flex flex-col gap-1.5" role="region" aria-label="Link problem photo to known spot">
      <div className="flex flex-wrap gap-1.5">
        {sides.map(([place, label]) => chip(place, String(label || place).replace(/ side$/, ""), shownSide === place, () => pickSide(place)))}
      </div>
      {at(shownSide).length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {at(shownSide).map((spot) => chip(spot.id, spot.typeLabel, spot.id === active?.id, () => { setSide(shownSide); troubleAnchor.setActiveId(spot.id === active?.id ? null : spot.id); }))}
        </div>
      )}
      {troubleAnchor.zoomWarn && (
        <div role="status" className="text-14 text-zinc-700">{troubleAnchor.zoomWarn}</div>
      )}
    </div>
  );
}

function serializeAssessPhoto(photo, labelPick) {
  return {
    data: photo.data.split(",")[1],
    mimeType: photo.mimeType || "image/jpeg",
    ...(photo.zone ? { zone: photo.zone } : {}),
    ...(labelPick && photo.zone && photo.labelKey && photo.labelKey !== photo.zone ? { labelKey: photo.labelKey } : {}),
    ...(photo.captureExif ? { captureExif: photo.captureExif } : {}),
  };
}

function buildAssessmentState(response) {
  const nextReview = createVisitReview(
    response.visitAssessment,
    response.assessment?.observations !== undefined ? response.assessment.observations : response.observations,
  );
  return { nextResult: { ...response }, nextReview };
}

function assertValidAssessmentResponse(response) {
  if (response && response.success !== false && response.assessment && response.assessment.id) return;
  const err = new Error(response?.message || "Assessment failed. Retake photos and try again.");
  err.status = 422;
  throw err;
}

function LawnAssessmentCompletionBlock({
  service,
  // The fetcher the lookup, analyze and confirm calls go through: the host
  // page's own admin fetch (it returns the parsed body and throws an Error
  // carrying .status and .code).
  request,
  disabled,
  onConfirmed,
  // Fires false while the existing-assessment lookup is in flight and true
  // once it settles — the parent must not treat the pre-load null confirmed
  // id as "retake pending".
  onReady,
  // Height measurement stays optional; separate lawn-length photo capture is retired.
  showGaugeReading = false,
  gaugeHeightIn = null,
  // Admin hosts only (SchedulePage): once confirmed, a link to the customer
  // report preview for this open visit (/admin/report-preview/:serviceId,
  // read-only, sends nothing). The tech sheet leaves it off.
  showReportPreview = false,
  onGaugeHeight,
  // The tech's free-text visit notes (owned by CompletionPanel) — passed through
  // so the AI photo analysis can factor them in alongside the images.
  technicianNotes = "",
  // The Fast Complete sheet's one-screen mode (owner 2026-10-04): the shot list
  // is the four named slots (COMPACT_SLOTS), the count is a plain "n added",
  // no minimum-photos hint; then Confirm photos and Retake. onProgress reports { photos,
  // assessed } so the sheet can say what is missing, plus whether each of this
  // block's own buttons can be pressed right now (canAddPhoto, canAnalyze,
  // canConfirm) and whether an analysis or confirm is running. The ref's handle
  // ({ analyze, confirm, openPhotoPicker }) lets the sheet's bottom button run
  // the same step as the in-flow button, with the same disabled rules. The full
  // completion form passes neither and is unchanged.
  compact = false, photosOptional, hasCapture, // a one-time lawn service (owner 2026-12-24); Video and Photos stand above it
  onProgress,
  // The lawn sheet's treatment guide (GATE_LAWN_TREATMENT_GUIDE): one soft prompt for a close-up of
  // the blades and crown when the photos include a problem area. Off everywhere else.
  closeUpPrompt,
  // Inline Problem-spot link to a known trouble area (replaces top Anchor banner, owner 2026-12-15).
  troubleAnchor,
}, ref) {
  const serviceId = service?.id;
  const [photos, setPhotosState] = useState([]);
  // The photo list's source of truth is this ref: every change goes through
  // setPhotos below, which computes from the latest list and mirrors it into
  // state. A read that lands after a re-render (or another read) therefore
  // always decides against what is really held, with no stale closure.
  const photosRef = useRef([]);
  const setPhotos = (update) => {
    const next = typeof update === "function" ? update(photosRef.current) : update;
    photosRef.current = next;
    setPhotosState(next);
  };
  // GATE_LAWN_SHOT_LIST (lawn report rebuild P18): the server says so in the
  // existing-assessment lookup below. Off (the default, and on any lookup
  // failure) the step keeps its three optional slots and 3-photo cap.
  const [shotList, setShotList] = useState(false);
  // GATE_LAWN_PHOTO_LABEL_PICK: the same lookup says whether to show the customer-label chooser (off by default).
  const [labelPick, setLabelPickOn] = useState(false);
  // Visit-1 front lawn reference photo (owner 2026-12-03), from the same lookup.
  const [baselineFrontPhoto, setBaselineFrontPhoto] = useState(null);
  // Previous confirmed visit's photos (owner 2026-12-18), from the same lookup.
  const [lastVisitPhotos, setLastVisitPhotos] = useState([]);
  // False until the lookup below has answered (or failed): the mode decides the
  // photo cap, so capture waits for it rather than truncating at 3 photos and
  // then switching to 8.
  const [modeKnown, setModeKnown] = useState(false);
  const pendingShotRef = useRef(null);
  // Shots whose photo is still being read: held so a second tap on the same
  // one-photo shot cannot queue a duplicate while the first decode is in flight.
  const [readingShots, setReadingShots] = useState([]);
  const [readsInFlight, setReadsInFlight] = useState(0); // every picker, tagged or not
  // Photos being decoded right now (total, and per tapped shot): counted so two
  // quick picks cannot each decode a full batch.
  const inFlightRef = useRef({ total: 0, byShot: {} });
  const photoCap = QUICK_PHOTO_CAP;
  const [result, setResult] = useState(null);
  const [visitReview, setVisitReview] = useState(null);
  const [confirmedId, setConfirmedId] = useState(null);
  const [loading, setLoading] = useState(false);
  const analyzing = false;
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef(null);
  useEffect(() => {
    let cancelled = false;
    setPhotos([]);
    setShotList(false);
    setLabelPickOn(false);
    setBaselineFrontPhoto(null);
    setLastVisitPhotos([]);
    setModeKnown(false);
    pendingShotRef.current = null;
    setReadingShots([]);
    setResult(null);
    setVisitReview(null);
    setConfirmedId(null);
    setError("");
    onConfirmed?.(null);
    onReady?.(false);
    if (!serviceId) {
      setModeKnown(true);
      onReady?.(true);
      return () => { cancelled = true; };
    }

    setLoading(true);
    request(`/admin/lawn-assessment/service/${serviceId}`)
      .then((data) => {
        if (cancelled) return;
        const d = data || {};
        if (d.shotListEnabled === true) setShotList(true);
        setLabelPickOn(d.labelPickEnabled === true);
        setBaselineFrontPhoto(d.baselineFrontPhoto ?? null);
        setLastVisitPhotos(Array.isArray(d.lastVisitPhotos) ? d.lastVisitPhotos : []);
        if (!d.assessment) return;
        const assessment = d.assessment;
        setResult({
          success: true, visitAssessment: d.visitAssessment, preSprayPhotoBrief: d.preSprayPhotoBrief, assessment,
          observations: assessment.observations || "",
        });
        setVisitReview(createVisitReview(d.visitAssessment, assessment.observations));
        if (assessment.confirmed_by_tech) {
          setConfirmedId(assessment.id);
          onConfirmed?.(assessment.id);
        }
      })
      .then(() => {
        if (!cancelled) onReady?.(true);
      })
      .catch(() => {
        // The lookup learned NOTHING — report failed, never ready: the parent
        // omits lawnAssessmentId so the server's visit-linked fallback (DB
        // truth) still finds an existing confirmed assessment.
        if (!cancelled) onReady?.("failed");
      })
      .finally(() => {
        if (!cancelled) { setLoading(false); setModeKnown(true); }
      });

    return () => {
      cancelled = true;
    };
  }, [serviceId]);

  async function addPhotos(event, pendingZone) {
    const files = Array.from(event.target.files || []);
    // A shot's own "Add" button tags the photos it brings in; only set while
    // the shot list is on, so this is null (every photo untagged) off.
    pendingShotRef.current = null;
    // Shot list off keeps its original pre-read cut at the 3-photo cap and its
    // all-at-once decode. On, the batch is bounded BEFORE any file is decoded
    // (room left after photos held and reads in flight; a shot's own room for its
    // Add button), the rest are named, and the kept files decode one at a time.
    let picked;
    let skipped = [];
    if (shotList) {
      ({ toRead: picked, skipped } = planFileReads(files, {
        held: photosRef.current,
        inFlight: inFlightRef.current.total,
        inFlightForShot: pendingZone ? (inFlightRef.current.byShot[pendingZone] || 0) : 0,
        shot: pendingZone,
        cap: photoCap,
      }));
    } else {
      picked = files.slice(0, Math.max(0, photoCap - photosRef.current.length));
    }
    if (!files.length || (picked.length === 0 && skipped.length === 0)) return;
    setError(describeAddResult({ rejected: skipped }));
    if (picked.length === 0) { if (fileRef.current) fileRef.current.value = ""; return; }
    if (pendingZone) setReadingShots((prev) => [...prev, pendingZone]);
    setReadsInFlight((n) => n + 1);
    if (shotList) {
      inFlightRef.current.total += picked.length;
      if (pendingZone) inFlightRef.current.byShot[pendingZone] = (inFlightRef.current.byShot[pendingZone] || 0) + picked.length;
    }
    try {
      let nextPhotos;
      if (shotList) {
        nextPhotos = [];
        for (const file of picked) nextPhotos.push(await readLawnAssessmentPhoto(file));
      } else {
        nextPhotos = await Promise.all(picked.map(readLawnAssessmentPhoto));
      }
      // One pure decision over the list as it is right now: photo cap, size
      // limits, per-shot room and tagging. Nothing is pre-checked outside it.
      const outcome = addLawnPhotos(photosRef.current, nextPhotos, { shot: pendingZone, shotList: showQuickSlots, cap: photoCap });
      const taggedPhotos = [
        ...photosRef.current,
        ...assignMissingRequiredZones(photosRef.current, outcome.photos.slice(photosRef.current.length), pendingZone, compact),
      ];
      setError((prev) => describeAddResult({ rejected: [...skipped, ...outcome.rejected], untagged: outcome.untagged }) || prev);
      if (taggedPhotos.length === photosRef.current.length) return;
      setPhotos(taggedPhotos);
      setResult(null);
      setConfirmedId(null);
      onConfirmed?.(null);
      return true;
    } catch (err) {
      setError(err.message || "Photo read failed");
    } finally {
      if (shotList) {
        inFlightRef.current.total -= picked.length;
        if (pendingZone) inFlightRef.current.byShot[pendingZone] -= picked.length;
      }
      if (pendingZone) setReadingShots((prev) => { const at = prev.indexOf(pendingZone); return at < 0 ? prev : prev.filter((_, i) => i !== at); });
      setReadsInFlight((n) => n - 1);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  // Only one photo may carry the "front" slot at a time — the before/after
  // slider pairs on it, so picking Front on another photo clears the prior
  // one. Picking the same slot again clears it (every slot, including none,
  // is a valid choice).
  function setPhotoZone(index, zone) {
    // Shot list on: every shot allows one photo (a problem area, two), so
    // picking a shot another photo holds moves it, as Front always has.
    if (shotList) {
      setPhotos((prev) => dropStalePicks(prev, assignShotZone(prev, index, zone)));
      return;
    }
    setPhotos((prev) => {
      const current = prev[index]?.zone || null;
      const next = current === zone ? null : zone;
      return prev.map((photo, i) => {
        if (i === index) return { ...photo, zone: next };
        if (next === "front" && photo.zone === "front") return { ...photo, zone: null };
        return photo;
      });
    });
  }

  function applyAssessmentResponse(response, capturedPhotos) {
    void uploadOriginalPhotosInBackground(response.photoIds, capturedPhotos);
    const { nextResult, nextReview } = buildAssessmentState(response);
    setResult(nextResult);
    setVisitReview(nextReview);
    return { ...nextResult, nextReview };
  }

  async function ensureTechAssessment(overridePhotos, preSpray) {
    if (!preSpray && result?.assessment?.id) return result;
    const inflight = preSpray ? null : await autoCompare.awaitMatchingInFlight();
    if (inflight?.response?.assessment?.id) return applyAssessmentResponse(inflight.response, inflight.captured);
    const capturedPhotos = overridePhotos || photos;
    const response = await request("/admin/lawn-assessment/assess", {
      method: "POST",
      body: JSON.stringify({
        customerId: service.customerId, serviceId: service.id,
        ...(preSpray ? { preSpray: true } : { scoringMode: "tech" }),
        photos: capturedPhotos.map((photo) => serializeAssessPhoto(photo, labelPick)),
        turfHeightIn: gaugeHeightIn, technicianNotes,
      }),
    });
    if (preSpray) return response;
    assertValidAssessmentResponse(response);
    return applyAssessmentResponse(response, capturedPhotos);
  }

  async function confirm() {
    if (!can.confirm) return;
    if (!result?.assessment?.id && !service?.customerId) return;
    autoCompare.cancelPending();
    setConfirming(true);
    onReady?.(false);
    setError("");
    try {
      const isNewAssessment = !result?.assessment?.id;
      const activeResult = await ensureTechAssessment();
      const reviewForConfirm = pickConfirmReview(isNewAssessment, visitReview, activeResult.nextReview);
      const { confirmed: confirmationComplete, assessment: savedAssessment, visitAssessment } = await request("/admin/lawn-assessment/confirm", {
        method: "POST",
        body: JSON.stringify({
          assessmentId: activeResult.assessment.id,
          ...visitReviewPayload(reviewForConfirm),
        }),
      });
      setResult((prev) => mergeConfirmedResult(prev || activeResult, savedAssessment, visitAssessment));
      if (visitAssessment) {
        setVisitReview(createVisitReview(visitAssessment, savedAssessment?.observations));
      }
      const nextId = savedAssessment?.id || activeResult.assessment.id;
      const assessmentId = confirmationComplete === false ? null : nextId;
      setConfirmedId(assessmentId);
      onConfirmed?.(assessmentId);
      onReady?.(true);
      setError(assessmentId ? "" : "The photos were not confirmed. Try again.");
    } catch (err) {
      setError(err.message || "Confirm failed");
      onReady?.(confirmErrorReadyState(err));
    } finally {
      setConfirming(false);
    }
  }

  const hasResult = !!result?.assessment?.id;
  const confirmed = !!confirmedId;
  const { photosReady, missingPhotoLabel, slots } = lawnPhotoReadiness(photos, { compact, hasResult, photosOptional, hasCapture, readingShots });
  const autoCompare = useAutoLawnComparison({
    // It starts by itself only once Front and Close-up are both in, so one optional photo never cuts the second short.
    active: { compact, hasResult, confirmed, photosReady: hasRequiredLawnPhotos(photos), confirming, disabled },
    service, photos,
    postAssess: (captured) => ensureTechAssessment(captured, true),
    onResolved: (response, captured) => applyAssessmentResponse(response, captured),
  });
  const can = abilities({ disabled, hasResult, confirmed, confirming, modeKnown, photoCount: photos.length, photoCap, readsInFlight, photosReady });
  function openPhotoPicker() {
    pendingShotRef.current = null;
    fileRef.current?.click();
  }
  useImperativeHandle(ref, () => ({
    confirm: () => { if (can.confirm) confirm(); },
    openPhotoPicker: () => { if (can.addPhoto) openPhotoPicker(); },
    // A picture found in the visit's video or photos, for a named photo that is still empty; false when not taken.
    takePhoto: (zone, file) => can.addPhoto && photosRef.current.every((photo) => photo.zone !== zone) && addPhotos({ target: { files: [file] } }, zone),
  }));
  useEffect(() => {
    onProgress?.({ photos: photos.length + readsInFlight, assessed: hasResult, photosReady, missingPhotoLabel, canAddPhoto: can.addPhoto, canAnalyze: false, canConfirm: can.confirm, analyzing: false, confirming });
  }, [photos.length, readsInFlight, hasResult, photosReady, missingPhotoLabel, can.addPhoto, can.confirm, confirming]);
  const showQuickSlots = compact || shotList;
  // Lawn length: on the lawn sheet (compact) a row of its own under the photos, before and after they are
  // confirmed; everywhere else beside the photo button.
  const gauge = {
    "aria-label": "Lawn length in inches",
    inputMode: "decimal", step: "0.25", min: "0.5", max: "8", placeholder: "e.g. 4", value: gaugeHeightIn ?? "", disabled: disabled || confirming,
    onChange: (e) => onGaugeHeight?.(e.target.value === "" ? null : Number(e.target.value)),
  };

  const removePhoto = (index) => setPhotos((prev) => prev.filter((_, i) => i !== index));
  const menusFor = (index) => (
    <PhotoMenus
      photo={photos[index]} index={index} shotList={shotList} labelPick={labelPick} className={showQuickSlots ? "lawn-photo-menus" : "mt-1 flex flex-col gap-1"}
      disabled={disabled || confirming} labelDisabled={disabled || analyzing || hasResult || confirmed || confirming}
      onZone={setPhotoZone} onLabel={(i, key) => setPhotos((prev) => setLabelPick(prev, i, key))}
    />
  );

  return (
    <UiSurface density={SURFACE_DENSITY[Boolean(compact)]} className="lawn-assessment-block flex flex-col gap-3 text-zinc-900">
      {loading && (
        <div className="text-14 text-zinc-500">Checking existing assessment...</div>
      )}
      {/* Capture row — always visible so the mowing-height reading can be
          added even after the assessment is analyzed (Codex P1). "Add turf photos" +
          "Analyze lawn" stay pre-analysis only. */}
      <input
        ref={fileRef}
        type="file"
        aria-label="Add turf photos"
        accept="image/*"
        multiple
        onChange={(event) => addPhotos(event, pendingShotRef.current)}
        className="hidden"
      />
      <div className="flex flex-wrap items-center gap-2">
        {!hasResult && !compact && (
          <>
            <Button
              variant="primary"
              className={PILL}
              onClick={openPhotoPicker}
              disabled={disabled || photos.length >= photoCap || confirming || !modeKnown}
            >
              Add turf photos
            </Button>
            <span className="text-14 text-zinc-500">{photos.length}/{photoCap}</span>
          </>
        )}
        {!modeKnown && <span role="status" data-testid="lawn-photo-mode-pending" className="text-14 text-zinc-500">Checking photo options…</span>}
        {showGaugeReading && !compact && (
          <>
            <span className="text-14 font-medium text-zinc-500">Lawn length</span>
            <Input type="number" className={`!w-20 ${FIELD}`} {...gauge} />
            <span className="text-14 text-zinc-500">inches</span>
          </>
        )}
      </div>
      {!hasResult && (
        <>
          {/* Side-by-side slots: Front required, Close-up and Problem spot optional (owner 2026-12-24). */}
          {showQuickSlots && (
            <LawnSideBySideSlots
              slots={slots} photos={photos} photoCap={photoCap}
              lastVisitPhotos={lastVisitPhotos} baselineFrontPhoto={baselineFrontPhoto}
              readingShots={readingShots}
              disabled={disabled} confirming={confirming}
              onAddSlot={(key) => { pendingShotRef.current = key; fileRef.current?.click(); }}
              onRemovePhoto={removePhoto} menusFor={menusFor}
              troubleRow={<ProblemSpotAnchorRow photos={photos} shotList={shotList} troubleAnchor={troubleAnchor} disabled={disabled} confirming={confirming} />}
            />
          )}
          <ProblemSpotAnchorRow show={!showQuickSlots} photos={photos} shotList={shotList} troubleAnchor={troubleAnchor} disabled={disabled} confirming={confirming} />
          {!showQuickSlots && photos.length > 0 && (
            <div className="u-scroll-strip flex gap-3 pr-2 pt-2">
              {photos.map((photo, index) => (
                <div key={`${photo.name}-${index}`} className="relative w-28">
                  <img src={photo.preview} alt="" className="block h-20 w-28 rounded-[12px] border border-[#E5E5E5] object-cover" />
                  <RemovePhoto label="Remove assessment photo" disabled={disabled || confirming} onClick={() => removePhoto(index)} />
                  {menusFor(index)}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {showGaugeReading && compact && <div data-testid="lawn-length-row"><ValueRow label="Lawn length (inches)" {...gauge} /></div>}
      {!loading && (
        <>
          <div className="flex gap-2">
            {confirmed ? (
              <div className="flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[12px] border border-[#E5E5E5] bg-[#F5F5F5] px-3 text-14 font-medium text-zinc-900">
                <span aria-hidden="true">{"\u2713"}</span>
                Photos confirmed
              </div>
            ) : null}
            {confirmed && showReportPreview && serviceId ? (
              <a
                className={`${PILL_OUTLINE} inline-flex items-center justify-center`}
                href={`/admin/report-preview/${encodeURIComponent(serviceId)}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Preview report
              </a>
            ) : null}
            {/* On the sheet the bottom button confirms. */}
            {confirmed || compact ? null : (
              <Button
                className={`flex-1 ${PILL}`}
                onClick={confirm}
                disabled={!can.confirm}
              >
                {confirming ? "Confirming..." : "Confirm photos"}
              </Button>
            )}
            {/* On the sheet each photo has its own ×, so this starts over only once they are read. */}
            {(hasResult || (!compact && photos.length > 0)) && (
              <Button
                variant="primary"
                className={PILL}
                onClick={() => {
                  autoCompare.cancelPending();
                  setPhotos([]); setResult(null); setVisitReview(null);
                  setConfirmedId(null); setError(""); onConfirmed?.(null);
                }}
                disabled={disabled || confirming}
              >
                Retake
              </Button>
            )}
          </div>
        </>
      )}
      {error && <div className="text-14 leading-normal text-alert-fg">{error}</div>}
    </UiSurface>
  );
}

// A declared function wrapped at export keeps the handler name the IB coverage census records.
export default forwardRef(LawnAssessmentCompletionBlock);
