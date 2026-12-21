// Zero-PII single-event dictation edit telemetry (owner 2026-12-20).
// Tracks only in-memory edit distance and counts for SMS and Visit Note drafts,
// excluding programmatic writes (clip inserts, Tidy, Use raw, Undo, quick-fix chips,
// paragraph breaks, AI rewrite). Never stores draft text in web storage and never
// transmits any text or customer/visit IDs over the network.
import { useEffect, useRef } from "react";
import { readToken } from "../hooks/useServerDictationMode";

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

/**
 * Whitespace-normalized Levenshtein distance capped at `maxLen` characters.
 * Returns null when either normalized string exceeds `maxLen` so large drafts
 * stay O(1) and never stall the UI thread.
 */
export function boundedEditDistance(a, b, maxLen = EDIT_DISTANCE_CHAR_CAP) {
  const s = normalizeDictationText(a);
  const t = normalizeDictationText(b);
  if (s === t) return 0;
  if (s.length > maxLen || t.length > maxLen) return null;
  if (!s.length || !t.length) return s.length || t.length;
  return s.length <= t.length ? levenshteinRows(s, t) : levenshteinRows(t, s);
}

function clampInt(value, min, max) {
  const n = Math.round(Number(value) || 0);
  return Math.min(max, Math.max(min, n));
}

export function sendDictationOutcome(payload) {
  try {
    const token = readToken();
    if (!token || typeof fetch !== "function") return;
    Promise.resolve(
      fetch(`${API_BASE}/tech/dictation/outcome`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        keepalive: true,
      }),
    ).catch(() => {});
  } catch {
    /* telemetry never blocks or throws into the UI */
  }
}

/**
 * In-memory per-draft dictation session tracker.
 * - Starts only when at least one dictation clip inserts text (`onDictationInsert`).
 * - `onMachineWrite(before, after, kind)` absorbs programmatic rewrites without adding
 *   them to `editDistance`, while folding any prior human edits (`baseline -> before`).
 * - `close(action, finalText)` is strictly idempotent (emits at most one POST per
 *   dictated session and immediately clears all in-memory string references).
 */
export function createDictationOutcomeTracker({ surface, send = sendDictationOutcome, now = () => Date.now() }) {
  let session = null;

  const foldHumanEdits = (beforeText) => {
    if (!session || session.overflowed) return;
    const delta = boundedEditDistance(session.baseline, beforeText);
    if (delta === null) {
      session.overflowed = true;
      session.humanEditDistance = null;
    } else {
      session.humanEditDistance += delta;
    }
  };

  return {
    isActive: () => session !== null,
    setLatestText: () => {},

    onDictationInsert(beforeText, afterText, snippetLen) {
      const chars = Math.max(0, Number(snippetLen) || 0);
      if (!session) {
        session = {
          startedAt: now(),
          clips: 1,
          dictatedChars: chars,
          baseline: String(afterText || ""),
          humanEditDistance: 0,
          overflowed: false,
          tidyCount: 0,
          undoCount: 0,
          rawCount: 0,
          retryCount: 0,
        };
        return;
      }
      foldHumanEdits(beforeText);
      session.clips += 1;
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
    },

    close(action, finalText) {
      if (!session) return false;
      const snap = session;
      session = null;
      let editDistance = null;
      if (!snap.overflowed) {
        const finalDelta = boundedEditDistance(snap.baseline, finalText);
        editDistance = finalDelta === null ? null : clampInt(snap.humanEditDistance + finalDelta, 0, 20000);
      }
      const payload = {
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
      send(payload);
      return true;
    },
  };
}

/**
 * React hook owning a per-draft zero-PII dictation outcome tracker.
 * Automatically closes as `'submitted'` when `submitted` becomes truthy and
 * as `'discarded'` when `key` changes or the owner component unmounts.
 */
export function useDictationOutcome(surface, { key, text, submitted = false, send = sendDictationOutcome } = {}) {
  const currentKeyRef = useRef(key);
  currentKeyRef.current = key;
  const textByKeyRef = useRef(new Map());
  if (text !== undefined) textByKeyRef.current.set(key, String(text || ""));
  const trackerRef = useRef(null);
  if (!trackerRef.current) {
    const base = createDictationOutcomeTracker({ surface, send });
    const readForKey = (k) => textByKeyRef.current.get(k) ?? "";
    trackerRef.current = {
      ...base,
      setLatestText: (v) => { textByKeyRef.current.set(currentKeyRef.current, String(v || "")); },
      markSubmitted: (finalText) => {
        const k = currentKeyRef.current;
        base.close("submitted", finalText !== undefined ? finalText : readForKey(k));
        textByKeyRef.current.delete(k);
      },
      markDiscarded: (finalText) => {
        const k = currentKeyRef.current;
        base.close("discarded", finalText !== undefined ? finalText : readForKey(k));
        textByKeyRef.current.delete(k);
      },
    };
  }
  useEffect(() => {
    if (!submitted) return;
    const k = currentKeyRef.current;
    trackerRef.current.close("submitted", textByKeyRef.current.get(k) ?? "");
    textByKeyRef.current.delete(k);
  }, [submitted]);
  useEffect(() => () => {
    trackerRef.current.close("discarded", textByKeyRef.current.get(key) ?? "");
    if (currentKeyRef.current !== key) textByKeyRef.current.delete(key);
  }, [key]);
  useEffect(() => () => {
    textByKeyRef.current.clear();
  }, []);
  return trackerRef.current;
}
