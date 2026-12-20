import { useEffect, useRef, useState } from "react";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogHeader, DialogTitle, Field, SearchInput,
} from "../../components/ui";

export const SEARCH_DEBOUNCE_MS = 250;
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Reusable picker over every active neighborhood (empty ones included, ?picker=1).
export function NeighborhoodPicker({ idPrefix, onSearch, onPick, busy, initialLoad = false }) {
  const [term, setTerm] = useState("");
  const [results, setResults] = useState([]);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const seqRef = useRef(0);

  useEffect(() => {
    const q = term.trim();
    const seq = ++seqRef.current;
    setResults([]);
    setSearched(false);
    setError("");
    if (!q && !initialLoad) { setLoading(false); return undefined; }
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const list = await onSearch(q);
        if (seq !== seqRef.current) return;
        setResults(list);
        setSearched(true);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setResults([]);
        setSearched(false);
        setError(err.message || "Could not search neighborhoods");
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    }, q ? SEARCH_DEBOUNCE_MS : 0);
    return () => {
      seqRef.current += 1;
      clearTimeout(timer);
    };
  }, [term, initialLoad, onSearch]);

  const handleTermChange = (e) => {
    seqRef.current += 1;
    setTerm(e.target.value);
    setResults([]);
    setSearched(false);
    setError("");
  };

  return (
    <div className="grid gap-2">
      <Field id={`${idPrefix}-search`} label="Search neighborhoods">
        <SearchInput aria-label="Search neighborhoods" value={term} onChange={handleTermChange} autoComplete="off" disabled={busy} />
      </Field>
      {loading && <div className="text-ui-body text-ink-secondary">Loading…</div>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {!loading && !error && searched && results.length === 0 && (
        <div className="text-ui-body text-ink-secondary">No neighborhood matches.</div>
      )}
      {!loading && !error && results.length > 0 && (
        <div className="grid max-h-64 gap-1 overflow-y-auto">
          {results.map((n) => (
            <Button key={n.id} variant="ghost" className="h-auto w-full justify-start border-hairline border-zinc-200 whitespace-normal text-left" disabled={busy || loading} onClick={() => onPick(n)}>
              {[n.name, n.county, plural(n.propertyCount || 0, "property", "properties")].filter(Boolean).join(" · ")}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

export function NewGateCodeDialog({ open, initialNeighborhood, busy, onSearch, onClose, renderForm }) {
  const [picked, setPicked] = useState(initialNeighborhood || null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) setPicked(initialNeighborhood || null);
    wasOpen.current = open;
  }, [open, initialNeighborhood]);
  const handleClose = busy ? () => {} : onClose;
  return (
    <Dialog open={open} onClose={handleClose} size="md">
      <DialogHeader className="flex items-center justify-between gap-3">
        <DialogTitle>New gate code</DialogTitle>
        <Button variant="ghost" disabled={busy} onClick={onClose}>Close</Button>
      </DialogHeader>
      <DialogBody className="grid gap-3">
        {picked ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2">
              <div className="min-w-0">
                <span className="break-words text-ui-body font-medium text-zinc-900">{picked.name}</span>
                {picked.county && <span className="ml-2 text-ui-body text-ink-secondary">{picked.county}</span>}
              </div>
              <Button variant="ghost" disabled={busy} onClick={() => setPicked(null)}>Change</Button>
            </div>
            {renderForm(picked)}
          </>
        ) : (
          <div className="grid gap-2">
            <div className="text-ui-body font-medium text-zinc-900">Neighborhood</div>
            <NeighborhoodPicker idPrefix="new-gate-nb" initialLoad onSearch={onSearch} onPick={setPicked} busy={busy} />
          </div>
        )}
      </DialogBody>
    </Dialog>
  );
}
