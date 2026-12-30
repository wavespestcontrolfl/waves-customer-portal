// admin-ui-standard: v1
// Shared pieces of the Compliance page tabs.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge } from "../../../components/ui";
import { formatETDateOnly } from "../../../lib/timezone";
import useKeptRead from "../../../hooks/useKeptRead";
import { requestReason } from "../../../lib/requestReason";

export const API = "/api/admin/compliance-v2";
export const fmtDay = (value) => formatETDateOnly(value) || value || "";
export const headers = (token) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

export function useFetch(url, token, deps = []) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const latestRef = useRef(0);
  const reload = useCallback(() => {
    // Two reloads can answer out of order: only the newest one counts.
    const request = ++latestRef.current;
    const isLatest = () => request === latestRef.current;
    setLoading(true);
    setError(null);
    fetch(url, { headers: headers(token) })
      .then(async (response) => {
        if (!response.ok) throw new Error(requestReason("", response.status));
        return response.json();
      })
      .then((body) => { if (isLatest()) setData(body); })
      .catch((requestError) => {
        console.error(requestError);
        if (!isLatest()) return;
        setData(null);
        setError(requestError?.message || "Request failed");
      })
      .finally(() => { if (isLatest()) setLoading(false); });
  }, [url, token]);
  useEffect(() => { reload(); }, [reload, ...deps]);
  return { data, loading, error, reload };
}

// As useFetch, for a tab: it opens on its last answer (contract rule 28). Until `known` the newest read has not answered: call
// nothing current. `fresh`: and no newer read is under way, so its rows may be edited. A failed read gives `error` and no data.
export function useKeptFetch(url, token) {
  const [retrying, setRetrying] = useState(false);
  const read = useKeptRead(`compliance:${url}`, async () => {
    const response = await fetch(url, { headers: headers(token) });
    if (!response.ok) throw Object.assign(new Error(requestReason("", response.status)), { status: response.status });
    return response.json();
  }, { anyWidth: true });
  const { reread } = read;
  const reload = useCallback(() => { setRetrying(true); void reread().then(() => setRetrying(false)); }, [reread]);
  const error = !retrying && read.error ? read.error.message || "Request failed" : null;
  return { data: error ? null : read.value ?? null, known: read.known && !read.error, fresh: read.fresh, error, reload };
}

// A failed load: the shared message with its "Retry" button.
export function ErrorState({ children, onRetry, className }) {
  return <ActionFeedback error onRetry={onRetry} className={className}>{children}</ActionFeedback>;
}

// Same class as the severity badge: main painted exceeded / blackout_active /
// expired red and warning / expiring_soon amber, so collapsing all five into
// alert put reserved red on two warning states.
const ALERT_STATUSES = ["exceeded", "blackout_active", "expired", "overdue", "new_exam_required"];
const WARN_STATUSES = ["warning", "expiring_soon", "due_soon"];
function statusTone(status) {
  if (ALERT_STATUSES.includes(status)) return "alert";
  return WARN_STATUSES.includes(status) ? "warn" : "neutral";
}
// Stored values read as words in sentence case. A rule this page does not judge (the planning and closeout checks do) says so plainly.
const STATUS_LABELS = { not_evaluated: "Not checked here", ok: "OK" };
export const plainWords = (value) => String(value || "").replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());
export function StatusBadge({ status }) {
  return <Badge tone={statusTone(status)}>{STATUS_LABELS[status] || plainWords(status)}</Badge>;
}

export async function downloadFile(url, token, fileName, failure) {
  const response = await fetch(url, { headers: headers(token) });
  if (!response.ok) throw new Error(`${failure} (HTTP ${response.status}). Please try again.`);
  const objectUrl = URL.createObjectURL(await response.blob());
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  // The file is read after the click returns (the iPhone app hands it to the share sheet), so it is let go of later.
  try { anchor.click(); } finally { setTimeout(() => URL.revokeObjectURL(objectUrl), 40000); }
}

// One save at a time for a dialog that adds and removes rows. The license list behind it reloads when the dialog closes, not on
// each change, so the open dialog is not unmounted by the list's loading state.
export function useRecordSender(token, reload, onClose) {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const savingRef = useRef(false);
  const dirtyRef = useRef(false);
  const send = async (target, init, failure) => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const response = await fetch(target, { headers: headers(token), ...init });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(requestReason(body?.error, response.status, init.method));
      }
      dirtyRef.current = true;
      reload();
      return true;
    } catch (requestError) {
      setSaveError(`${failure}: ${requestError?.message || "Request failed"}`);
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const close = () => { if (!savingRef.current) onClose(dirtyRef.current); };
  return { send, saving, saveError, close };
}
