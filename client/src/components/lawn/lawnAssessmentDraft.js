// client/src/components/lawn/lawnAssessmentDraft.js
//
// Persistent localStorage draft for unconfirmed lawn score tweaks so a tech
// can shoot arrival/pre-spray photos, treat the yard, and return to close out
// without losing manual score edits (owner 2026-12-18).
import { useEffect } from "react";
import { completionDraftKey } from "../../lib/completion-drafts";

const MAX_DRAFT_AGE_MS = 48 * 3600 * 1000;
const SCORE_KEYS = ["turf_density", "weed_suppression", "color_health", "stress_damage"];

function draftKey(serviceId) {
  return serviceId ? completionDraftKey(serviceId, "lawn_scores") : "";
}

export function readLawnScoreDraft(serviceId) {
  const key = draftKey(serviceId);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.savedAt && Date.now() - Number(parsed.savedAt) > MAX_DRAFT_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    const typedKeys = Array.isArray(parsed.typedKeys)
      ? parsed.typedKeys.filter((k) => SCORE_KEYS.includes(k))
      : [];
    if (!typedKeys.length || !parsed.scores || typeof parsed.scores !== "object") return null;
    const scores = {};
    for (const k of typedKeys) {
      const v = parsed.scores[k];
      scores[k] = v == null || v === "" ? null : Math.max(0, Math.min(100, Math.round(Number(v))));
    }
    return { scores, typedKeys };
  } catch {
    return null;
  }
}

export function writeLawnScoreDraft(serviceId, { scores, typedKeys }) {
  const key = draftKey(serviceId);
  if (!key) return;
  const list = Array.isArray(typedKeys) ? typedKeys.filter((k) => SCORE_KEYS.includes(k)) : [];
  try {
    if (!list.length) {
      localStorage.removeItem(key);
      return;
    }
    const payload = { savedAt: Date.now(), typedKeys: list, scores: {} };
    for (const k of list) payload.scores[k] = scores?.[k] ?? null;
    localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    /* ignore storage quota / private mode */
  }
}

export function clearLawnScoreDraft(serviceId) {
  const key = draftKey(serviceId);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function photoSetSignature(photos = []) {
  if (!Array.isArray(photos) || !photos.length) return "";
  return photos
    .map((p) => `${p?.name || ""}:${p?.zone || ""}:${p?.labelKey || ""}:${String(p?.data || "").length}`)
    .join("|");
}

// Fill only blank score boxes from AI without clobbering any score already
// typed by the technician or pre-filled from last visit.
export function fillBlankScoresFromAi(prevScores, aiScores, typedKeys) {
  const prev = prevScores || {};
  const next = { ...prev };
  const typed = typedKeys instanceof Set ? typedKeys : new Set(typedKeys || []);
  for (const key of SCORE_KEYS) {
    if (typed.has(key)) continue;
    const existing = prev[key];
    if (existing != null && existing !== "") continue;
    const aiVal = aiScores?.[key];
    if (aiVal != null && Number.isFinite(Number(aiVal))) next[key] = Math.round(Number(aiVal));
  }
  return next;
}

export function useLawnScoreDraftSync(serviceId, confirmed, scores, typedKeys) {
  useEffect(() => {
    if (!confirmed && typedKeys.size > 0) writeLawnScoreDraft(serviceId, { scores, typedKeys: [...typedKeys] });
  }, [serviceId, confirmed, scores, typedKeys]);
}
