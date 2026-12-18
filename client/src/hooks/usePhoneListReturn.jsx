import { useLayoutEffect, useRef, useState } from "react";
import { getStaffDeviceDataEpoch } from "../lib/adminAuth";
import { etDateString, formatETDateOnly } from "../lib/timezone";

// The route error boundary remounts the shell on every pathname. Keep only
// short-lived list positions here, never in history or device storage.
const places = new Map();
const lifetime = 15 * 60 * 1000;
let capture;
const timers = new Map();

export function forgetPhoneLists() {
  for (const timer of timers.values()) clearTimeout(timer);
  capture = null;
  timers.clear();
  places.clear();
}

export function switchPhoneTab(active) {
  if (active) document.getElementById("admin-main")?.scrollTo({ top: 0, behavior: "instant" });
  else capture?.();
}

function currentScope(user) {
  return JSON.stringify([user.id, user.role, getStaffDeviceDataEpoch(), etDateString()]);
}

function visibleRows(main) {
  const rows = [];
  for (const row of main.querySelectorAll("[data-place-id]")) {
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom <= 64 || bottom === top) continue;
    // A calendar or the current visit can fill the entire first screen.
    if (top > window.innerHeight - 56 && (main.scrollTop || rows.length >= 3)) break;
    const { placeId, placeName, placeDetail } = row.dataset;
    rows.push({ id: placeId, name: placeName, detail: placeDetail, top });
    if (rows.length === 6) break;
  }
  return rows;
}

function saveList(scope, tab, options) {
  const main = document.getElementById("admin-main");
  if (!main) return;
  const rows = visibleRows(main);
  // Store list labels and filters only. No thread contents, drafts or visit payloads.
  places.set(tab, { key: Symbol(tab), scope, options, rows, scroll: main.scrollTop, until: Date.now() + lifetime });
  clearTimeout(timers.get(tab));
  timers.set(tab, setTimeout(() => places.delete(tab), lifetime));
}

export function usePhoneListReturn(outlet, tab, enabled = true) {
  // Pin only the entry key to this mount. Expired labels and search strings
  // must not live in React state after the map drops the entry.
  const [key] = useState(() => enabled && outlet?.returnTab === tab ? places.get(tab)?.key : null);
  const place = places.get(tab);
  if (!key || place?.key !== key || !enabled || !outlet?.phoneLists) return null;
  if (Date.now() >= place.until || place.scope !== currentScope(outlet.user)) return null;
  return place;
}

function restorePosition(place) {
  const main = document.getElementById("admin-main");
  if (!main || !place.scroll) return;
  const rows = Array.from(main.querySelectorAll("[data-place-id]"));
  // If a stop moved away or a read thread dropped out, try the next
  // visible neighbor. Never substitute the row now at the old index.
  // Prefer the first fully visible label over the tail of a clipped card.
  const anchors = place.rows.filter((row) => row.top >= 64).concat(place.rows.filter((row) => row.top < 64));
  for (const anchor of anchors) {
    const row = rows.find((item) => item.dataset.placeId === anchor.id);
    if (!row) continue;
    const top = main.scrollTop + row.getBoundingClientRect().top - anchor.top;
    main.scrollTo({ top, behavior: "instant" });
    return;
  }
  if (!place.rows.length) main.scrollTo({ top: place.scroll, behavior: "instant" });
}

export function usePhoneListPosition(outlet, tab, place, ready, options) {
  const restored = useRef(false);
  const scope = outlet?.phoneLists && ready ? currentScope(outlet.user) : null;
  const save = () => {
    if (scope && scope === currentScope(outlet.user)) saveList(scope, tab, options);
  };
  useLayoutEffect(() => {
    if (!outlet?.phoneLists || !ready) return undefined;
    if (place && !restored.current && places.get(tab) === place) {
      restored.current = true;
      places.delete(tab);
      restorePosition(place);
    }
    capture = save;
    return () => { if (capture === save) capture = null; };
  });
  return save;
}

// A separate, non-interactive preview. A previous response never enters
// the live list, composer, booking form or any other action handler.
export function PhoneListPreview({ place, children, status, fallbackName = "Conversation" }) {
  if (!place) return children;
  const { date } = place.options;
  return (
    <section aria-busy="true" className="rounded-md border border-hairline border-zinc-200 bg-white px-4 py-3">
      <div role="status" className="mb-1 text-14 font-medium text-ink-secondary">
        {status || (date ? `Updating schedule for ${formatETDateOnly(date, { weekday: "short", month: "short", day: "numeric" })}…` : "Updating conversations…")}
      </div>
      {place.rows.map(({ id, name, detail }) => (
        <div key={id} className="flex items-center justify-between gap-2 border-t border-zinc-200 py-4">
          <div className="truncate text-16 font-medium text-ink-primary">{name || fallbackName}</div>
          <div className="max-w-[55%] text-right text-14 text-ink-secondary">{detail}</div>
        </div>
      ))}
    </section>
  );
}

export function PhoneListLoading({ children }) {
  return (
    <div className="rounded-md border border-hairline border-zinc-200 bg-white px-4 py-3">
      <div role="status" className="mb-1 text-14 font-medium text-ink-secondary">{children}</div>
      <div aria-hidden="true">
        {["w-1/2", "w-2/3", "w-1/3"].map((width) => (
          <div key={width} className="flex items-center gap-3 border-t border-zinc-200 py-4">
            <div className="h-10 w-10 rounded-sm bg-zinc-100" />
            <div className="flex-1">
              <div className={`h-3 rounded-sm bg-zinc-200 ${width}`} />
              <div className="mt-2 h-2 w-1/4 rounded-sm bg-zinc-100" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Keep a few label-only previews while the phone day board is mounted.
// The day feed remains the sole source for editing or contacting a stop.
export function useRecentDays({ outlet, date, ready, getRows, offlineSnapshotAt, services }) {
  const days = useRef(new Map());
  const scope = outlet?.phoneLists ? currentScope(outlet.user) : null;
  useLayoutEffect(() => {
    if (!scope) {
      days.current.clear();
      return;
    }
    if (!ready || offlineSnapshotAt) return;
    const recent = days.current;
    recent.delete(date);
    recent.set(date, { scope, until: Date.now() + lifetime, options: { date }, rows: getRows(services) });
    if (recent.size > 4) recent.delete(recent.keys().next().value);
  }, [scope, date, ready, getRows, offlineSnapshotAt, services]);
  const day = days.current.get(date);
  return scope && day?.scope === scope && Date.now() < day.until ? day : null;
}
