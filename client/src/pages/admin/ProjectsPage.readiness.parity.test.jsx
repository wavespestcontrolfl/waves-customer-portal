// @vitest-environment jsdom
// The editor's "Pre-send review" must name exactly what the server refuses. Both rules run here on
// the same reports, so a rule changed on one side only fails this test.
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PROJECT_TYPES } from "../../../../server/services/project-types.js";

vi.mock("../../components/tech/WdoIntelligenceBar", () => ({ default: () => null }));
vi.mock("../../components/tech/WdoSignaturePad", () => ({ default: () => null }));

import { evaluateProjectReadiness } from "./ProjectsPage";

let serverRule;
beforeAll(() => {
  process.env.JWT_SECRET ||= "synthetic-parity-secret";
  // pdfkit takes its own file path from `document` when there is one, so load the server as Node does.
  vi.stubGlobal("document", undefined);
  try {
    serverRule = createRequire(import.meta.url)("../../../../server/routes/admin-projects.js")._private.evaluateProjectSendReadiness;
  } finally {
    vi.unstubAllGlobals();
  }
}, 120_000);

// Same check, shorter words on the screen.
const SCREEN_WORDS = {
  "Treatment address (or lot/block)": "Treatment address or lot/block",
  "Coverage (sq ft or linear ft + gallons applied)": "Coverage + gallons applied",
  "Applicator attestation (electronic signature)": "Applicator attestation",
};
const SECTION_TWO = /Section 2|FDACS finding selected/;
const screenWords = (label) => Object.entries(SCREEN_WORDS).reduce((text, [server, screen]) => text.replace(server, screen), label);

function bothRules(project_type, findings, over = {}) {
  const project = { id: "p1", project_type, customer_id: "c1", customer_name: "Synthetic customer", title: "", project_date: "2026-12-10", findings, ...over };
  const server = serverRule({ project, customer: { id: "c1" }, staffSend: true });
  const screen = evaluateProjectReadiness({ project, typeCfg: PROJECT_TYPES[project_type], findings, recommendations: "", projectDate: project.project_date });
  // Section 2 of the state form is a check of its own on the server: see the last test.
  const labels = (items) => items.map((item) => screenWords(item.label)).filter((label) => !SECTION_TWO.test(label)).sort();
  return {
    sectionTwo: screen.hardMissing.filter((item) => SECTION_TWO.test(item.label)).length,
    server: { missing: labels(server.missing), hard: labels(server.hardMissing) },
    screen: { missing: labels(screen.missing), hard: labels(screen.hardMissing) },
  };
}

const WDO = { property_address: "1 Example Way", wdo_finding: "No visible signs of WDO observed", inspection_scope: "Interior" };
const TREATED = { ...WDO, treated_at_inspection: "Yes", treatment_method: "Whole structure", organism_treated: "Subterranean termites", pesticide_used: "Termidor SC", treatment_notice_location: "Water heater" };
const CERT = {
  treatment_address: "1 Example Way", treatment_method: "Soil barrier (chemical)", product_name: "Termidor SC", active_ingredient: "Fipronil", concentration_pct: "0.060",
  square_footage: "1000", gallons_applied: "100", applicator_name: "Alex Example", applicator_fdacs_id: "JE000000", applicator_attestation: "Yes", treatment_time: "09:30",
  warranty_type: PROJECT_TYPES.pre_treatment_termite_certificate.findingsFields.find((field) => field.key === "warranty_type").options[0],
};
const TREATMENT = { treatment_method: "Liquid perimeter", epa_registration: "7969-210", posted_notice: "Yes", percent_solution: "0.06" };
const without = (findings, ...keys) => Object.fromEntries(Object.entries(findings).filter(([key]) => !keys.includes(key)));

const CASES = [
  ["wdo_inspection", "complete", WDO],
  ["wdo_inspection", "only what the property lookup fills in", { property_address: "1 Example Way", structures_inspected: "House", requested_by: "A", report_sent_to: "B", notice_location: "Electrical Panel", inspection_scope: "" }],
  ["wdo_inspection", "treated, complete", TREATED],
  ["wdo_inspection", "treated, no details", { ...WDO, treated_at_inspection: "Yes" }],
  ["wdo_inspection", "treated, method not applicable", { ...TREATED, treatment_method: "Not applicable" }],
  ["wdo_inspection", "spot treatment without its place", { ...TREATED, treatment_method: "Spot treatment" }],
  ["pre_treatment_termite_certificate", "complete", CERT],
  ["pre_treatment_termite_certificate", "empty", {}],
  ["pre_treatment_termite_certificate", "no warranty choice and no time", without(CERT, "warranty_type", "treatment_time")],
  ["pre_treatment_termite_certificate", "second product half filled in", { ...CERT, additional_applications: [{ product_name: "Bora-Care", treatment_method: "Wood treatment (borate)" }, {}] }],
  ["pre_treatment_termite_certificate", "bait system", { ...CERT, treatment_method: "Bait system", concentration_pct: "", gallons_applied: "" }],
  ["termite_inspection", "no notice", { areas_not_inspected: "None", inspection_notice_affixed: "No" }],
  ["termite_treatment", "complete", TREATMENT],
  ["termite_treatment", "empty", {}],
  ["one_time_pest_treatment", "empty", {}],
];

describe("the editor and the server agree on what blocks a send", () => {
  it.each(CASES)("%s: %s", (type, _name, findings) => {
    const { server, screen } = bothRules(type, findings);
    expect(screen).toEqual(server);
  });

  // The server checks Section 2 apart from this list and no override passes it: the screen shows it as a stop.
  it.each([
    ["nothing chosen", without(WDO, "wdo_finding")],
    ["text that contradicts the answer", { ...WDO, live_wdo: "Termites" }],
    ["activity without a description", { ...WDO, wdo_finding: "Visible evidence of WDO observed" }],
  ])("WDO Section 2, %s, is a stop on the screen", (_name, findings) => {
    expect(bothRules("wdo_inspection", findings).sectionTwo).toBe(1);
  });
});
