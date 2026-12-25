import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";

export const LIBRARY_API = "/admin/protocols/programs?";

/** One answer of the SOP library. No `params`: nothing is asked. A failed one is asked again when the connection is back. */
export default function useLibraryData(params) {
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState({});
  const request = params && `${params}&reload=${reload}`;
  const retry = useCallback(() => setReload((n) => n + 1), []);
  useEffect(() => {
    if (!request) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    adminFetch(LIBRARY_API + request, { signal })
      .then((res) => { if (!res.ok) throw new Error(); return res.json(); })
      .then((data) => { if (!signal.aborted) setResult({ request, data }); })
      .catch(() => { if (!signal.aborted) setResult({ request, error: true }); });
    return () => controller.abort();
  }, [request]);
  const { data, error } = result.request === request ? result : {};
  useEffect(() => {
    if (!error) return undefined;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [error, retry]);
  return { data, error, retry };
}
