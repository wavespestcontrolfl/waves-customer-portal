// Internal/office-only finding keys that must never print on ANY
// customer-facing rendering of a project report. Shared by the public report
// page and the admin "Customer report preview" so the preview staff approve
// can't diverge from what the customer actually sees. (inspection_fee is a
// fee-tier helper for invoicing — the invoice carries the actual price.)
//
// The registry (inspection_fee + retired structure_sqft) and the
// inspection-fee cue scrubber live in @waves/report-redaction — the server
// egress/write guards (server/services/project-types.js) import the SAME
// module, so the client surfaces and the server payload cannot drift.
import {
  INTERNAL_FINDING_KEYS as INTERNAL_FINDING_KEY_LIST,
  redactInspectionFeeCues,
  redactSpecificAmounts,
  resolveFeeValuesForScrub,
} from "@waves/report-redaction";

export const INTERNAL_FINDING_KEYS = new Set(INTERNAL_FINDING_KEY_LIST);
export { redactInspectionFeeCues, redactSpecificAmounts, resolveFeeValuesForScrub };

// Section 4 treatment-at-inspection subfields. Hidden in both CreateProjectModal
// and ProjectsPage unless treated_at_inspection === 'Yes' (and
// spot_treatment_location only appears when treatment_method is Spot treatment)
// so techs never see or accidentally fill treatment fields on non-treated WDOs.
export const WDO_SECTION4_TREATMENT_KEYS = new Set([
  "organism_treated",
  "pesticide_used",
  "treatment_terms",
  "treatment_method",
  "spot_treatment_location",
  "treatment_notice_location",
]);

// The Section 2 descriptions are asked only after "Visible evidence". One that already holds text stays in view,
// so it can be read or cleared.
const SECTION_TWO_KEYS = new Set(["live_wdo", "wdo_evidence", "wdo_damage"]);

export function isWdoFieldVisible(projectType, fieldKey, findings = {}) {
  if (projectType !== "wdo_inspection") return true;
  if (SECTION_TWO_KEYS.has(fieldKey)) {
    return Boolean(String(findings[fieldKey] || "").trim()) || /^visible/i.test(String(findings.wdo_finding || "").trim());
  }
  if (!WDO_SECTION4_TREATMENT_KEYS.has(fieldKey)) return true;
  const treated = String(findings?.treated_at_inspection || "").trim().toLowerCase() === "yes";
  if (!treated) return false;
  if (fieldKey === "spot_treatment_location") {
    return String(findings?.treatment_method || "").trim().toLowerCase().includes("spot");
  }
  return true;
}

// Mirrors server wdoSectionTwoContradiction: "No visible signs" paired with
// Section 2.B text is always an authoring mistake, never a partial draft.
export function wdoSectionTwoContradictionClient(findings = {}) {
  const finding = String(findings?.wdo_finding || "").trim().toLowerCase();
  if (!finding.startsWith("no visible")) return null;
  const labels = {
    live_wdo: "Live WDO(s)",
    wdo_evidence: "Evidence of WDO(s)",
    wdo_damage: "Damage caused by WDO(s)",
  };
  const conflicting = Object.keys(labels).filter((key) => String(findings?.[key] || "").trim());
  if (!conflicting.length) return null;
  const names = conflicting.map((key) => labels[key]).join(", ");
  return `Section 2 contradiction: "${findings.wdo_finding}" is selected but ${names} still contain${conflicting.length === 1 ? "s" : ""} text. Clear ${conflicting.length === 1 ? "it" : "them"} or change the finding.`;
}

// Mirrors server wdoSectionTwoContradiction + wdoCoreFindingsIncomplete so the
// sign step surfaces missing or contradictory Section 2 items before signing.
export function wdoSectionTwoIssueClient(findings = {}) {
  const contradiction = wdoSectionTwoContradictionClient(findings);
  if (contradiction) return contradiction;
  const finding = String(findings?.wdo_finding || "").trim();
  if (!finding) {
    return "Select an FDACS Section 2 finding before signing.";
  }
  const normalized = finding.toLowerCase();
  const noVisible = normalized.startsWith("no visible");
  const visible = !noVisible && normalized.startsWith("visible");
  if (!noVisible && !visible) {
    return "Select a recognized FDACS Section 2 finding before signing.";
  }
  if (visible) {
    const described = ["live_wdo", "wdo_evidence", "wdo_damage"]
      .some((key) => String(findings?.[key] || "").trim());
    if (!described) {
      return "Section 2 reports visible WDO activity — add a Live WDO, Evidence, or Damage description before signing.";
    }
  }
  return null;
}
