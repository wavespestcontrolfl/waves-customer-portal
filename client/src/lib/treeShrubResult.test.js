import { describe, expect, it } from "vitest";
import { largePalmHelpText, sentWithOneShrubProgram, shownTreeShrubRows, shrubProgramOffer, treeShrubFactsText, treeShrubPalmAddText } from "./treeShrubResult";

describe("tree & shrub result facts", () => {
  const facts = (...args) => treeShrubFactsText(...args).replaceAll("\u00a0", " ");

  it("lists beds, trees and palms", () => {
    expect(facts({ eb: 1400, et: 3, palmCount: 4 }, "")).toBe("1,400 sq ft beds | 3 trees | 4 palms");
    expect(facts({ eb: 1400, et: 1, palmCount: 4 }, "1")).toBe("1,400 sq ft beds | 1 tree | 4 palms (1 large)");
    expect(facts({ eb: 900, et: 0, palmCount: 1 }, "")).toBe("900 sq ft beds | 0 trees | 1 palm");
  });

  it("leaves out guessed trees that the priced palms replaced", () => {
    const guessed = { eb: 1400, et: 6, treeCountSource: "density_estimate" };
    expect(facts({ ...guessed, palmCount: 4 }, "")).toBe("1,400 sq ft beds | 4 palms");
    expect(facts({ ...guessed, palmCount: 0 }, "")).toBe("1,400 sq ft beds | 6 trees");
  });

  it("keeps the guessed trees when the palms were not priced", () => {
    const unpriced = { eb: 1400, et: 6, treeCountSource: "density_estimate", palmCount: 4, palmCountSource: "property" };
    expect(facts({ ...unpriced, pricingKnobs: { perPalmAnnual: 0, minutesPerPalmVisit: 0 } }, "")).toBe("1,400 sq ft beds | 6 trees | 4 palms");
    expect(facts({ ...unpriced, pricingKnobs: { perPalmAnnual: 9 } }, "")).toBe("1,400 sq ft beds | 4 palms");
  });

  it("says nothing about palms when there are none", () => {
    expect(facts({ eb: 1400, et: 3, palmCount: 0 }, "2")).toBe("1,400 sq ft beds | 3 trees");
    expect(facts({ eb: 1400, et: 3 }, "")).toBe("1,400 sq ft beds | 3 trees");
  });
});

describe("what the palms add", () => {
  it("states the amount the server computed", () => {
    expect(treeShrubPalmAddText({ palmCount: 4, palmAddPerVisit: 15.83 })).toBe("4 palms add $15.83 a visit, before discounts");
    expect(treeShrubPalmAddText({ palmCount: 1, palmAddPerVisit: 4 })).toBe("1 palm adds $4.00 a visit, before discounts");
    expect(treeShrubPalmAddText({ palmCount: 4, palmAddPerVisit: 0 })).toBe("4 palms, no extra charge at the monthly minimum");
  });

  it("stays silent without palms or without the number (an older saved quote)", () => {
    expect(treeShrubPalmAddText({ palmCount: 0 })).toBeNull();
    expect(treeShrubPalmAddText({ palmCount: 4 })).toBeNull();
    expect(treeShrubPalmAddText(undefined)).toBeNull();
  });
});

describe("large palm help", () => {
  it("reads the multiplier from the setting and leaves it out when it cannot", () => {
    expect(largePalmHelpText({ palm_large_factor: 2.5, palm_per_palm_annual: 9 })).toBe("Canopy wider than about 15 ft. Each counts as 2.5 palms in the price.");
    expect(largePalmHelpText({ palm_large_factor: 1, palm_per_palm_annual: 9 })).toBe("Canopy wider than about 15 ft.");
    // Both palm rates at zero: a large palm prices like any other.
    expect(largePalmHelpText({ palm_large_factor: 2.5, palm_per_palm_annual: 0, palm_minutes_per_visit: 0 })).toBe("Canopy wider than about 15 ft.");
    expect(largePalmHelpText(null)).toBe("Canopy wider than about 15 ft.");
  });
});

describe("offering both programs, 4 and 6 visits", () => {
  const office = { form: { svcTs: true }, isAdminOperator: true, commercial: false, moves: ["", null], editMode: null };

  it("is for the office's own home quotes, not technicians, walk-ups, moves or commercial jobs", () => {
    expect(shrubProgramOffer(office).both).toBe(true);
    expect(shrubProgramOffer(office).label).toBe("Program picked first");
    expect(shrubProgramOffer({ ...office, isAdminOperator: false }).label).toBe("Program");
    expect(shrubProgramOffer({ ...office, form: {} }).both).toBe(undefined);
    expect(shrubProgramOffer({ ...office, isAdminOperator: false }).both).toBe(undefined);
    expect(shrubProgramOffer({ ...office, commercial: true }).both).toBe(undefined);
    expect(shrubProgramOffer({ ...office, moves: ["", { estimateId: "est-1" }] }).both).toBe(undefined);
  });

  it("leaves a quote that already went out with one program at one", () => {
    const sent = { status: "sent", inputs: { svcTs: true }, engineRequest: { options: {} } };
    expect(sentWithOneShrubProgram(sent)).toBe(true);
    expect(shrubProgramOffer({ ...office, editMode: { oneShrubProgram: true } }).both).toBe(undefined);
    expect(sentWithOneShrubProgram({ ...sent, status: "draft" })).toBe(false);
    expect(sentWithOneShrubProgram({ ...sent, inputs: { svcTs: false } })).toBe(false);
    expect(sentWithOneShrubProgram({ ...sent, engineRequest: { options: { treeShrubOfferFourAndSix: true } } })).toBe(false);
  });

  it("lists 4 before 6 and marks the program staff picked", () => {
    const rows = [{ tier: "standard", v: 6 }, { tier: "four_x", v: 4 }];
    expect(shownTreeShrubRows(rows, "standard").map((row) => [row.v, row.chosen])).toEqual([[4, false], [6, true]]);
  });
});
