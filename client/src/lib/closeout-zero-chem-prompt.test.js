import { describe, it, expect } from "vitest";
import {
  ZERO_CHEM_BYPASS_LABEL,
  ZERO_CHEM_PROMPT_MESSAGE,
  isOneTimePestOrCockroachVisit,
  isTermiteChemicalVisit,
  isZeroChemPromptVisit,
  needsZeroChemConfirmation,
} from "./closeout-zero-chem-prompt";

describe("closeout-zero-chem-prompt", () => {
  it("matches One-Time Pest and Cockroach services by key or name and ignores quarterly/inspections", () => {
    expect(isOneTimePestOrCockroachVisit({ serviceKey: "one_time_pest" })).toBe(true);
    expect(isOneTimePestOrCockroachVisit({ serviceKey: "one_time_pest_control" })).toBe(true);
    expect(isOneTimePestOrCockroachVisit({ serviceKey: "pest_initial_cleanout" })).toBe(true);
    expect(isOneTimePestOrCockroachVisit({ serviceType: "Initial Pest Cleanout" })).toBe(true);
    expect(isOneTimePestOrCockroachVisit({ serviceType: "One-Time Pest Control Service" })).toBe(true);
    expect(isOneTimePestOrCockroachVisit({ serviceType: "Cockroach Treatment" })).toBe(true);
    expect(isOneTimePestOrCockroachVisit({ serviceType: "German Roach Cleanout" })).toBe(true);
    expect(isOneTimePestOrCockroachVisit({ serviceKey: "pest_initial_roach" })).toBe(true);

    expect(isOneTimePestOrCockroachVisit({ serviceKey: "pest_general_quarterly", serviceType: "Quarterly Pest Control" })).toBe(false);
    expect(isOneTimePestOrCockroachVisit({ serviceType: "Roach Inspection" })).toBe(false);
    expect(isOneTimePestOrCockroachVisit({ serviceType: "Lawn Care" })).toBe(false);
  });

  it("matches chemical Termite, Slab Pre-Treat, Foam, and Bora-Care visits and ignores inspections/bait/bonds", () => {
    expect(isTermiteChemicalVisit({ serviceType: "Slab Pre-Treat Termite Service" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceKey: "pre_slab_termiticide" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceType: "Termite Foam Service" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceKey: "termite_foam" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceType: "Drill-and-Foam Termite" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceType: "Recurring Foam Treatment" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceType: "Bora-Care Wood Treatment" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceKey: "bora_care" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceType: "Termite Liquid Perimeter Treatment" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceKey: "termite_trenching" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceType: "Termite Spot Treatment Service" })).toBe(true);
    expect(isTermiteChemicalVisit({ serviceKey: "termite_liquid", serviceType: "Termite Liquid Treatment + 1-Year Bond" })).toBe(true);

    expect(isTermiteChemicalVisit({ serviceType: "WDO Inspection Service", serviceKey: "wdo_inspection" })).toBe(false);
    expect(isTermiteChemicalVisit({ serviceType: "Annual Member Termite Inspection", serviceKey: "termite_inspection" })).toBe(false);
    expect(isTermiteChemicalVisit({ serviceType: "Termite Bait Station Service", serviceKey: "termite_bait_station" })).toBe(false);
    expect(isTermiteChemicalVisit({ serviceType: "Annual Termite Active Bait Station Service" })).toBe(false);
    expect(isTermiteChemicalVisit({ serviceType: "Termite Bond Service (1-Year Term)", serviceKey: "termite_bond_1yr" })).toBe(false);
    expect(isTermiteChemicalVisit({ serviceType: "Termite Station Retrieval" })).toBe(false);
    expect(isZeroChemPromptVisit({ serviceType: "Slab Pre-Treat Termite Service" })).toBe(true);
  });

  it("prompts only when productCount === 0, outcome === completed, and not yet bypassed", () => {
    const svc = { serviceType: "Cockroach Treatment" };
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "completed" })).toBe(true);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 1, visitOutcome: "completed" })).toBe(false);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "inspection_only" })).toBe(false);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "customer_declined" })).toBe(false);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "completed", confirmedNoneUsed: true })).toBe(false);

    const slab = { serviceType: "Slab Pre-Treat Termite Service" };
    expect(needsZeroChemConfirmation({ service: slab, productCount: 0, visitOutcome: "completed" })).toBe(true);
    expect(needsZeroChemConfirmation({ service: slab, productCount: 1, visitOutcome: "completed" })).toBe(false);
    expect(needsZeroChemConfirmation({ service: slab, productCount: 0, visitOutcome: "completed", confirmedNoneUsed: true })).toBe(false);

    expect(ZERO_CHEM_PROMPT_MESSAGE).toBe(
      "No chemicals logged for this visit. Add products applied above, or confirm none were used.",
    );
    expect(ZERO_CHEM_BYPASS_LABEL).toBe("None used — complete anyway");
  });
});
