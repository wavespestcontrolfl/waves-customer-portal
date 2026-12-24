import { useCallback, useEffect, useMemo, useState } from "react";
import { matchesRecordQuery } from "@search-query";
import useServerSearch from "../../hooks/useServerSearch";

const FILTERS = {
  all: () => true,
  hot: (c) => c.score >= 70 && c.stage === "not_contacted",
  winback: (c) => c.daysAgo >= 60 && c.askCount === 0,
};

// The Pipeline tab's rows. The page loads every eligible customer (the server
// stops at 1,000); a search also asks the server, so one past that is found.
// `known` adds the found customers, so one stays open, selected and sendable
// after the search text changes. Without a search only loaded rows are listed.
export default function useOutreachPipeline({ customers, search, location, filter, load }) {
  const [found, setFound] = useState([]);
  const server = useServerSearch(search, load);
  const { rows, text } = server;

  useEffect(() => {
    if (rows?.length) setFound((prev) => [...new Map([...prev, ...rows].map((c) => [c.id, c])).values()]);
  }, [rows]);

  const known = useMemo(() => {
    const loaded = new Set(customers.map((c) => c.id));
    return [...customers, ...found.filter((c) => !loaded.has(c.id))];
  }, [customers, found]);

  const list = useMemo(() => {
    const hits = new Set((rows || []).map((c) => c.id));
    const loaded = new Set(customers.map((c) => c.id));
    // Only loaded rows match here. A customer found earlier must be in the
    // server's current answer, or one no longer eligible would stay listed.
    const matches = (c) => hits.has(c.id)
      || (loaded.has(c.id) && matchesRecordQuery([c.name, c.addr, c.lastSvc], text, { phones: [c.phone] }));
    const inFilter = FILTERS[filter] || ((c) => c.stage === filter);
    return (text ? known : customers)
      .filter((c) => !c.suppressed && (location === "all" || c.gbpId === location) && inFilter(c))
      .filter((c) => !text || matches(c))
      .sort((a, b) => b.score - a.score);
  }, [customers, known, rows, text, location, filter]);

  const patchFound = useCallback((id, updates) => {
    setFound((prev) => prev.map((c) => (c.id === id ? { ...c, ...updates } : c)));
  }, []);

  return { known, list, patchFound, server };
}
