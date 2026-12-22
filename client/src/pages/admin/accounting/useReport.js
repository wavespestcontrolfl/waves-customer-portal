import { useState, useEffect, useCallback, useRef } from "react";
import { getJson } from "./api";

// Loads one report for one query. A response that arrives after the query changed is dropped.
export default function useReport(reportType, query, ready) {
  const key = `${reportType}${query}`;
  const [result, setResult] = useState({ key: null });
  const requestRef = useRef(0);
  const load = useCallback(async () => {
    const request = ++requestRef.current;
    if (!ready) return;
    setResult({ key: null });
    let next;
    try {
      next = { key, data: await getJson(`/reports/${reportType}${query}`) };
    } catch (err) {
      next = { key, error: err.message || "Could not load statement." };
    }
    if (request === requestRef.current) setResult(next);
  }, [key, reportType, query, ready]);
  useEffect(() => {
    load();
    return () => { requestRef.current += 1; };
  }, [load]);
  return { ...(result.key === key ? result : {}), reload: load };
}
