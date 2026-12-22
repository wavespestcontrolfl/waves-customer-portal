// Zero-PII single-event dictation edit telemetry (owner 2026-12-20).
// Tracks only in-memory edit distance and counts for SMS and Visit Note drafts,
// excluding programmatic writes (clip inserts, Tidy, Use raw, Undo, quick-fix chips,
// paragraph breaks, AI rewrite). Never stores draft text in web storage and never
// transmits any text or customer/visit IDs over the network. One exception: during the 7-day
// dictation pilot (owner 2026-12-22) an admin's draft whose clip came back with a `pilotClipId`
// also sends its before/after wording to the admin-only pilot endpoint (sendPilotEdits).
import { useEffect, useRef } from "react";
import { readToken } from "../hooks/useServerDictationMode";
import { isSameStaffSessionRenewal } from "./adminAuth";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
export const EDIT_DISTANCE_CHAR_CAP = 2000;

export function normalizeDictationText(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function levenshteinRows(shortStr, longStr) {
  const cols = shortStr.length;
  let prev = new Uint16Array(cols + 1);
  let curr = new Uint16Array(cols + 1);
  for (let j = 0; j <= cols; j += 1) prev[j] = j;
  for (let i = 1; i <= longStr.length; i += 1) {
    curr[0] = i;
    const ch = longStr.charCodeAt(i - 1);
    for (let j = 1; j <= cols; j += 1) {
      const cost = ch === shortStr.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[cols];
}

/** Whitespace-normalized Levenshtein distance capped at `maxLen` chars (returns null past cap). */
export function boundedEditDistance(a, b, maxLen = EDIT_DISTANCE_CHAR_CAP) {
  const s = normalizeDictationText(a);
  const t = normalizeDictationText(b);
  if (s === t) return 0;
  if (s.length > maxLen || t.length > maxLen) return null;
  if (!s.length || !t.length) return s.length || t.length;
  return s.length <= t.length ? levenshteinRows(s, t) : levenshteinRows(t, s);
}

const clampInt = (value, min, max) => Math.min(max, Math.max(min, Math.round(Number(value) || 0)));

export function sendDictationOutcome(payload) {
  try {
    const token = readToken();
    if (!token || typeof fetch !== "function") return;
    Promise.resolve(fetch(`${API_BASE}/tech/dictation/outcome`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    })).catch(() => {});
  } catch { /* telemetry never blocks or throws into the UI */ }
}

const PILOT_MAX_TEXT = 20000;
const PILOT_MAX_PAIRS = 20;
const PILOT_MAX_CLIPS = 50;
const KEEPALIVE_MAX_CHARS = 20000; // browsers refuse a keepalive body over 64 KB

/**
 * Admin-only pilot wording (server answers 404 once the pilot ends); any failure is silent. Sent only
 * under the login that dictated it (`clipToken`): a draft closed by a staff switch is dropped.
 */
export function sendPilotEdits(payload, clipToken) {
  try {
    const token = readToken();
    if (!token || typeof fetch !== "function") return;
    if (token !== clipToken && !isSameStaffSessionRenewal(clipToken, token)) return;
    const body = JSON.stringify(payload);
    Promise.resolve(fetch(`${API_BASE}/admin/mic-test/pilot-edits`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body,
      keepalive: body.length <= KEEPALIVE_MAX_CHARS,
    })).catch(() => {});
  } catch { /* the pilot never blocks or throws into the UI */ }
}

const pilotText = (text) => String(text || "").slice(0, PILOT_MAX_TEXT);

/** In-memory per-draft dictation tracker: excludes machine writes and closes idempotently at most once. */
export function createDictationOutcomeTracker({ surface, send = sendDictationOutcome, sendPilot = sendPilotEdits, now = () => Date.now() }) {
  let session = null;
  let pendingRetries = 0;

  // Kept only for drafts holding a pilot clip; every other draft records no wording at all.
  const notePilotEdit = (s, nextText) => {
    if (!s.pilotClipIds.length || s.editPairs.length >= PILOT_MAX_PAIRS) return;
    if (normalizeDictationText(s.baseline) === normalizeDictationText(nextText)) return;
    s.editPairs.push({ before: pilotText(s.baseline), after: pilotText(nextText) });
  };
  const notePilotClip = (pilotClipId) => {
    if (!pilotClipId || session.pilotClipIds.length >= PILOT_MAX_CLIPS) return;
    if (!session.pilotClipIds.length) session.pilotToken = readToken();
    session.pilotClipIds.push(pilotClipId);
  };
  const foldHumanEdits = (beforeText) => {
    if (session) notePilotEdit(session, beforeText);
    if (!session || session.overflowed) return;
    const delta = boundedEditDistance(session.baseline, beforeText);
    if (delta === null) { session.overflowed = true; session.humanEditDistance = null; }
    else session.humanEditDistance += delta;
  };

  return {
    isActive: () => session !== null,
    setLatestText: () => {},
    onDictationInsert(beforeText, afterText, snippetLen, pilotClipId) {
      const chars = Math.max(0, Number(snippetLen) || 0);
      if (!session) {
        session = { startedAt: now(), clips: 1, dictatedChars: chars, baseline: String(afterText || ""), humanEditDistance: 0, overflowed: false, tidyCount: 0, undoCount: 0, rawCount: 0, retryCount: pendingRetries, pilotClipIds: [], editPairs: [] };
        pendingRetries = 0;
        notePilotClip(pilotClipId);
        return;
      }
      foldHumanEdits(beforeText);
      session.clips += 1;
      notePilotClip(pilotClipId);
      session.dictatedChars += chars;
      session.baseline = String(afterText || "");
    },
    onMachineWrite(beforeText, afterText, kind = "machine") {
      if (!session) return;
      foldHumanEdits(beforeText);
      session.baseline = String(afterText || "");
      if (kind === "tidy") session.tidyCount += 1;
      else if (kind === "undo") session.undoCount += 1;
      else if (kind === "raw") session.rawCount += 1;
    },
    onRetry() {
      if (session) session.retryCount += 1;
      else pendingRetries += 1;
    },
    close(action, finalText) {
      pendingRetries = 0;
      if (!session) return false;
      const snap = session;
      session = null;
      const finalDelta = snap.overflowed ? null : boundedEditDistance(snap.baseline, finalText);
      const editDistance = finalDelta === null ? null : clampInt(snap.humanEditDistance + finalDelta, 0, 20000);
      const outcome = {
        surface,
        action: action === "submitted" ? "submitted" : "discarded",
        clips: clampInt(snap.clips, 1, 50),
        dictatedChars: clampInt(snap.dictatedChars, 0, 20000),
        finalChars: clampInt(String(finalText || "").trim().length, 0, 20000),
        editDistance,
        tidyCount: clampInt(snap.tidyCount, 0, 50),
        undoCount: clampInt(snap.undoCount, 0, 50),
        rawCount: clampInt(snap.rawCount, 0, 50),
        retryCount: clampInt(snap.retryCount, 0, 50),
        msToSubmit: clampInt(Math.max(0, now() - snap.startedAt), 0, 3600000),
      };
      send(outcome);
      if (snap.pilotClipIds.length) {
        notePilotEdit(snap, finalText);
        const { action: how, clips, tidyCount, undoCount, rawCount, retryCount } = outcome;
        sendPilot({ clipIds: snap.pilotClipIds, surface, action: how, editPairs: snap.editPairs, finalText: pilotText(finalText), editDistance, tidyCount, undoCount, rawCount, retryCount, clips }, snap.pilotToken);
      }
      return true;
    },
  };
}

/** React hook owning a per-draft zero-PII outcome tracker keyed by draft/visit id. */
export function useDictationOutcome(surface, { key, text, submitted = false, staged = false, send = sendDictationOutcome } = {}) {
  const currentKeyRef = useRef(key);
  currentKeyRef.current = key;
  const textByKeyRef = useRef(new Map());
  if (text !== undefined) textByKeyRef.current.set(key, String(text || ""));
  const trackerRef = useRef(null);
  if (!trackerRef.current) {
    const base = createDictationOutcomeTracker({ surface, send });
    const closeKey = (action, finalText) => {
      const k = currentKeyRef.current;
      base.close(action, finalText !== undefined ? finalText : (textByKeyRef.current.get(k) ?? ""));
      textByKeyRef.current.delete(k);
    };
    trackerRef.current = {
      ...base,
      setLatestText: (v) => { textByKeyRef.current.set(currentKeyRef.current, String(v || "")); },
      markSubmitted: (finalText) => closeKey("submitted", finalText),
      markDiscarded: (finalText) => closeKey("discarded", finalText),
    };
  }
  const done = Boolean(submitted || staged);
  useEffect(() => { if (done) trackerRef.current.markSubmitted(); }, [done]);
  useEffect(() => () => {
    trackerRef.current.close("discarded", textByKeyRef.current.get(key) ?? "");
    if (currentKeyRef.current !== key) textByKeyRef.current.delete(key);
  }, [key]);
  useEffect(() => () => { textByKeyRef.current.clear(); }, []);
  return trackerRef.current;
}
