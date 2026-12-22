import { useCallback, useEffect, useState } from "react";
import { cleanSearchInput } from "@search-query";

// Debounced server search. `rows` only ever answer the current text, and a
// failed search reports `error` instead of passing for "no matches".
// `load(text)` resolves to the rows; memoize it, a new one searches again.
export default function useServerSearch(query, load) {
  const text = cleanSearchInput(query);
  const [answer, setAnswer] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (!text) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      load(text).then(
        (rows) => { if (live) setAnswer({ text, load, rows, error: "" }); },
        (err) => { if (live) setAnswer({ text, load, rows: [], error: err?.message || "Search failed." }); },
      );
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [text, load, attempt]);

  const current = text && answer?.text === text && answer.load === load ? answer : null;
  return { text, loading: Boolean(text) && !current, rows: current?.rows, error: current?.error || "", retry };
}
