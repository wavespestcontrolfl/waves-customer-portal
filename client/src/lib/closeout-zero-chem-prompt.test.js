import { describe, it, expect } from "vitest";
import {
  ZERO_CHEM_BYPASS_LABEL,
  ZERO_CHEM_PROMPT_MESSAGE,
  isOneTimePestOrCockroachVisit,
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

  it("prompts only when productCount === 0, outcome === completed, and not yet bypassed", () => {
    const svc = { serviceType: "Cockroach Treatment" };
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "completed" })).toBe(true);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 1, visitOutcome: "completed" })).toBe(false);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "inspection_only" })).toBe(false);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "customer_declined" })).toBe(false);
    expect(needsZeroChemConfirmation({ service: svc, productCount: 0, visitOutcome: "completed", confirmedNoneUsed: true })).toBe(false);

    expect(ZERO_CHEM_PROMPT_MESSAGE).toBe(
      "No chemicals logged for this visit. Add products applied above, or confirm none were used.",
    );
    expect(ZERO_CHEM_BYPASS_LABEL).toBe("None used — complete anyway");
  });
});
