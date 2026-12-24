// admin-ui-standard: v1
import { useMemo, useState } from "react";
import { Button, SearchInput } from "../../../components/ui";

const PAGE_SIZE = 20;
const NONE = [];
const words = (text) => String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// The first twenty rows, then twenty more for each press of Load.
export function useSeoPages(rows) {
  const list = rows || NONE;
  const [count, setCount] = useState(PAGE_SIZE);
  return {
    shown: list.slice(0, count),
    left: list.length - count,
    more: () => setCount((n) => n + PAGE_SIZE),
    restart: () => setCount(PAGE_SIZE),
  };
}

// A blank search box over a long list. `text(row)` gives the words the search reads. Every
// word typed must start one of them, so "verified" finds Verified and not Unverified.
// Typing starts the list again at its first twenty matches.
export function useSeoSearch(rows, text) {
  const list = rows || NONE;
  const [query, setQuery] = useState("");
  const index = useMemo(() => list.map((row) => ({ row, words: words(text(row)) })), [list, text]);
  const found = useMemo(() => {
    const typed = words(query);
    const hits = index.filter((entry) => typed.every((word) => entry.words.some((have) => have.startsWith(word))));
    return hits.map((entry) => entry.row);
  }, [index, query]);
  const pages = useSeoPages(found);
  const type = (event) => {
    setQuery(event.target.value);
    pages.restart();
  };
  return { query, found, pages, type, total: list.length };
}

// The box, and under it the one thing a search has to say: that nothing matches.
// A list with no rows shows no box: its own empty line says what is missing.
export function SeoSearchBox({ search, label, none, className }) {
  if (!search.total) return null;
  return (
    <>
      <SearchInput aria-label={label} value={search.query} onChange={search.type} className={className} />
      {search.found.length === 0 && search.query.trim() && (
        <p role="status" className="m-0 text-ui-body text-ink-secondary">{none}</p>
      )}
    </>
  );
}

// One button the width of its list, the way the Dashboard's keyword list ends.
export function SeoLoad({ pages, className = "" }) {
  if (pages.left <= 0) return null;
  return (
    <Button density="comfortable" onClick={pages.more} className={`w-full ${className}`}>
      Load
    </Button>
  );
}

// A list that pages itself: `children(shown)` draws the rows on screen and Load follows them.
export function SeoPaged({ rows, children }) {
  const pages = useSeoPages(rows);
  return (
    <>
      {children(pages.shown)}
      <SeoLoad pages={pages} />
    </>
  );
}
