// Non-blocking zero-chemical closeout prompt for One-Time Pest, Cockroach, and
// chemical Termite/Pre-Treat visits (owner 2026-12-02 "all rec", extended
// 2026-12-03): catches accidental 0-product completions without blocking genuine
// no-chemical visits (1-tap bypass).
import { useCallback, useEffect, useState } from "react";

export const ZERO_CHEM_PROMPT_MESSAGE =
  "No chemicals logged for this visit. Add products applied above, or confirm none were used.";

export const ZERO_CHEM_BYPASS_LABEL = "None used — complete anyway";

const ONE_TIME_PEST_OR_COCKROACH_KEYS = new Set([
  "one_time_pest",
  "one_time_pest_control",
  "pest_initial_cleanout",
  "cockroach_control",
  "pest_initial_roach",
  "german_roach",
  "german_roach_initial",
  "vehicle_german_roach",
  "commercial_german_roach",
]);

const ONE_TIME_PEST_OR_COCKROACH_RE =
  /\bone[-\s]?time\s+pest\b|\binitial\s+pest\s+cleanout\b|\bpest\s+initial\s+cleanout\b|\bcockroach\b|\bgerman\s*(?:cock)?roach\b|\broach\b/i;

const TERMITE_CHEMICAL_KEYS = new Set([
  "pre_slab",
  "preslab",
  "pre_slab_a",
  "pre_slab_b",
  "pre_slab_termidor",
  "pre_slab_termiticide",
  "slab_pretreat",
  "slab_pretreatment",
  "termite_slab_pretreat",
  "termite_preconstruction",
  "termite_pretreatment",
  "termite_slab_edge",
  "bora_care",
  "boracare",
  "termite_foam",
  "termite_foam_service",
  "recurring_foam",
  "termite_spot_treatment",
  "termite_localized",
  "termite_liquid",
  "termite_liquid_perimeter",
  "termite_liquid_foam",
  "termite_perimeter",
  "termite_trench",
  "termite_trenching",
  "termite_treatment",
  "termite_retreat",
  "termite_basic_standard_perimeter",
]);

const TERMITE_CHEMICAL_RE =
  /\b(?:slab\s+pre[-\s]?treat(?:ment)?|pre[-\s]?slab|preconstruction\s+termite|bora[-\s]?care|termite\s+(?:foam|liquid|trench(?:ing)?|spot\s+treatment|treatment|pre[-\s]?treat(?:ment)?|retreat(?:ment)?|perimeter)|drill[\s-]*(?:and[\s-]*)?foam|recurring\s+(?:termite\s+)?foam)\b/i;

const EXCLUDED_INSPECTION_RE = /\binspection\b|\bestimate\b|\bassessment\b/i;
const EXCLUDED_TERMITE_NON_CHEM_RE = /\bwdo\b|\bbait\b|\bstation\b|\bmonitoring\b|\bbond\b|\bretrieval\b/i;

function firstText(values) {
  for (const v of values) {
    const s = String(v ?? "").trim();
    if (s) return s;
  }
  return "";
}

function resolveServiceKey(service) {
  return firstText([
    service.completionProfile?.serviceKey,
    service.serviceKey,
    service.service_key_snapshot,
    service.service_key,
  ]).toLowerCase();
}

export function isOneTimePestOrCockroachVisit(service) {
  if (!service || typeof service !== "object") return false;
  const rawName = firstText([service.serviceTypeRaw, service.serviceType, service.service_type]);
  if (EXCLUDED_INSPECTION_RE.test(rawName)) return false;
  const key = resolveServiceKey(service);
  if (ONE_TIME_PEST_OR_COCKROACH_KEYS.has(key)) return true;
  return ONE_TIME_PEST_OR_COCKROACH_RE.test(rawName);
}

export function isTermiteChemicalVisit(service) {
  if (!service || typeof service !== "object") return false;
  const rawName = firstText([service.serviceTypeRaw, service.serviceType, service.service_type]);
  if (EXCLUDED_INSPECTION_RE.test(rawName)) return false;
  const key = resolveServiceKey(service);
  if (TERMITE_CHEMICAL_KEYS.has(key)) return true;
  if (EXCLUDED_TERMITE_NON_CHEM_RE.test(rawName)) return false;
  return TERMITE_CHEMICAL_RE.test(rawName);
}

export function isZeroChemPromptVisit(service) {
  return isOneTimePestOrCockroachVisit(service) || isTermiteChemicalVisit(service);
}

export function needsZeroChemConfirmation({
  service,
  productCount,
  visitOutcome = "completed",
  confirmedNoneUsed = false,
} = {}) {
  if (confirmedNoneUsed) return false;
  if (String(visitOutcome || "completed").toLowerCase() !== "completed") return false;
  if (Number(productCount) > 0) return false;
  return isZeroChemPromptVisit(service);
}

export function useZeroChemPrompt({ service, ctx = null, productCount = 0, visitOutcome = "completed" }) {
  const [open, setOpen] = useState(false);
  const completed = String(visitOutcome || "completed").toLowerCase() === "completed";
  const count = Number(productCount) || 0;
  const secondaryService = ctx?.service || null;

  useEffect(() => {
    if (open && (count > 0 || !completed)) setOpen(false);
  }, [open, count, completed]);

  const shouldPrompt = useCallback((alreadyConfirmed = false) => {
    const merged = secondaryService ? { ...(service || {}), ...secondaryService } : service;
    const needs = needsZeroChemConfirmation({
      service: merged,
      productCount: count,
      visitOutcome,
      confirmedNoneUsed: Boolean(alreadyConfirmed),
    });
    setOpen(needs);
    return needs;
  }, [service, secondaryService, count, visitOutcome]);

  return {
    open: open && count === 0 && completed,
    shouldPrompt,
  };
}
