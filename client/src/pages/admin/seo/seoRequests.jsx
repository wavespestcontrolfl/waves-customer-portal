// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback } from "../../../components/ui";
import useKeptRead from "../../../hooks/useKeptRead";
import { HoldUntilFresh } from "../../../hooks/usePhoneListReturn";

// Calls `read`, and again when `key` changes or `reload` is called. Only the newest call
// may answer, so a slow answer for an earlier choice is dropped, and a failed read reports
// `error` instead of passing for "nothing here". The last good answer stays in `data` while
// a newer read is on its way, and when a re-read for the same key fails: the view keeps what
// it shows and says the refresh failed. A key that is not known yet (null) asks nothing and waits.
export function useSeoRead(read, key = "") {
  const [state, setState] = useState({ data: null, error: "", loading: true });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (key == null) return undefined;
    let newest = true;
    setState((s) => ({ ...s, error: "", loading: true }));
    latest.current().then(
      (data) => newest && setState({ data, of: key, error: "", loading: false }),
      (e) => newest && setState((s) => ({ ...s, data: s.of === key ? s.data : null, error: e?.message || "Request failed", loading: false })),
    );
    return () => {
      newest = false;
    };
  }, [key, attempt]);
  return { ...state, reload };
}

// As useSeoRead, and the view opens again on its last answer (contract rule 28). `name` is the view, `key` the choice inside it.
// Until the server answers, `known` is false: show the answer in SeoKept, which locks it.
export function useSeoKept(name, read, key = "", enabled = true) {
  const kept = useKeptRead(`seo:${name}|${key}`, read, { anyWidth: true, enabled });
  return { ...kept, data: kept.value ?? null, error: kept.error?.message || "", loading: !kept.fresh && !kept.error, reload: kept.reread };
}

// The answer of a useSeoKept read, or that it is on its way or failed.
export function SeoKept({ read, what, children }) {
  if (read.data == null) return <SeoReadState read={read} what={what} />;
  return (
    <>
      <SeoRefreshFailed read={read} what={what} />
      <HoldUntilFresh held={!read.known}><div className="flex flex-col gap-4">{children}</div></HoldUntilFresh>
    </>
  );
}

// What a view shows while `read` has no answer it can use: the wait, or that the read
// failed (with the reason when there is one) and a Retry.
export function SeoReadState({ read, what }) {
  if (read.loading) return <div className="p-10 text-center text-ui-body text-ink-secondary">Loading.</div>;
  return (
    <ActionFeedback error onRetry={read.reload} className="justify-center p-10 text-center">
      {read.error ? `${what} unavailable: ${read.error}` : `${what} unavailable.`}
    </ActionFeedback>
  );
}

// A re-read failed and the last answer is still on screen: one line that says so, with Retry.
export function SeoRefreshFailed({ read, what, className }) {
  if (!read.error || read.data == null) return null;
  return <ActionFeedback error onRetry={read.reload} className={className}>{what} not refreshed: {read.error}</ActionFeedback>;
}

// One press at a time: `busy` holds what is running and `error` why the last press
// failed, so a failed press never ends with nothing on screen. `words` turns a status
// the route answers on purpose (409 "already running") into staff words.
export function useSeoAction(words) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState("");
  const run = async (work, key = true) => {
    setBusy(key);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(words?.[e?.status] || e?.message || "That did not work.");
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, run };
}
