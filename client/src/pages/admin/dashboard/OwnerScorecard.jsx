// admin-ui-standard: v1
import { Suspense, useRef, useState } from "react";
import { Card, CardBody, CardHeader, CardTitle, UiSurface, cn } from "../../../components/ui";
import { lazyPanel } from "../../../components/LazyPanel";
import { buildOwnerScorecard, scorecardFormat, trendSentence } from "./owner-scorecard";

// Recharts stays out of the first paint: the tiles show at once, the trend line follows.
const TrendLine = lazyPanel(() =>
  import("../../../components/dashboard/charts").then((module) => ({ default: module.TrendLine })),
);

function ScoreTile({ tile, selected, onSelect }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect(tile.id)}
      className={cn(
        "u-focus-ring flex min-h-[96px] w-full cursor-pointer appearance-none flex-col rounded-[14px] border border-solid p-3 text-left transition-colors",
        selected
          ? "border-[var(--waves-ocean)] bg-[var(--waves-ice)]"
          : "border-[var(--border-default)] bg-[var(--surface-primary)] hover:bg-[var(--surface-hover)]",
      )}
    >
      <span className="text-14 font-medium text-[var(--text-secondary)]">{tile.label}</span>
      <span className="u-nums mt-1.5 text-22 font-semibold leading-none tracking-tight text-[var(--waves-navy)]">{tile.value}</span>
      <span className="mt-1.5 text-14 text-[var(--text-secondary)]">{tile.sub}</span>
    </button>
  );
}

function TrendPanel({ tile, panelRef }) {
  const format = scorecardFormat(tile.format);
  const trend = trendSentence(tile);
  return (
    <div ref={panelRef} aria-live="polite" className="mt-3 rounded-[14px] border border-solid border-[var(--waves-ice-border)] p-3 md:p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="m-0 text-16 font-semibold text-[var(--waves-navy)]">{tile.label}</h4>
        {trend && <span className="text-14 font-medium text-[var(--waves-ocean)]">{trend}</span>}
      </div>
      <p className="m-0 mt-1 text-14 text-[var(--text-secondary)]">{tile.meaning}</p>
      {tile.detail && <p className="m-0 mt-1 text-14 text-[var(--text-primary)]">{tile.detail}</p>}
      {tile.series ? (
        <div className="mt-3">
          <Suspense fallback={<div className="py-8 text-center text-14 text-[var(--text-secondary)]">Loading trend</div>}>
            <TrendLine data={tile.series} dataKey="value" label={tile.label} format={format} height={200} />
          </Suspense>
        </div>
      ) : (
        <p className="m-0 mt-3 text-14 text-[var(--text-tertiary)]">No month-by-month history is stored for this number yet.</p>
      )}
    </div>
  );
}

// The eight numbers a buyer of a pest control company reads first. Tap a tile and the panel under the grid explains
// it and draws its trend. Reads only feeds the dashboard already loads.
export default function OwnerScorecard({ feeds, errors, kpiTargets }) {
  const tiles = buildOwnerScorecard(feeds, errors, kpiTargets);
  const [selectedId, setSelectedId] = useState(tiles[0].id);
  const selected = tiles.find((tile) => tile.id === selectedId) || tiles[0];
  const panelRef = useRef(null);
  // On a phone the panel sits below eight tiles, so a tap brings it into view.
  const select = (id) => {
    setSelectedId(id);
    panelRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  };
  return (
    <UiSurface as={Card} density="comfortable" className="mb-4">
      <CardHeader>
        <CardTitle>Scorecard</CardTitle>
      </CardHeader>
      <CardBody>
        <div role="group" aria-label="Scorecard numbers" className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
          {tiles.map((tile) => (
            <ScoreTile key={tile.id} tile={tile} selected={tile.id === selected.id} onSelect={select} />
          ))}
        </div>
        <TrendPanel tile={selected} panelRef={panelRef} />
      </CardBody>
    </UiSurface>
  );
}
