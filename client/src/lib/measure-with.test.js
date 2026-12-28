import { describe, expect, it } from "vitest";
import { measureWith } from "./measure-with";

describe("measureWith", () => {
  it.each([
    ["LESCO Crosscheck Plus", "Add 2.5 fl oz", "Tip-to-pour bottle"],
    ["Taurus SC", "Add 1.6 fl oz", "Tip-to-pour bottle"],
    ["Demand CS", "Add 0.8 fl oz", "The measure it comes with"],
    ["Certainty Turf Herbicide", "Add 1.6 g", "Certainty measure"],
    ["Antapex", "Add 10 g", "Antapex cup"],
    ["Arena 50 WDG", "Add 6.2 g", "Gram scale"],
  ])("%s, %s: %s", (name, amount, words) => expect(measureWith(name, amount)).toBe(words));

  it("sends Celsius under the cup's lowest line to the scale, in grams", () => {
    expect(measureWith("Celsius WG", "Add 0.17 oz")).toBe("Celsius cup");
    expect(measureWith("Celsius WG", "Add 0.0425 oz")).toBe("Gram scale, 1.2 g");
    expect(measureWith("Celsius WG", "Add 0.0285 to 0.0565 oz")).toBe("Gram scale, 0.81 g");
  });

  it("says Blindside grams in its tube's ounces, and surfactant in spoons", () => {
    expect(measureWith("Blindside Herbicide", "Add 8.5 g")).toBe("Blindside tube, 0.3 oz");
    expect(measureWith("LESCO 90/10 Nonionic Surfactant", "Add 0.25 fl oz")).toBe("Marked spoons, 1½ tsp");
    expect(measureWith("LESCO 90/10 Nonionic Surfactant", "Add 1.28 fl oz")).toBe("Marked spoons");
  });

  it("says nothing for a truck tank's pour or a product with no known measure", () => {
    expect(measureWith("LESCO Crosscheck Plus", "Add 68.8 fl oz")).toBeNull();
    expect(measureWith("LESCO Crosscheck Plus", "Add 2 gal + 4 fl oz")).toBeNull();
    expect(measureWith("Acelepryn Insecticide", "Add 0.16 fl oz")).toBeNull();
  });
});
