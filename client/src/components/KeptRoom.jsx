// Room for a part of a page that is read after the page opens: it is as tall as it was last time on this device until it is
// drawn, so nothing under it moves (owner 2026-12-28). Sizes only are kept, no figures, for a phone and a computer apart.
import { useLayoutEffect, useRef } from "react";

const KEY = "waves_kept_room";
const MOST = 300;

function readAll() {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
}
const named = (id) => `${window.innerWidth < 768 ? "phone" : "wide"}|${id}`;

function keep(id, height) {
  const all = readAll();
  if (all[named(id)] === height) return;
  delete all[named(id)]; // written again as the newest
  const kept = Object.entries({ ...all, [named(id)]: height }).slice(-MOST);
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept))); } catch { /* a full or closed store: the part grows as it loads */ }
}

export default function KeptRoom({ id, waiting, children }) {
  const box = useRef(null);
  useLayoutEffect(() => {
    if (waiting || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => { if (box.current) keep(id, box.current.offsetHeight); });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [id, waiting]);
  return <div ref={box} className="grid min-w-0" style={waiting ? { minHeight: readAll()[named(id)] || undefined } : undefined}>{children}</div>;
}
