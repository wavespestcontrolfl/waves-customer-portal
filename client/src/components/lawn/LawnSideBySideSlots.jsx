// client/src/components/lawn/LawnSideBySideSlots.jsx
//
// Side-by-side previous visit vs. today lawn photo capture slots (owner 2026-12-18):
// Front, Close-up and Problem spot, each required or optional as the slot says.
import React, { useEffect, useState } from "react";
import useModalFocus from "../../hooks/useModalFocus";
import { Button, CloseButton } from "../ui";
import { shotIsFull } from "../../lib/lawn-photo-shots";

import "./lawn-assessment-controls.css";

// Same spot, same view: the photo slider compares Front across visits (owner 2026-12-22).
const SAME_SPOT_HINT = "Stand where you stood last time. Keep some driveway in view.";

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
          <CloseButton onClick={onClose} />
        </div>
        <img src={photo.url} alt={photo.title} className="max-h-[70vh] w-full rounded-[12px] object-contain" />
      </div>
    </div>
  );
}

// × in a photo's corner.
export function RemovePhoto({ label, disabled, onClick }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} aria-label={label} className="absolute right-0 top-0 flex h-12 w-12 items-start justify-end border-0 bg-transparent p-1 disabled:opacity-50">
      <span aria-hidden="true" className="flex h-7 w-7 items-center justify-center rounded-full bg-zinc-900 text-14 leading-none text-white">×</span>
    </button>
  );
}

const PICTURE = "block w-full object-cover";
const CAPTION = "block truncate px-3 py-1 text-14 font-medium text-zinc-900";

// Last visit's photo, which a tap opens large.
function PriorPhoto({ shot, prior, onZoom }) {
  const opened = prior.isBaseline
    ? { url: prior.url, ariaLabel: "Visit 1 front lawn reference", title: `Match Visit 1 angle${prior.date ? ` (${prior.date})` : ""}` }
    : { url: prior.url, title: `${shot.label} — ${prior.caption}` };
  return (
    <button
      type="button"
      data-testid={prior.isBaseline ? "lawn-baseline-front-thumb" : `lawn-prior-${shot.key}-thumb`}
      aria-label={prior.isBaseline ? "Preview Visit 1 front lawn angle" : `Zoom ${shot.label} from previous visit`}
      onClick={() => onZoom(opened)}
      className="block w-full border-0 bg-transparent p-0 text-left"
    >
      <img src={prior.url} alt={`${shot.label} ${prior.caption}`} className={`${PICTURE} h-48`} />
      <span className={CAPTION}>{prior.caption}</span>
    </button>
  );
}

// Today's photo in its slot. Beside last visit's it says so.
function TodayPhoto({ shot, today, beside, disabled, onRemove }) {
  return (
    <div className="relative">
      <img src={today.photo.preview} alt={`Today ${shot.label}`} className={`${PICTURE} ${beside ? "h-48" : "h-56"}`} />
      {beside && <span className={CAPTION}>Today</span>}
      <RemovePhoto label={`Remove ${shot.label} photo`} disabled={disabled} onClick={() => onRemove(today.index)} />
    </div>
  );
}

// A slot with room for a photo: its name and Add.
function SlotAdd({ shot, needed, beside, disabled, onAdd }) {
  return (
    <div className="flex items-center gap-3 p-3">
      <div className="min-w-0 flex-1 text-16 font-medium text-zinc-900">
        {shot.label}
        {needed && <span className="block text-14 font-normal text-ink-secondary">Required</span>}
      </div>
      <Button variant="primary" className="lawn-assessment-action min-w-24" aria-label={beside ? `Add today ${shot.label} photo` : `Add photo for ${shot.label}`} disabled={disabled} onClick={onAdd}>Add</Button>
    </div>
  );
}

// `menus`: the choices under the photo that is in, which name it too.
function ShotSlide({ shot, prior, today, full, disabled, addDisabled, onAdd, onRemove, onZoom, menus }) {
  return (
    <li data-testid={`lawn-shot-${shot.key}`} className="lawn-shot-slide">
      {(prior || today) && (
        <div className={`grid ${prior && today ? "grid-cols-2 gap-1" : ""}`} data-testid={`lawn-side-by-side-${shot.key}`}>
          {prior && <PriorPhoto shot={shot} prior={prior} onZoom={onZoom} />}
          {today && <TodayPhoto shot={shot} today={today} beside={Boolean(prior)} disabled={disabled} onRemove={onRemove} />}
        </div>
      )}
      <span className="sr-only">{shot.key === "front" && prior ? SAME_SPOT_HINT : shot.instruction}</span>
      {!full && <SlotAdd shot={shot} needed={shot.required && !today} beside={Boolean(prior && !today)} disabled={addDisabled} onAdd={onAdd} />}
      {menus}
    </li>
  );
}

/** The photos of a visit in one row that slides, each shown once: a slide for every slot, then one for each photo that is in no slot.
 *  `menusFor(index)`: the choices under a photo. */
export default function LawnSideBySideSlots({
  slots, photos, photoCap, lastVisitPhotos, baselineFrontPhoto, readingShots, disabled, confirming, onAddSlot, onRemovePhoto, menusFor, troubleRow,
}) {
  const [zoomed, setZoomed] = useState(null);
  const firstPriorUrl = lastVisitPhotos?.[0]?.url || baselineFrontPhoto?.url || "";
  useEffect(() => { setZoomed(null); }, [firstPriorUrl]);
  const held = disabled || confirming;
  const inSlot = new Map(slots.map((shot) => [shot.key, photos.findIndex((photo) => (shot.keys || [shot.key]).includes(photo?.zone))]));
  const others = photos.map((photo, index) => ({ photo, index })).filter(({ index }) => ![...inSlot.values()].includes(index));

  return (
    <>
      {(slots.length > 0 || others.length > 0) && (
        <ul data-testid="lawn-shot-list" aria-label="Lawn photo shots" className="lawn-shot-slides u-scroll-strip">
          {slots.map((shot) => {
            const index = inSlot.get(shot.key);
            const full = shotIsFull(photos, shot.key);
            return (
              <ShotSlide
                key={shot.key} shot={shot} prior={priorPhotoForSlot(shot, lastVisitPhotos, baselineFrontPhoto)}
                today={index >= 0 ? { index, photo: photos[index] } : null} full={full} disabled={held}
                addDisabled={held || photos.length >= photoCap || readingShots.includes(shot.key)}
                onAdd={() => onAddSlot(shot.key)} onRemove={onRemovePhoto} onZoom={setZoomed} menus={index >= 0 && menusFor(index)}
              />
            );
          })}
          {others.map(({ photo, index }) => (
            <li key={`${photo.name}-${index}`} className="lawn-shot-slide">
              <div className="relative">
                <img src={photo.preview} alt="" className={`${PICTURE} h-56`} />
                <RemovePhoto label="Remove assessment photo" disabled={held} onClick={() => onRemovePhoto(index)} />
              </div>
              {menusFor(index)}
            </li>
          ))}
        </ul>
      )}
      {slots.some((shot) => shot.key === "trouble") && troubleRow}
      <SideBySideZoomModal photo={zoomed} onClose={() => setZoomed(null)} />
    </>
  );
}
