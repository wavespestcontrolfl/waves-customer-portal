// client/src/components/lawn/LawnSideBySideSlots.jsx
//
// Side-by-side previous visit vs. today lawn photo capture slots (owner 2026-12-18):
// Front, Close-up and Problem spot, each required or optional as the slot says.
import React, { useEffect, useState } from "react";
import useModalFocus from "../../hooks/useModalFocus";
import { Button } from "../ui";
import { shotIsFull } from "../../lib/lawn-photo-shots";
import { slotSatisfied } from "./lawnPhotoRequirement";

import "./lawn-assessment-controls.css";

// Same spot, same view: the photo slider compares Front across visits (owner 2026-12-22).
const SAME_SPOT_HINT = "Stand where you stood last time. Keep some driveway in view.";
const PILL_OUTLINE = "lawn-assessment-action lawn-assessment-outline";

function formatShortDate(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) return "";
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function priorPhotoForSlot(shot, lastVisitPhotos, baselineFrontPhoto) {
  const keys = shot.keys || [shot.key];
  const fromLast = (Array.isArray(lastVisitPhotos) ? lastVisitPhotos : []).find((p) => p?.url && keys.includes(p.zone));
  if (fromLast) {
    return {
      url: fromLast.url,
      date: fromLast.date || null,
      caption: fromLast.date ? `Last (${formatShortDate(fromLast.date)})` : "Last visit",
      isBaseline: false,
    };
  }
  if (shot.key === "front" && baselineFrontPhoto?.url) {
    return {
      url: baselineFrontPhoto.url,
      date: baselineFrontPhoto.date || null,
      caption: baselineFrontPhoto.date ? `Visit 1 (${formatShortDate(baselineFrontPhoto.date)})` : "Visit 1",
      isBaseline: true,
    };
  }
  return null;
}

function SideBySideZoomModal({ photo, onClose }) {
  const dialogRef = useModalFocus(Boolean(photo), onClose);
  if (!photo) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={photo.ariaLabel || photo.title}
      ref={dialogRef}
      tabIndex={-1}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div onClick={(e) => e.stopPropagation()} className="flex max-h-[90vh] w-full max-w-md flex-col gap-3 rounded-[16px] bg-white p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-14 font-medium text-zinc-900">{photo.title}</div>
          <Button type="button" variant="secondary" className={PILL_OUTLINE} onClick={onClose}>Close</Button>
        </div>
        <img src={photo.url} alt={photo.title} className="max-h-[70vh] w-full rounded-[12px] object-contain" />
      </div>
    </div>
  );
}

function SideBySidePair({ shot, prior, today, addDisabled, disabled, confirming, onAdd, onRemoveToday, onZoom }) {
  if (!prior && !today) return null;
  return (
    <div className="grid grid-cols-2 gap-2" data-testid={`lawn-side-by-side-${shot.key}`}>
      <div className="flex flex-col overflow-hidden rounded-[10px] border border-[#E5E5E5] bg-[#F5F5F5]">
        {prior ? (
          <button
            type="button"
            data-testid={prior.isBaseline ? "lawn-baseline-front-thumb" : `lawn-prior-${shot.key}-thumb`}
            aria-label={prior.isBaseline ? "Preview Visit 1 front lawn angle" : `Zoom ${shot.label} from previous visit`}
            onClick={() => onZoom(prior.isBaseline
              ? { url: prior.url, ariaLabel: "Visit 1 front lawn reference", title: `Match Visit 1 angle${prior.date ? ` (${prior.date})` : ""}` }
              : { url: prior.url, title: `${shot.label} — ${prior.caption}` })}
            className="block w-full border-0 bg-transparent p-0 text-left"
          >
            <img src={prior.url} alt={`${shot.label} ${prior.caption}`} className="block h-28 w-full object-cover" />
            <span className="block truncate px-2 py-1 text-14 font-medium text-zinc-700">{prior.caption}</span>
          </button>
        ) : (
          <div className="flex h-28 items-center justify-center px-2 text-center text-14 text-zinc-500">No prior {shot.label.toLowerCase()} photo</div>
        )}
      </div>
      <div className="relative flex flex-col overflow-hidden rounded-[10px] border border-[#E5E5E5] bg-white">
        {today ? (
          <>
            <img src={today.photo.preview} alt={`Today ${shot.label}`} className="block h-28 w-full object-cover" />
            <span className="block truncate px-2 py-1 text-14 font-medium text-zinc-900">Today</span>
            <button
              type="button"
              disabled={disabled || confirming}
              onClick={() => onRemoveToday(today.index)}
              aria-label={`Remove ${shot.label} photo`}
              className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-full border-0 bg-zinc-900 p-0 text-14 leading-none text-white disabled:opacity-50"
            >
              x
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={addDisabled}
            onClick={onAdd}
            aria-label={`Add today ${shot.label} photo`}
            className="flex h-full min-h-[112px] w-full flex-col items-center justify-center gap-1 border-0 bg-zinc-50 p-2 text-14 font-medium text-zinc-900 disabled:opacity-50"
          >
            <span>+ Today</span>
          </button>
        )}
      </div>
    </div>
  );
}

export default function LawnSideBySideSlots({
  slots, photos, photoCap, lastVisitPhotos, baselineFrontPhoto, troubleAnchor,
  readingShots, disabled, confirming, onAddSlot, onRemovePhoto, troubleRow, gaugeRow,
}) {
  const [zoomed, setZoomed] = useState(null);
  const firstPriorUrl = lastVisitPhotos?.[0]?.url || baselineFrontPhoto?.url || "";
  useEffect(() => { setZoomed(null); }, [firstPriorUrl]);

  return (
    <>
      <ul data-testid="lawn-shot-list" aria-label="Lawn photo shots" className="m-0 flex list-none flex-col gap-2 p-0">
        {slots.map((shot) => {
          const added = slotSatisfied(photos, shot);
          const keys = shot.keys || [shot.key];
          const todayIdx = photos.findIndex((p) => keys.includes(p?.zone));
          const today = todayIdx >= 0 ? { index: todayIdx, photo: photos[todayIdx] } : null;
          const prior = priorPhotoForSlot(shot, lastVisitPhotos, baselineFrontPhoto);
          const addDisabled = disabled || confirming || photos.length >= photoCap || shotIsFull(photos, shot.key) || readingShots.includes(shot.key);
          const onAdd = () => onAddSlot(shot.key);
          return (
            <li
              key={shot.key}
              data-testid={`lawn-shot-${shot.key}`}
              className={`flex flex-col gap-2 rounded-[12px] border px-3 py-2 ${added ? "border-[#111111] bg-[#F5F5F5]" : "border-[#E5E5E5] bg-white"}`}
            >
              <header className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-14 font-medium text-zinc-900">
                    {shot.label}
                    {added ? " (added)" : (shot.required ? " · Required" : " · Optional")}
                  </div>
                  <div className="sr-only">{shot.key === "front" && prior ? SAME_SPOT_HINT : shot.instruction}</div>
                </div>
                {/* Beside last visit's photo, "+ Today" is the add button. */}
                {(!prior || today) && <Button
                  variant="secondary"
                  className={PILL_OUTLINE}
                  aria-label={`Add photo for ${shot.label}`}
                  disabled={addDisabled}
                  onClick={onAdd}
                >
                  Add
                </Button>}
              </header>
              <SideBySidePair
                shot={shot}
                prior={prior}
                today={today}
                addDisabled={addDisabled}
                disabled={disabled}
                confirming={confirming}
                onAdd={onAdd}
                onRemoveToday={onRemovePhoto}
                onZoom={setZoomed}
              />
              {shot.key === "trouble" && troubleRow}
            </li>
          );
        })}
        {gaugeRow}
      </ul>
      <SideBySideZoomModal photo={zoomed} onClose={() => setZoomed(null)} />
    </>
  );
}
