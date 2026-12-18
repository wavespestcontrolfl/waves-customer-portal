// client/src/components/lawn/LawnLastVisitScores.jsx
//
// The last confirmed lawn visit's four scores, overall score, and previous
// visit photos, read-only at the top of the lawn assessment step (owner
// 2026-10-23 scores; owner 2026-12-18 previous photos alongside scores).
// Nothing here is tapped or saved. Data comes from GET
// /admin/lawn-assessment/service/:id (`lastVisit` and `lastVisitPhotos`).
import React, { useEffect, useState } from "react";
import useModalFocus from "../../hooks/useModalFocus";
import { Button } from "../ui";

const METRICS = [
  { key: "turf_density", label: "Density" },
  { key: "weed_suppression", label: "Weed control" },
  { key: "color_health", label: "Color" },
  { key: "stress_damage", label: "Condition" },
];

function formatDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) return "";
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

const display = (value) => (value == null || !Number.isFinite(Number(value)) ? "—" : `${Math.round(Number(value))}/100`);

function PreviousPhotoLightbox({ photo, onClose }) {
  const dialogRef = useModalFocus(Boolean(photo), onClose);
  if (!photo) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Previous visit ${photo.label || "lawn photo"}`}
      ref={dialogRef}
      tabIndex={-1}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-md flex-col gap-3 rounded-[16px] bg-white p-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="text-14 font-medium text-zinc-900">
            Last visit{photo.label ? ` · ${photo.label}` : ""}{photo.date ? ` (${formatDay(photo.date)})` : ""}
          </div>
          <Button type="button" variant="secondary" className="!rounded-full !border !border-[#111111] !uppercase !tracking-[0.3px]" onClick={onClose}>
            Close
          </Button>
        </div>
        <img
          src={photo.url}
          alt={`Previous visit ${photo.label || "lawn photo"}`}
          className="max-h-[70vh] w-full rounded-[12px] object-contain"
        />
      </div>
    </div>
  );
}

function LastVisitPhotosStrip({ photos = [] }) {
  const [zoomed, setZoomed] = useState(null);
  const firstUrl = photos[0]?.url || "";
  useEffect(() => { setZoomed(null); }, [firstUrl]);
  const valid = (Array.isArray(photos) ? photos : []).filter((p) => p?.url);
  if (!valid.length) return null;
  return (
    <div data-testid="lawn-last-visit-photos" className="mt-2 border-t border-[#E5E5E5] pt-2">
      <div className="mb-1.5 text-14 font-medium text-zinc-700">Previous visit photos (tap to zoom)</div>
      <div className="grid grid-cols-3 gap-2">
        {valid.map((photo, idx) => (
          <button
            key={photo.id || `${photo.url}-${idx}`}
            type="button"
            onClick={() => setZoomed(photo)}
            aria-label={`Zoom previous visit ${photo.label || "lawn photo"}`}
            className="flex flex-col overflow-hidden rounded-[10px] border border-[#E5E5E5] bg-[#F5F5F5] p-0 text-left"
          >
            <img src={photo.url} alt={`Previous visit ${photo.label || "lawn photo"}`} className="block h-20 w-full object-cover" />
            <span className="truncate px-1.5 py-1 text-14 font-medium text-zinc-800">{photo.label || "Lawn photo"}</span>
          </button>
        ))}
      </div>
      <PreviousPhotoLightbox photo={zoomed} onClose={() => setZoomed(null)} />
    </div>
  );
}

export default function LawnLastVisitScores({ lastVisit, photos = [] }) {
  const hasPhotos = Array.isArray(photos) && photos.some((p) => p?.url);
  if (lastVisit === undefined && !hasPhotos) return null;
  const displayDate = lastVisit?.date || (hasPhotos ? photos[0]?.date : "");
  return (
    <section aria-label="Last visit scores" data-testid="lawn-last-visit-scores" className="rounded-[16px] border border-[#E5E5E5] bg-white px-3 py-2">
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-14 font-medium text-zinc-900">Last visit</div>
        {displayDate && <div className="text-14 text-zinc-500">{formatDay(displayDate)}</div>}
      </div>
      {lastVisit === null && (
        // True both at a lawn's first visit and at its first visit on a new score
        // scale (GATE_LAWN_SCORE_SCALE_V2), where the earlier scores do not compare.
        <div className="text-14 text-zinc-500">No earlier visit to compare. Today sets the baseline.</div>
      )}
      {lastVisit && (
        <>
          <div className="mt-1 flex items-baseline justify-between gap-3">
            <div className="text-14 text-zinc-900">Overall</div>
            <div data-testid="lawn-last-visit-overall" className="text-16 font-medium text-zinc-900">{display(lastVisit.overall)}</div>
          </div>
          <ul className="m-0 mt-1 grid list-none grid-cols-2 gap-x-3 gap-y-1 p-0">
            {METRICS.map((metric) => (
              <li key={metric.key} data-testid={`lawn-last-visit-${metric.key}`} className="flex items-baseline justify-between gap-2 text-14">
                <span className="text-zinc-500">{metric.label}</span>
                <span className="font-medium text-zinc-900">{display(lastVisit.scores?.[metric.key])}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <LastVisitPhotosStrip photos={photos} />
    </section>
  );
}
