// Derive a normalized pre-spray photo AI brief from either the server's
// preSprayPhotoBrief shape, a persisted visitAssessment run, or a successful
// legacy /assess response when GATE_LAWN_VISIT_ASSESSMENT is off.

const ACTIVE_BRIEF_SEV = new Set(["minor", "moderate", "severe"]);
const BRIEF_SIGNAL_DEFS = [
  ["overwatering_signal", (lvl) => lvl === "yes", "Moisture / watering signal", "warn"],
  ["mechanical_damage", (lvl) => ACTIVE_BRIEF_SEV.has(lvl), "Mower / mechanical stress", "info"],
  ["fungal_activity", (lvl) => ACTIVE_BRIEF_SEV.has(lvl), "Fungal activity", "warn"],
  ["insect_damage", (lvl) => ACTIVE_BRIEF_SEV.has(lvl), "Insect activity", "warn"],
];

function extractBriefSignals(sev) {
  if (!sev || typeof sev !== "object") return [];
  return BRIEF_SIGNAL_DEFS.reduce((acc, [key, match, label, severity]) => {
    const level = String(sev[key]?.level ?? "").toLowerCase();
    if (!match(level)) return acc;
    const tag = ACTIVE_BRIEF_SEV.has(level) ? `${label} (${level})` : label;
    acc.push({ code: key, label: tag, severity, evidence: String(sev[key]?.evidence ?? "").trim().slice(0, 140) });
    return acc;
  }, []);
}

function mapVisitFindings(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 4)
    .map((f) => ({ label: String(f?.name ?? "").trim(), confidence: f?.confidence || "unknown", confirmationStep: String(f?.confirmation_step ?? "").trim() }))
    .filter((f) => f.label);
}

function visitNeedsCloseup(photoQuality, handChecks) {
  const pq = Array.isArray(photoQuality) ? photoQuality : [];
  if (pq.some((q) => /close[- ]?up|too far|wide|blur/i.test(String(q?.issue ?? "")))) return true;
  return handChecks.some((c) => /close[- ]?up/i.test(c));
}

function buildLegacyPhotoBrief(response, assessmentId, photoCount) {
  const status = response.aiAvailable === false ? "unavailable" : "complete";
  const observations = response.assessment ? response.assessment.observations : "";
  return {
    assessmentId, status, model: null, fallbackUsed: false, photoCount,
    needsCloseup: false, summary: String(observations || "").trim().slice(0, 320),
    findings: [], signals: [], handChecks: [],
  };
}

export function formatComparisonTag(brief) {
  const day = brief?.comparedToPriorDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) return "";
  const [y, m, d] = day.split("-").map(Number);
  const label = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return brief.priorPhotosLightMatched ? `Compared vs ${label} · light-matched` : `Compared vs ${label}`;
}

function buildVisitPhotoBrief(va, response, assessmentId, photoCount) {
  const available = response.aiAvailable !== false && va.status === "complete";
  const findings = available ? mapVisitFindings(va.findings) : [];
  const handChecks = [...new Set(findings.map((f) => f.confirmationStep).filter(Boolean))].slice(0, 3);
  const fallbackObs = response.assessment ? response.assessment.observations : "";
  const rawSummary = va.observations != null ? va.observations : fallbackObs;
  return {
    assessmentId, status: available ? "complete" : "unavailable",
    model: va.model || null, fallbackUsed: Boolean(va.fallbackUsed), photoCount,
    needsCloseup: available && visitNeedsCloseup(va.photoQuality, handChecks),
    ...(va.comparedToPriorDate ? { comparedToPriorDate: va.comparedToPriorDate, priorPhotosLightMatched: Boolean(va.priorPhotosLightMatched) } : {}),
    summary: String(rawSummary || "").trim().slice(0, 320),
    findings, signals: available ? extractBriefSignals(va.severities) : [], handChecks,
  };
}

export function derivePreSprayPhotoBrief(response, opts) {
  if (!response) return null;
  if (response.preSprayPhotoBrief) return response.preSprayPhotoBrief;
  const photoCount = opts ? (opts.photoCount || 0) : 0;
  const requireVisitRun = Boolean(opts && opts.requireVisitRun);
  const assessmentId = response.assessment ? response.assessment.id : null;
  if (response.visitAssessment) return buildVisitPhotoBrief(response.visitAssessment, response, assessmentId, photoCount);
  if (requireVisitRun || !assessmentId) return null;
  return buildLegacyPhotoBrief(response, assessmentId, photoCount);
}
