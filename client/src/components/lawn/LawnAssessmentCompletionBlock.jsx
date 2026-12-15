// client/src/components/lawn/LawnAssessmentCompletionBlock.jsx
//
// The lawn photo and scoring step of a lawn completion: three optional photo
// slots (3-photo cap), quick-start score bands with +/-5 steppers, and Confirm
// assessment (which records photos + tech scores in one confirm step). Shared by
// SchedulePage's full completion form and FastCompleteLawnSheet.
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import lawnScores from '@lawn-scores';
import { createVisitReview, visitReviewPayload } from "./LawnVisitReview";
import { derivePreSprayPhotoBrief } from "./derivePreSprayPhotoBrief";
import { Button, Input, Select, UiSurface } from "../ui";

// The full form's mobile page tokens (SchedulePage CompletionPanel): buttons are
// 999px pills, uppercase with 0.3px spacing, the secondary one an ink outline;
// fields are 12px-radius with a 1px #E5E5E5 hairline; cards 16px. The shared
// primitives are zinc, so these override (!) their radius, border and case.
const PILL = "!rounded-full !uppercase !tracking-[0.3px]";
const PILL_OUTLINE = `${PILL} !border !border-[#111111]`;
const FIELD = "!rounded-[12px] !border !border-[#E5E5E5]";
import LawnLastVisitScores from "./LawnLastVisitScores";
import { SHOTS as LAWN_SHOTS, addPhotos as addLawnPhotos, assignShotZone, describeAddResult, dropStalePicks, pickOptions, pickedKey, setLabelPick, planFileReads, shotIsFull } from "../../lib/lawn-photo-shots";
import { extractPhotoExif } from "../../lib/photo-exif";
import { formatTroubleSpotLabel } from "../tech/LawnTroubleAnchorStrip";
import useModalFocus from "../../hooks/useModalFocus";
import { adminFetch } from "../../utils/admin-fetch";

// Owner ruling 2026-12-04: trim closeout photo capture to three optional slots
// and a 3-photo cap (Front, Back or side, Problem spot).
const QUICK_PHOTO_CAP = 3;
const QUICK_SLOTS = [
  { key: "front", keys: ["front"], label: "Front", instruction: "Whole front lawn from the mailbox or driveway." },
  { key: "back", keys: ["back", "side"], label: "Back or side", instruction: "Optional: back lawn, or one side if gated." },
  { key: "trouble", keys: ["trouble"], label: "Problem spot", instruction: "Optional: only when something looks wrong." },
];

export const LAWN_ASSESSMENT_METRICS = [
  { key: "turf_density", label: "Density" },
  { key: "weed_suppression", label: "Weed control" },
  { key: "color_health", label: "Color" },
  { key: "stress_damage", label: "Condition" },
];

// Quick-start band values matching the Option 1 owner calibration (2026-12-04).
export const LAWN_SCORE_BANDS = [
  { key: "needs_work", label: "Needs work", value: 55 },
  { key: "watch", label: "Watch", value: 68 },
  { key: "healthy", label: "Healthy", value: 80 },
  { key: "strong", label: "Strong", value: 90 },
];

const EMPTY_TECH_SCORES = {
  turf_density: null,
  weed_suppression: null,
  color_health: null,
  stress_damage: null,
};

function allScoresEntered(scores) {
  return LAWN_ASSESSMENT_METRICS.every((metric) => lawnScores.lawnScoreValue(scores?.[metric.key]) != null);
}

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

function confirmIncompleteMessage(compact) {
  return compact
    ? "Fill all four scores before confirming."
    : "Scores saved. Complete the missing scores before confirming.";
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
// completion capture is now photos, the gauge reading, and the four score
// counters. The server endpoints still accept the retired keys from old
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

// Quietly archive full-res phone originals in the background after /assess
// succeeds. Sequential with one silent retry on network/5xx error; never
// blocks closeout or surfaces an error banner on weak cell signal.
export async function uploadOriginalPhotosInBackground(photoIds, capturedPhotos) {
  if (!Array.isArray(photoIds) || !photoIds.length) return;
  for (const entry of photoIds) {
    const rawFile = capturedPhotos?.[entry?.index]?.rawFile;
    if (!entry?.id || !rawFile) continue;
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
        if (attempt === 1 || (err?.status >= 400 && err?.status < 500)) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
}

function parseAssessmentScores(row = {}) {
  const turf_density = lawnScores.lawnScoreValue(row.turf_density ?? row.turfDensity);
  const weed_suppression = lawnScores.lawnScoreValue(row.weed_suppression ?? row.weedSuppression);
  const color_health = lawnScores.lawnScoreValue(row.color_health ?? row.colorHealth);
  // Preserve known AI components.
  const fungus_control = lawnScores.lawnScoreValue(row.fungus_control ?? row.fungusControl);
  const thatch_level = lawnScores.lawnScoreValue(row.thatch_level ?? row.thatchLevel);
  // Legacy assessments (created before the stress_damage column) have a null
  // stress_damage. Coercing that to 0 would make a plain re-confirm POST
  // stress_damage: 0, which /confirm treats as an explicit "push Stress to 0"
  // override and persists an artificially low score. Instead derive it exactly the
  // way the server's confirm fallback does — min(fungus, thatch, AI-floor) with the
  // legacy 95 floor — so posting the seeded chip value is a no-op, not an override.
  // Score scale 2 (GATE_LAWN_SCORE_SCALE_V2): Condition is a rating the server never
  // derives, so a blank one stays blank here until the technician enters it.
  const rawStress = lawnScores.lawnScoreValue(row.stress_damage ?? row.stressDamage);
  const components = [fungus_control, thatch_level].filter((value) => value != null);
  const derivable = Number(row.score_scale ?? row.scoreScale) !== 2;
  const stress_damage = rawStress != null
    ? rawStress
    : (derivable && components.length ? Math.min(...components, 95) : null);
  return { turf_density, weed_suppression, color_health, fungus_control, thatch_level, stress_damage };
}

// The AI's own read — shown beside a score the technician changed, never
// what's displayed (that's techScores/scoreSource, which may already hold the
// technician's entry from a prior partial save). Run-backed: the run's
// immutable scores_adjusted snapshot (visitAssessment.aiScores from the
// server), which a save never touches. Legacy (no run, visitAssessment null):
// the server's own read sent by the reload route, else the assessment row's
// RAW columns — stress_damage is read raw, never parseAssessmentScores's
// derived worst-of-fungus/thatch guess.
function resolveAiScores(assessment = {}, visitAssessment, serverAiScores) {
  if (visitAssessment?.aiScores) return visitAssessment.aiScores;
  // Legacy rows: the reload route sends the server's own AI read.
  if (serverAiScores) return serverAiScores;
  const raw = (a, b) => lawnScores.lawnScoreValue(assessment[a] ?? assessment[b]);
  return {
    turf_density: raw("turf_density", "turfDensity"),
    weed_suppression: raw("weed_suppression", "weedSuppression"),
    color_health: raw("color_health", "colorHealth"),
    fungus_control: raw("fungus_control", "fungusControl"),
    thatch_level: raw("thatch_level", "thatchLevel"),
    stress_damage: raw("stress_damage", "stressDamage"),
  };
}

// What the block's buttons can do right now: one rule for the in-flow buttons,
// the sheet's bar button and the ref handle. A photo still being read holds Confirm
// until all picked files finish decoding and all 4 scores are entered.
function abilities({ disabled, hasResult, confirmed, confirming, modeKnown, photoCount, photoCap, readsInFlight, scoresReady }) {
  const idle = !disabled && !confirming;
  return {
    addPhoto: !hasResult && idle && modeKnown && photoCount < photoCap,
    analyze: false,
    confirm: !confirmed && !disabled && !confirming && (hasResult || (scoresReady && photoCount > 0 && readsInFlight === 0)),
  };
}

// Passive monochrome Visit-1 angle reference beside/above the Front shot row
// (owner 2026-12-03, enlarged full-width 2026-12-15 so it is clearly readable
// on a phone). Collapses to a compact button once today's Front photo is added.
function BaselineFrontReference({ photo, hasFrontPhoto = false }) {
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [photo?.url]);
  const dialogRef = useModalFocus(open, () => setOpen(false));
  if (!photo?.url) return null;
  return (
    <>
      {hasFrontPhoto ? (
        <Button
          type="button"
          variant="secondary"
          data-testid="lawn-baseline-front-thumb"
          aria-label="Preview Visit 1 front lawn angle"
          className={PILL_OUTLINE}
          onClick={() => setOpen(true)}
        >
          Compare Visit 1
        </Button>
      ) : (
        <button
          type="button"
          data-testid="lawn-baseline-front-thumb"
          aria-label="Preview Visit 1 front lawn angle"
          onClick={() => setOpen(true)}
          className="block w-full overflow-hidden rounded-[12px] border border-[#E5E5E5] bg-[#F5F5F5] p-0 text-left"
        >
          <img
            src={photo.url}
            alt="Visit 1 front lawn reference"
            className="block h-[180px] w-full object-cover"
          />
          <span className="flex items-center justify-between px-3 py-1.5 text-14 font-medium text-zinc-900">
            <span>Match Visit 1 angle{photo.date ? ` (${photo.date})` : ""}</span>
            <span className="text-14 text-zinc-500">Tap to zoom</span>
          </span>
        </button>
      )}
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Visit 1 front lawn reference"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
        >
          <div
            ref={dialogRef}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-[16px] border border-[#E5E5E5] bg-white p-4 text-zinc-900"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="text-14 font-semibold text-zinc-900">
                Match Visit 1 angle{photo.date ? ` (${photo.date})` : ""}
              </div>
              <Button variant="secondary" className={PILL_OUTLINE} onClick={() => setOpen(false)}>
                Close
              </Button>
            </div>
            <img
              src={photo.url}
              alt="Visit 1 front lawn reference"
              className="block max-h-[65vh] w-full rounded-[12px] border border-[#E5E5E5] object-contain"
            />
          </div>
        </div>
      )}
    </>
  );
}

function ProblemSpotAnchorRow({ show = true, troubleAnchor, disabled, confirming }) {
  if (!show || (!troubleAnchor?.spots?.length && !troubleAnchor?.zoomWarn)) return null;
  return (
    <div className="flex flex-col gap-1.5 border-t border-[#E5E5E5] pt-2" role="region" aria-label="Link problem photo to known spot">
      {troubleAnchor.spots?.length > 0 && (
        <>
          <div className="text-14 text-zinc-600">Which spot is this photo of?</div>
          <div className="flex flex-wrap gap-1.5">
            {troubleAnchor.spots.map((spot) => (
              <Button
                key={spot.id}
                type="button"
                variant={troubleAnchor.activeId === spot.id ? "primary" : "secondary"}
                className={troubleAnchor.activeId === spot.id ? PILL : PILL_OUTLINE}
                disabled={disabled || confirming}
                onClick={() => troubleAnchor.setActiveId(spot.id)}
              >
                {formatTroubleSpotLabel(spot)}
              </Button>
            ))}
            <Button
              type="button"
              variant={troubleAnchor.activeId === null ? "primary" : "secondary"}
              className={troubleAnchor.activeId === null ? PILL : PILL_OUTLINE}
              disabled={disabled || confirming}
              onClick={() => troubleAnchor.setActiveId(null)}
            >
              New spot
            </Button>
          </div>
        </>
      )}
      {troubleAnchor.zoomWarn && (
        <div role="status" className="text-14 text-zinc-700">{troubleAnchor.zoomWarn}</div>
      )}
    </div>
  );
}

function QuickPhotoSlotItem({ shot, added, baselineFrontPhoto, troubleAnchor, addDisabled, disabled, confirming, onAdd }) {
  const showBaseline = shot.key === "front" && !!baselineFrontPhoto?.url;
  return (
    <li
      data-testid={`lawn-shot-${shot.key}`}
      className={`flex flex-col gap-2 rounded-[12px] border px-3 py-2 ${added ? "border-[#111111] bg-[#F5F5F5]" : "border-[#E5E5E5] bg-white"}`}
    >
      {showBaseline && !added && <BaselineFrontReference photo={baselineFrontPhoto} hasFrontPhoto={false} />}
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-14 font-medium text-zinc-900">
            {shot.label}
            {added ? " (added)" : ""}
          </div>
          <div className="text-14 leading-snug text-zinc-500">
            {showBaseline ? "Match the Visit 1 angle shown." : shot.instruction}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {showBaseline && added && <BaselineFrontReference photo={baselineFrontPhoto} hasFrontPhoto />}
          <Button
            variant="secondary"
            className={PILL_OUTLINE}
            aria-label={`Add photo for ${shot.label}`}
            disabled={addDisabled}
            onClick={onAdd}
          >
            Add
          </Button>
        </div>
      </header>
      {shot.key === "trouble" && <ProblemSpotAnchorRow troubleAnchor={troubleAnchor} disabled={disabled} confirming={confirming} />}
    </li>
  );
}

function ScoreBandPicker({ techScores, disabled, onPickBand }) {
  const activeValue = LAWN_SCORE_BANDS.find((band) => (
    LAWN_ASSESSMENT_METRICS.every((metric) => lawnScores.lawnScoreValue(techScores?.[metric.key]) === band.value)
  ))?.value ?? null;
  return (
    <div className="flex flex-col gap-1.5" data-testid="lawn-score-bands">
      <div className="text-14 text-zinc-500">Quick start (sets all 4 — fine-tune below)</div>
      <div className="grid grid-cols-2 gap-2">
        {LAWN_SCORE_BANDS.map((band) => {
          const active = activeValue === band.value;
          return (
            <button
              key={band.key}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onPickBand(band.value)}
              className={`flex min-h-[44px] items-center justify-between gap-2 whitespace-nowrap rounded-[12px] border px-3 py-2 text-left text-14 font-medium text-zinc-900 disabled:opacity-50 ${
                active ? "border-[#111111] bg-[#F5F5F5]" : "border-[#E5E5E5] bg-white"
              }`}
            >
              <span>{band.label}</span>
              <span className="tabular-nums text-zinc-500">{band.value}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function LawnScoreRows({ metrics, scoreSource, techScores, result, confirmed, busy, stepHandlers, onFillScore }) {
  return (
    <ul aria-label="Lawn scores" className="m-0 list-none divide-y divide-[#E5E5E5] rounded-[16px] border border-[#E5E5E5] bg-white p-0">
      {metrics.map((metric) => {
        const value = lawnScores.lawnScoreValue(scoreSource?.[metric.key]);
        const aiValue = lawnScores.lawnScoreValue(result?.aiScores?.[metric.key]);
        return (
          <li key={metric.key} className="flex min-h-[56px] items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <div className="text-14 font-medium text-zinc-900">{metric.label}</div>
              {!confirmed && aiValue != null && aiValue !== value && (
                <div data-testid={`lawn-ai-score-${metric.key}`} className="text-14 text-zinc-500">AI {aiValue}</div>
              )}
            </div>
            {confirmed ? (
              <div className="text-16 font-medium text-zinc-900">
                {value == null ? "—" : `${value}/100`}
              </div>
            ) : (
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="secondary"
                  aria-label={`Lower ${metric.label} score by 5`}
                  disabled={busy}
                  className={`ui-icon-action !min-w-[44px] !px-2 !text-14 ${PILL_OUTLINE}`}
                  {...stepHandlers(metric.key, -5)}
                >
                  {"\u22125"}
                </Button>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={100}
                  value={techScores?.[metric.key] ?? ""}
                  disabled={busy}
                  aria-label={`${metric.label} score`}
                  placeholder="0-100"
                  onChange={(e) => onFillScore(metric.key, e.target.value)}
                  className={`!w-[72px] ${FIELD} text-center font-medium [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`}
                />
                <Button
                  variant="secondary"
                  aria-label={`Raise ${metric.label} score by 5`}
                  disabled={busy}
                  className={`ui-icon-action !min-w-[44px] !px-2 !text-14 ${PILL_OUTLINE}`}
                  {...stepHandlers(metric.key, 5)}
                >
                  +5
                </Button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function PreSprayPhotoBriefRecap({ result }) {
  const brief = derivePreSprayPhotoBrief(result, { requireVisitRun: true });
  if (!brief || brief.status !== "complete") return null;
  const signals = Array.isArray(brief.signals) ? brief.signals : [];
  const handChecks = Array.isArray(brief.handChecks) ? brief.handChecks : [];
  const modelText = brief.model ? (brief.fallbackUsed ? `${brief.model} fallback` : brief.model) : "";
  return (
    <div data-testid="lawn-prespray-brief-recap" className="rounded-[12px] border border-[#E5E5E5] bg-[#F5F5F5] p-3 text-14 text-zinc-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-zinc-900">Arrival photo AI brief</span>
        {modelText && <span className="text-14 text-zinc-500">{modelText}</span>}
      </div>
      {brief.needsCloseup && <div className="mt-1 text-14 text-zinc-700">Wide shots only — verify up close before curative spraying.</div>}
      {signals.map((sig) => (
        <div key={sig.code || sig.label} className="mt-1 text-14 text-zinc-900">
          <span className="font-medium">{sig.label}</span>{sig.evidence ? ` — ${sig.evidence}` : ""}
        </div>
      ))}
      {handChecks.length > 0 && (
        <div className="mt-2">
          <div className="text-14 font-medium text-zinc-700">Pre-spray check</div>
          {handChecks.map((check, idx) => <div key={idx} className="text-14 text-zinc-900">• {check}</div>)}
        </div>
      )}
      {brief.summary && <div className="mt-1 text-14 text-zinc-600">{brief.summary}</div>}
    </div>
  );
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
  // no minimum-photos hint; only the four scores (the Fungus control and Thatch condition tiles never show),
  // each one the technician may change until the assessment is confirmed
  // (an input prefilled with the AI read, "AI n" under a changed one), then
  // Confirm assessment and Retake as ever. onProgress reports { photos,
  // assessed } so the sheet can say what is missing, plus whether each of this
  // block's own buttons can be pressed right now (canAddPhoto, canAnalyze,
  // canConfirm) and whether an analysis or confirm is running. The ref's handle
  // ({ analyze, confirm, openPhotoPicker }) lets the sheet's bottom button run
  // the same step as the in-flow button, with the same disabled rules. The full
  // completion form passes neither and is unchanged.
  compact = false,
  onProgress,
  // The lawn sheet's treatment guide (GATE_LAWN_TREATMENT_GUIDE): one soft prompt for a close-up of
  // the blades and crown when the photos include a problem area. Off everywhere else.
  closeUpPrompt,
  // Inline Problem-spot link to a known trouble area (replaces top Anchor banner, owner 2026-12-15).
  troubleAnchor,
}, ref) {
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
  // The last confirmed visit's scores, from the same lookup (undefined until it answers; see LawnLastVisitScores).
  const [lastVisit, setLastVisit] = useState(undefined);
  // Visit-1 front lawn reference photo (owner 2026-12-03), from the same lookup.
  const [baselineFrontPhoto, setBaselineFrontPhoto] = useState(null);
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
  const [techScores, setTechScores] = useState(() => ({ ...EMPTY_TECH_SCORES }));
  // Keys the technician actually typed or stepped this session.
  const [typedKeys, setTypedKeys] = useState(() => new Set());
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
    setLastVisit(undefined);
    setBaselineFrontPhoto(null);
    setModeKnown(false);
    pendingShotRef.current = null;
    setReadingShots([]);
    setResult(null);
    setVisitReview(null);
    setTechScores({ ...EMPTY_TECH_SCORES });
    setTypedKeys(new Set());
    setConfirmedId(null);
    setError("");
    onConfirmed?.(null);
    onReady?.(false);
    if (!service?.id) {
      setModeKnown(true);
      onReady?.(true);
      return () => { cancelled = true; };
    }

    setLoading(true);
    request(`/admin/lawn-assessment/service/${service.id}`)
      .then((data) => {
        if (!cancelled && data?.shotListEnabled === true) setShotList(true);
        if (!cancelled) setLabelPickOn(data?.labelPickEnabled === true);
        if (!cancelled && data && Object.prototype.hasOwnProperty.call(data, "lastVisit")) setLastVisit(data.lastVisit ?? null);
        if (!cancelled) setBaselineFrontPhoto(data?.baselineFrontPhoto ?? null);
        if (cancelled || !data?.assessment) return;
        const assessment = data.assessment;
        const scores = parseAssessmentScores(assessment);
        setResult({
          success: true, visitAssessment: data.visitAssessment, preSprayPhotoBrief: data.preSprayPhotoBrief, assessment,
          adjustedScores: scores, displayScores: scores,
          aiScores: resolveAiScores(assessment, data.visitAssessment, data.aiScores),
          observations: assessment.observations || "",
        });
        // The row holds what was saved: the AI read, or the technician's
        // entry from an earlier save.
        setTechScores(scores);
        setTypedKeys(new Set());
        setVisitReview(createVisitReview(data.visitAssessment, assessment.observations));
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
        // truth) still grounds any existing confirmed scores.
        if (!cancelled) onReady?.("failed");
      })
      .finally(() => {
        if (!cancelled) { setLoading(false); setModeKnown(true); }
      });

    return () => {
      cancelled = true;
    };
  }, [service?.id]);

  async function addPhotos(event) {
    const files = Array.from(event.target.files || []);
    // A shot's own "Add" button tags the photos it brings in; only set while
    // the shot list is on, so this is null (every photo untagged) off.
    const pendingZone = pendingShotRef.current;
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
      const outcome = addLawnPhotos(photosRef.current, nextPhotos, { shot: pendingZone, shotList, cap: photoCap });
      const message = describeAddResult({ rejected: [...skipped, ...outcome.rejected], untagged: outcome.untagged });
      if (message) setError(message);
      if (outcome.photos.length === photosRef.current.length) return;
      setPhotos(outcome.photos);
      setResult(null);
      setConfirmedId(null);
      onConfirmed?.(null);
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

  // Owner ruling 2026-10-04: the tech may change any of the four scores until
  // the assessment is confirmed. An emptied field posts null, which the
  // server reads as "back to the AI's score".
  function fillScore(key, rawValue) {
    setTypedKeys((prev) => new Set(prev).add(key));
    setTechScores((prev) => {
      if (!prev) return prev;
      if (rawValue === "") return { ...prev, [key]: null };
      const n = Number(rawValue);
      if (!Number.isFinite(n)) return prev;
      return { ...prev, [key]: Math.max(0, Math.min(100, Math.round(n))) };
    });
  }

  function applyBand(bandValue) {
    const next = {};
    const keys = new Set(typedKeys);
    for (const metric of LAWN_ASSESSMENT_METRICS) {
      next[metric.key] = bandValue;
      keys.add(metric.key);
    }
    setTypedKeys(keys);
    setTechScores(next);
  }

  // Ensures a visit assessment + uploaded photo rows exist before confirming.
  // Saved into state immediately so any retry of /confirm never duplicates uploads.
  async function ensureTechAssessment() {
    if (result?.assessment?.id) return result;
    const capturedPhotos = photos;
    const response = await request("/admin/lawn-assessment/assess", {
      method: "POST",
      body: JSON.stringify({
        customerId: service.customerId,
        serviceId: service.id,
        scoringMode: "tech",
        photos: capturedPhotos.map((photo) => ({
          data: photo.data.split(",")[1],
          mimeType: photo.mimeType || "image/jpeg",
          ...(photo.zone ? { zone: photo.zone } : {}),
          ...(labelPick && photo.zone && photo.labelKey && photo.labelKey !== photo.zone ? { labelKey: photo.labelKey } : {}),
          ...(photo.captureExif ? { captureExif: photo.captureExif } : {}),
        })),
        turfHeightIn: gaugeHeightIn,
        technicianNotes,
      }),
    });
    if (response?.success === false || !response?.assessment?.id) {
      const err = new Error(response?.message || "Assessment failed. Retake photos and try again.");
      err.status = 422;
      throw err;
    }
    void uploadOriginalPhotosInBackground(response.photoIds, capturedPhotos);
    if (Object.prototype.hasOwnProperty.call(response, "lastVisit")) setLastVisit(response.lastVisit ?? null);
    const nextResult = { ...response, aiScores: resolveAiScores(response.assessment, response.visitAssessment) };
    const nextReview = createVisitReview(
      response.visitAssessment,
      response.assessment?.observations !== undefined ? response.assessment.observations : response.observations,
    );
    setResult(nextResult);
    setVisitReview(nextReview);
    return { ...nextResult, nextReview };
  }

  async function confirm() {
    if (!can.confirm) return;
    if (!result?.assessment?.id && !service?.customerId) return;
    setConfirming(true);
    onReady?.(false);
    setError("");
    try {
      const isNewAssessment = !result?.assessment?.id;
      const activeResult = await ensureTechAssessment();
      const reviewForConfirm = pickConfirmReview(isNewAssessment, visitReview, activeResult.nextReview);
      const adjustedScores = isNewAssessment
        ? Object.fromEntries(LAWN_ASSESSMENT_METRICS.map(({ key }) => [key, lawnScores.lawnScoreValue(techScores?.[key]) ?? null]))
        : Object.fromEntries([...typedKeys].map((key) => [key, techScores?.[key] ?? null]));
      const { confirmed: confirmationComplete, assessment: savedAssessment, visitAssessment } = await request("/admin/lawn-assessment/confirm", {
        method: "POST",
        body: JSON.stringify({
          assessmentId: activeResult.assessment.id,
          adjustedScores,
          ...visitReviewPayload(reviewForConfirm),
        }),
      });
      setResult((prev) => mergeConfirmedResult(prev || activeResult, savedAssessment, visitAssessment));
      if (savedAssessment) {
        setTechScores(parseAssessmentScores(savedAssessment));
        setTypedKeys(new Set());
      }
      if (visitAssessment) {
        setVisitReview(createVisitReview(visitAssessment, savedAssessment?.observations));
      }
      const nextId = savedAssessment?.id || activeResult.assessment.id;
      const assessmentId = confirmationComplete === false ? null : nextId;
      setConfirmedId(assessmentId);
      onConfirmed?.(assessmentId);
      onReady?.(true);
      setError(assessmentId ? "" : confirmIncompleteMessage(compact));
    } catch (err) {
      setError(err.message || "Confirm failed");
      onReady?.(confirmErrorReadyState(err));
    } finally {
      setConfirming(false);
    }
  }

  // The -5 and +5 buttons beside a score: one step per tap, clamped 0 to 100.
  // From a blank score the step starts at 50 (or the AI score if a legacy row exists).
  function stepScore(key, delta) {
    setTypedKeys((prev) => new Set(prev).add(key));
    setTechScores((prev) => {
      const obj = prev || EMPTY_TECH_SCORES;
      const current = Number(obj[key]);
      const base = obj[key] != null && obj[key] !== "" && Number.isFinite(current)
        ? current
        : lawnScores.lawnScoreValue(result?.aiScores?.[key]) ?? 50;
      return { ...obj, [key]: Math.max(0, Math.min(100, Math.round(base) + delta)) };
    });
  }
  function stepHandlers(key, delta) {
    return { onClick: () => stepScore(key, delta) };
  }

  const scoreSource = techScores || result?.adjustedScores || result?.displayScores || null;
  const scoresReady = allScoresEntered(techScores);
  const hasResult = !!result?.assessment?.id;
  const confirmed = !!confirmedId;
  const can = abilities({ disabled, hasResult, confirmed, confirming, modeKnown, photoCount: photos.length, photoCap, readsInFlight, scoresReady });
  function openPhotoPicker() {
    pendingShotRef.current = null;
    fileRef.current?.click();
  }
  useImperativeHandle(ref, () => ({
    confirm: () => { if (can.confirm) confirm(); },
    openPhotoPicker: () => { if (can.addPhoto) openPhotoPicker(); },
  }));
  useEffect(() => {
    onProgress?.({ photos: photos.length, assessed: hasResult, scoresReady, canAddPhoto: can.addPhoto, canAnalyze: false, canConfirm: can.confirm, analyzing: false, confirming });
  }, [photos.length, hasResult, scoresReady, can.addPhoto, can.confirm, confirming]);
  // The lawn sheet (compact, with the shot list) shows lawn length as one more
  // row under the photo slots; everywhere else it stays beside the photo button.
  const gaugeInSlots = compact && shotList && !hasResult;
  const gaugeInput = (
    <Input
      type="number"
      inputMode="decimal"
      step="0.25"
      min="0.5"
      max="8"
      value={gaugeHeightIn ?? ""}
      disabled={disabled || confirming}
      placeholder="e.g. 4"
      aria-label="Lawn length in inches"
      onChange={(e) => onGaugeHeight?.(e.target.value === "" ? null : Number(e.target.value))}
      className={`!w-20 ${FIELD}`}
    />
  );

  return (
    <UiSurface density="comfortable" className="flex flex-col gap-3 text-zinc-900">
      <LawnLastVisitScores lastVisit={lastVisit} />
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
        onChange={addPhotos}
        className="hidden"
      />
      <div className="flex flex-wrap items-center gap-2">
        {!hasResult && (
          <>
            <Button
              variant="secondary"
              className={PILL_OUTLINE}
              onClick={openPhotoPicker}
              disabled={disabled || photos.length >= photoCap || confirming || !modeKnown}
            >
              Add turf photos
            </Button>
            <span className="text-14 text-zinc-500">{compact ? `${photos.length} added` : `${photos.length}/${photoCap}`}</span>
            {!modeKnown && <span role="status" data-testid="lawn-photo-mode-pending" className="text-14 text-zinc-500">Checking photo options…</span>}
          </>
        )}
        {showGaugeReading && !gaugeInSlots && (
          <>
            <span className="text-14 font-medium text-zinc-500">Lawn length</span>
            {gaugeInput}
            <span className="text-14 text-zinc-500">inches</span>
          </>
        )}
      </div>
      {!hasResult && (
        <>
          {/* GATE_LAWN_SHOT_LIST: three optional quick shots (Front, Back or side, Problem spot). */}
          {shotList && (
            <ul data-testid="lawn-shot-list" aria-label="Lawn photo shots" className="m-0 flex list-none flex-col gap-2 p-0">
              {QUICK_SLOTS.map((shot) => (
                <QuickPhotoSlotItem
                  key={shot.key}
                  shot={shot}
                  added={photos.some((photo) => (shot.keys || [shot.key]).includes(photo.zone))}
                  baselineFrontPhoto={baselineFrontPhoto}
                  troubleAnchor={troubleAnchor}
                  addDisabled={disabled || confirming || photos.length >= photoCap || shotIsFull(photos, shot.key) || readingShots.includes(shot.key)}
                  disabled={disabled}
                  confirming={confirming}
                  onAdd={() => { pendingShotRef.current = shot.key; fileRef.current?.click(); }}
                />
              ))}
              {showGaugeReading && gaugeInSlots && (
                <li data-testid="lawn-length-row" className="flex items-center gap-2 rounded-[12px] border border-[#E5E5E5] bg-white px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-14 font-medium text-zinc-900">Lawn length</div>
                    <div className="text-14 leading-snug text-zinc-500">In inches, if you measured it.</div>
                  </div>
                  {gaugeInput}
                </li>
              )}
            </ul>
          )}
          <ProblemSpotAnchorRow show={!shotList} troubleAnchor={troubleAnchor} disabled={disabled} confirming={confirming} />
          {photos.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {photos.map((photo, index) => (
                <div key={`${photo.name}-${index}`} className="relative w-28">
                  <img
                    src={photo.preview}
                    alt=""
                    className="block h-20 w-28 rounded-[12px] border border-[#E5E5E5] object-cover"
                  />
                  <button
                    type="button"
                    disabled={disabled || confirming}
                    onClick={() => setPhotos((prev) => prev.filter((_, i) => i !== index))}
                    aria-label="Remove assessment photo"
                    className="absolute -right-2 -top-2 flex h-8 w-8 items-center justify-center rounded-full border-0 bg-zinc-900 p-0 text-14 leading-none text-white disabled:opacity-50"
                  >
                    x
                  </button>
                  {/* Optional slot label — all optional, no count requirement.
                      Only one photo may hold "front" at a time (setPhotoZone). */}
                  <Select
                    value={photo.zone || ""}
                    disabled={disabled || confirming}
                    onChange={(e) => setPhotoZone(index, e.target.value || null)}
                    aria-label={`Slot for photo ${index + 1}`}
                    className={`mt-1 !pl-2 !pr-6 !text-14 ${FIELD}`}
                  >
                    <option value="">No slot</option>
                    {(shotList ? LAWN_SHOTS.map((shot) => ({ value: shot.key, label: shot.label })) : LAWN_PHOTO_ZONES).map((zone) => (
                      <option key={zone.value} value={zone.value}>{zone.label}</option>
                    ))}
                  </Select>
                  {/* GATE_LAWN_PHOTO_LABEL_PICK: what the customer reads under this photo.
                      Defaults to the slot's own wording; the slot itself is unchanged. */}
                  {labelPick && shotList && photo.zone && (
                    <div className="mt-1 text-14 leading-snug text-zinc-500">Customer sees</div>
                  )}
                  {labelPick && shotList && photo.zone && (
                    <Select
                      value={pickedKey(photo)}
                      disabled={disabled || analyzing || hasResult || confirmed || confirming}
                      onChange={(e) => setPhotos((prev) => setLabelPick(prev, index, e.target.value))}
                      aria-label={`Shown to the customer as, photo ${index + 1}`}
                      className={`!pl-2 !pr-6 !text-14 ${FIELD}`}
                    >
                      {pickOptions().map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </Select>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {!loading && (
        <>
          <PreSprayPhotoBriefRecap result={result} />
          {!confirmed && <ScoreBandPicker techScores={techScores} disabled={disabled || confirming} onPickBand={applyBand} />}
          <LawnScoreRows
            metrics={LAWN_ASSESSMENT_METRICS}
            scoreSource={scoreSource}
            techScores={techScores}
            result={result}
            confirmed={confirmed}
            busy={disabled || confirming}
            stepHandlers={stepHandlers}
            onFillScore={fillScore}
          />
          <div className="flex gap-2">
            {confirmed ? (
              <div className="flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[12px] border border-[#E5E5E5] bg-[#F5F5F5] px-3 text-14 font-medium text-zinc-900">
                <span aria-hidden="true">{"\u2713"}</span>
                Assessment confirmed
              </div>
            ) : null}
            {confirmed && showReportPreview && service?.id ? (
              <a
                className={`${PILL_OUTLINE} inline-flex items-center justify-center`}
                href={`/admin/report-preview/${encodeURIComponent(service.id)}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Preview report
              </a>
            ) : null}
            {confirmed ? null : (
              <Button
                className={`flex-1 ${PILL}`}
                onClick={confirm}
                disabled={!can.confirm}
              >
                {confirming ? "Confirming..." : "Confirm assessment"}
              </Button>
            )}
            {(hasResult || confirmed || photos.length > 0) && (
              <Button
                variant="secondary"
                className={PILL_OUTLINE}
                onClick={() => {
                  setPhotos([]);
                  setResult(null);
                  setVisitReview(null);
                  setTechScores({ ...EMPTY_TECH_SCORES });
                  setTypedKeys(new Set());
                  setConfirmedId(null);
                  setError("");
                  onConfirmed?.(null);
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
