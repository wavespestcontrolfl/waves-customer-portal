import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getStaffDeviceDataEpoch } from "../lib/adminAuth";
import { forgetLastLists, keepLastList } from "../lib/adminReadCache";
import { etDateString } from "../lib/timezone";

// Every pathname mounts a new page (App.jsx). Keep only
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
  forgetLastLists();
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
    rows.push({ id: row.dataset.placeId, top });
    if (rows.length === 6) break;
  }
  return rows;
}

function saveList(scope, tab, options) {
  const main = document.getElementById("admin-main");
  if (!main) return;
  const rows = visibleRows(main);
  // Row ids and filters only. The rows themselves are the last list (lib/adminReadCache.js).
  places.set(tab, { key: Symbol(tab), scope, options, rows, scroll: main.scrollTop, until: Date.now() + lifetime });
  clearTimeout(timers.get(tab));
  timers.set(tab, setTimeout(() => places.delete(tab), lifetime));
}

export function usePhoneListReturn(outlet, tab, enabled = true) {
  // Pin only the entry key to this mount. Expired search strings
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

// Remembers a list that came from the server, for the next time its tab opens.
export function useKeepLastList(key, list, fresh, { anyWidth = false } = {}) {
  useEffect(() => { if (fresh) keepLastList(key, list, { anyWidth }); }, [key, list, fresh, anyWidth]);
}

const stopTap = (event) => { event.preventDefault(); event.stopPropagation(); };
// A long press or a key opens a menu without a click. The page still scrolls and Tab still moves.
const stopPress = (event) => event.stopPropagation();
const LOCKED = {
  onClickCapture: stopTap, onContextMenuCapture: stopTap,
  onPointerDownCapture: stopPress, onTouchStartCapture: stopPress, onKeyDownCapture: stopPress,
};

// The last list, readable at once. Nothing in it can be tapped until the server
// has answered: an old row must never move a visit, text a customer or open a record.
// The wrapper is always there, so the rows stay in place when the fresh ones arrive.
// The word sits beside the page title, so no row moves. `noted`: the list says it itself.
export function HoldUntilFresh({ held, noted = false, children }) {
  const title = held && !noted && document.getElementById("admin-mobile-title-status");
  return (
    <fieldset disabled={held} aria-busy={held || undefined} data-held={held || undefined}
      {...(held ? LOCKED : null)} className="phone-list-hold m-0 min-w-0 border-0 p-0">
      {title && createPortal("Updating…", title)}
      {children}
    </fieldset>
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
